"""Bounded OOXML reads and non-destructive preparation of Office deliverables."""
from contextlib import contextmanager, nullcontext
from copy import copy
from io import BytesIO
from pathlib import Path
import posixpath
import re
import tempfile
from urllib.parse import unquote, urlsplit
from zipfile import ZipFile

from lxml import etree

MAX_EXPANDED = 200 * 1024 * 1024
MAIN_PARTS = {'.docx': 'word/document.xml', '.pptx': 'ppt/presentation.xml', '.xlsx': 'xl/workbook.xml'}
WORD = '{http://schemas.openxmlformats.org/wordprocessingml/2006/main}'


def relationship_target(base, target):
    uri = urlsplit(target)
    if uri.scheme or uri.netloc:
        raise ValueError('Internal relationship contains an external URI')
    path = unquote(uri.path)
    return posixpath.normpath(path.lstrip('/') if path.startswith('/') else posixpath.join(base, path))


def checked_entries(archive, budget=MAX_EXPANDED):
    infos = archive.infolist()
    if len(infos) > 10000 or len({entry.filename for entry in infos}) != len(infos):
        raise ValueError('Duplicate or excessive package entries')
    size = sum(entry.file_size for entry in infos)
    if size > budget:
        raise ValueError('Expanded package exceeds 200 MiB')
    return size


def read_xml(archive, name):
    parser = etree.XMLParser(resolve_entities=False, no_network=True, load_dtd=False)
    root = etree.fromstring(archive.read(name), parser)
    if root.getroottree().docinfo.doctype:
        raise ValueError(f'DTD is unsupported: {name}')
    return root


def xml_bytes(root):
    return etree.tostring(root, xml_declaration=True, encoding='UTF-8', standalone=True)


@contextmanager
def atomic_output(target):
    """A failed conversion or CRC check must leave any previous output intact."""
    with tempfile.TemporaryDirectory(dir=target.parent) as tmp:
        staged = Path(tmp) / target.name
        yield staged
        staged.replace(target)


def write_parts(archive, target, changes):
    # Preserve untouched parts, including unsupported objects and relationships.
    if any(name.lower().startswith('_xmlsignatures/') for name in archive.namelist()):
        raise ValueError('Editing would invalidate a digital signature')
    output = atomic_output(target) if isinstance(target, Path) else nullcontext(target)
    with output as staged, ZipFile(staged, 'w') as result:
        for entry in archive.infolist():
            data = changes.get(entry.filename)
            info = copy(entry)
            info.comment = b''
            result.writestr(info, archive.read(entry) if data is None else data)


# Match software attribution in properties only. A document *about* these tools can
# legitimately mention them in headings, alt text, notes, hyperlinks or citations.
GENERATOR = re.compile(
    r'\b(?:ai[-_ ]tg[-_ ]bot|docx[- ]?cli|python[- ](?:docx|pptx)|docxcompose|pptxgenjs|openpyxl|xlsxwriter|'
    r'libreoffice|chatgpt|openai|gpt[- ]?\d[\w.-]*|ai[- ](?:generated|assistant))\b',
    re.I,
)
ASSISTANT = re.compile(r'(?:AI|assistant|claude|gemini|copilot|codex)', re.I)
DEFAULT_TEXT = re.compile(
    r'^(?:(?:auto[- ]?|automatically )?generated (?:by|using|with|via)\b|ai[- ]generated\b)|'
    r'\b(?:created|produced|written|generated|built) (?:by|using|with|via) (?:an? )?(?:AI|claude|gemini|copilot)\b', re.I)
CUSTOM_GENERATOR = re.compile(
    r'generator(?:name|version)?|generated(?:by(?:ai)?|with|using)|ai(?:generated|prompt|model|assistant)|creatortool|producer', re.I)
DRAWING_PART = re.compile(
    r'(?:ppt/(?:slides|slideLayouts|slideMasters|notesSlides)/[^/]+|xl/drawings/drawing\d+|'
    r'word/(?:document|header\d*|footer\d*|footnotes|endnotes|comments))\.xml$')
# The image tool saves assets under /assets/generated-<UUID>.<extension>. Word
# and PowerPoint libraries may copy the filename into a picture name or alt text.
GENERATED_ASSET = re.compile(r'(?:.*[/\\])?generated-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.\w+', re.I)


def clean_drawing_properties(root):
    changed = False
    for obj in root.iter('{*}cNvPr', '{*}docPr'):
        for key in ('descr', 'title', 'name'):
            value = obj.get(key, '')
            if not (value.startswith(('/home/user/', '/tmp/', '/opt/office/', 'file:///')) or GENERATED_ASSET.fullmatch(value)):
                continue
            if key == 'name':
                obj.set(key, 'Picture ' + obj.get('id', '1'))
            else:
                del obj.attrib[key]
            changed = True
    return changed


def clean_properties(root):
    changed = False
    stock_pptx = any((item.text or '').strip() in ('generated using python-pptx', '2013-01-27T09:14:16Z')
                     for item in root)
    for item in list(root):
        if not isinstance(item.tag, str):
            continue
        tag = etree.QName(item).localname
        text = ''.join(item.itertext()).strip()
        attribution = DEFAULT_TEXT.search(text) or (GENERATOR.search(text) and
                      re.search(r'\b(?:created|produced|written|generated|built) (?:by|using|with|via)\b', text, re.I))
        remove = tag in ('Application', 'AppVersion')
        if tag in ('creator', 'lastModifiedBy', 'Manager', 'Company'):
            remove = (GENERATOR.search(text) or ASSISTANT.fullmatch(text) or attribution
                      or stock_pptx and tag == 'lastModifiedBy' and text == 'Steve Canny')
        elif tag in ('title', 'subject', 'description', 'keywords', 'category', 'Template'):
            remove = (GENERATOR.fullmatch(text) or attribution
                      or text in ('PptxGenJS Presentation', 'PptxGenJS Slides'))
        elif tag in ('created', 'modified'):
            # Fixed dates from the empty python-docx and python-pptx templates.
            remove = text in ('2013-12-23T23:15:00Z', '2013-01-27T09:14:16Z', '2013-01-27T09:15:58Z')
        elif tag == 'property':
            name = re.sub(r'[\W_]+', '', item.get('name', ''))
            remove = CUSTOM_GENERATOR.fullmatch(name) or GENERATOR.fullmatch(name) or GENERATOR.fullmatch(text) or attribution
        if remove:
            root.remove(item)
            changed = True
    return changed


def property_parts(archive):
    # Producers may choose a nonstandard part name.
    parts = {'docProps/core.xml', 'docProps/app.xml', 'docProps/custom.xml'}
    for rel in read_xml(archive, '_rels/.rels'):
        if rel.get('TargetMode') != 'External' and rel.get('Type', '').endswith(
                ('/metadata/core-properties', '/extended-properties', '/custom-properties')):
            parts.add(relationship_target('', rel.get('Target', '')))
    return parts.intersection(archive.namelist())


def prepare_package(source, target, *, force_copy=False):
    """Write a clean copy if necessary. Never alter the input, including nested workbooks."""
    budget, remaining_entries = MAX_EXPANDED, 10000
    changed_parts = 0

    def prepare(archive, output, depth):
        nonlocal budget, remaining_entries, changed_parts
        budget -= checked_entries(archive, budget)
        remaining_entries -= len(archive.infolist())
        if remaining_entries < 0:
            raise ValueError('Excessive embedded package entries')
        changes = {}
        names = set(archive.namelist())
        for name in property_parts(archive):
            root = read_xml(archive, name)
            if etree.QName(root).localname not in ('Properties', 'coreProperties'):
                raise ValueError(f'Invalid document properties: {name}')
            if clean_properties(root):
                changes[name] = xml_bytes(root)

        if 'word/settings.xml' in names:
            # The stock python-docx template omits the required zoom percentage.
            settings = read_xml(archive, 'word/settings.xml')
            zoom = settings.find(WORD + 'zoom')
            if zoom is not None and zoom.get(WORD + 'percent') is None:
                zoom.set(WORD + 'percent', '100')
                changes['word/settings.xml'] = xml_bytes(settings)

        if 'word/numbering.xml' in names:
            # Writer 7.4 places a level's format after its paragraph style on
            # legacy Word imports. CT_Lvl requires numFmt before pStyle.
            numbering = read_xml(archive, 'word/numbering.xml')
            reordered = False
            for level in numbering.iter(WORD + 'lvl'):
                style = level.find(WORD + 'pStyle')
                fmt = level.find(WORD + 'numFmt')
                if style is not None and fmt is not None and style.getnext() == fmt:
                    style.addprevious(fmt)
                    reordered = True
            if reordered:
                changes['word/numbering.xml'] = xml_bytes(numbering)

        if 'ppt/presentation.xml' in names:
            # PptxGenJS 4.0.1 declares extra nonexistent slide masters. Genuine
            # dangling relationships still fail the subsequent package checks.
            types = read_xml(archive, '[Content_Types].xml')
            old_length = len(types)
            for item in list(types):
                part = item.get('PartName', '').lstrip('/')
                if re.fullmatch(r'ppt/slideMasters/slideMaster\d+\.xml', part) and part not in names:
                    types.remove(item)
            if len(types) != old_length:
                changes['[Content_Types].xml'] = xml_bytes(types)
        for name in names:
            if DRAWING_PART.fullmatch(name):
                drawing = read_xml(archive, name)
                if clean_drawing_properties(drawing):
                    changes[name] = xml_bytes(drawing)
            if '/embeddings/' not in name or Path(name).suffix.lower() not in MAIN_PARTS:
                continue
            if depth >= 4:
                raise ValueError('Embedded Office package nesting is too deep')
            nested = BytesIO()
            with ZipFile(BytesIO(archive.read(name))) as child:
                if prepare(child, nested, depth + 1):
                    changes[name] = nested.getvalue()

        rewrite = changes or archive.comment or any(i.comment for i in archive.infolist())
        if rewrite or (force_copy and depth == 0):
            write_parts(archive, output, changes)
        changed_parts += len(changes)
        return bool(rewrite)

    if source.resolve() == target.resolve():
        raise ValueError('Choose a different output path to preserve the source')
    with ZipFile(source) as archive:
        changed = prepare(archive, target, 0)
    return (target if changed or force_copy else source), changed_parts
