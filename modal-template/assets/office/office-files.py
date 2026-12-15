#!/opt/office/python/bin/python
"""Prepare, validate and render Office exports without rewriting the source."""
import argparse
import fcntl
import hashlib
import json
import os
from pathlib import Path
import posixpath
import re
import resource
import shutil
import subprocess
import sys
import tempfile
import time
from urllib.parse import quote, unquote, urlsplit, urlunsplit
import zipfile
from lxml import etree

from office_content import inspect_office, reorder_slides, replace_text
from office_package import MAIN_PARTS, atomic_output, checked_entries, prepare_package, read_xml, relationship_target

OFFICE_RELATIONSHIPS = (
    'http://schemas.openxmlformats.org/officeDocument/2006/relationships/',
    'http://purl.oclc.org/ooxml/officeDocument/relationships/',
)
HYPERLINK_ELEMENTS = {
    '{' + namespace + '}' + tag
    for namespace, tags in [
        ('http://schemas.openxmlformats.org/wordprocessingml/2006/main', ['hyperlink']),
        ('http://purl.oclc.org/ooxml/wordprocessingml/main', ['hyperlink']),
        ('http://schemas.openxmlformats.org/spreadsheetml/2006/main', ['hyperlink']),
        ('http://purl.oclc.org/ooxml/spreadsheetml/main', ['hyperlink']),
        ('http://schemas.openxmlformats.org/drawingml/2006/main', ['hlinkClick', 'hlinkMouseOver']),
        ('http://purl.oclc.org/ooxml/drawingml/main', ['hlinkClick', 'hlinkMouseOver']),
    ] for tag in tags
}


def run(args, timeout=120):
    result = subprocess.run(args, capture_output=True, text=True, timeout=timeout)
    if result.returncode:
        raise ValueError((result.stderr or result.stdout or f'{args[0]} exited {result.returncode}')[-4000:])
    return result.stdout


def package_checks(source):
    with zipfile.ZipFile(source) as archive:
        checked_entries(archive)
        names = set(archive.namelist())
        if archive.testzip():
            raise ValueError('Package CRC check failed')
        main = MAIN_PARTS[source.suffix.lower()]
        for name in ['[Content_Types].xml', '_rels/.rels', main]:
            if name not in names:
                raise ValueError(f'Missing required part: {name}')
        relationships = {}
        external_ids = {}
        for name in names:
            if not name.endswith('.rels'):
                continue
            root = read_xml(archive, name)
            base = posixpath.dirname(posixpath.dirname(name)) if name != '_rels/.rels' else ''
            ids = set()
            relationships[name] = ids
            external_ids[name] = set()
            for rel in root:
                if not isinstance(rel.tag, str):
                    continue
                rid = rel.get('Id')
                if not rid or rid in ids:
                    raise ValueError(f'Missing or duplicate relationship Id in {name}')
                ids.add(rid)
                if rel.get('TargetMode') == 'External':
                    external_ids[name].add(rid)
                    # Clickable web/email links are inert during rendering. Linked media,
                    # templates, workbooks, and unknown relationship types must not load.
                    if (rel.get('Type') not in [prefix + 'hyperlink' for prefix in OFFICE_RELATIONSHIPS]
                            or urlsplit(rel.get('Target', '')).scheme.lower() not in ('https', 'http', 'mailto')):
                        raise ValueError(f'External resource is unsupported: {name} ({rel.get("Type", "unknown")}). Embed the resource before validation.')
                    continue
                target = rel.get('Target', '')
                resolved = relationship_target(base, target)
                if resolved not in names:
                    raise ValueError(f'Missing relationship target: {name} -> {target}')
        office_rel = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
        strict_rel = 'http://purl.oclc.org/ooxml/officeDocument/relationships'
        # Release each parsed tree before opening the next worksheet or slide.
        for name in names:
            if not name.endswith('.xml'):
                continue
            root = read_xml(archive, name)
            relpath = posixpath.join(posixpath.dirname(name), '_rels', posixpath.basename(name) + '.rels')
            for element in root.iter():
                for attribute, value in element.attrib.items():
                    if attribute.startswith(('{' + office_rel + '}', '{' + strict_rel + '}')):
                        if value not in relationships.get(relpath, set()):
                            raise ValueError(f'Missing relationship Id: {name} -> {value}')
                        if value in external_ids.get(relpath, set()) and (element.tag not in HYPERLINK_ELEMENTS or etree.QName(attribute).localname != 'id'):
                            raise ValueError(f'External resource referenced outside a hyperlink: {name} -> {value}')
        if not any(rel.get('Type') in [prefix + 'officeDocument' for prefix in OFFICE_RELATIONSHIPS]
                   and rel.get('TargetMode') != 'External'
                   and relationship_target('', rel.get('Target', '')) == main for rel in read_xml(archive, '_rels/.rels')):
            raise ValueError('Missing main document relationship')
        ns = {'ct': 'http://schemas.openxmlformats.org/package/2006/content-types'}
        ct = read_xml(archive, '[Content_Types].xml')
        overrides = {unquote(e.get('PartName', '')).lstrip('/'): e.get('ContentType') for e in ct.findall('ct:Override', ns)}
        defaults = {e.get('Extension'): e.get('ContentType') for e in ct.findall('ct:Default', ns)}
        for name in names:
            if name.endswith('/') or name == '[Content_Types].xml':
                continue
            if name not in overrides and name.rsplit('.', 1)[-1] not in defaults:
                raise ValueError(f'Missing content type for {name}')
        for name in overrides:
            if name not in names:
                raise ValueError(f'Content type refers to missing part: {name}')
        return len(names)


def convert(source, out, profile, extension):
    target = out / (source.stem + '.' + extension.split(':')[0])
    if source.resolve() == target.resolve():
        raise ValueError('Cannot convert over the input file')
    # LibreOffice may exit successfully without producing a file.
    target.unlink(missing_ok=True)
    run(['libreoffice', '-env:UserInstallation=' + profile.as_uri(), '--headless', '--nologo', '--nodefault', '--norestore', '--convert-to', extension, '--outdir', str(out), str(source)])
    if not target.is_file() or not target.stat().st_size:
        raise ValueError(f'LibreOffice did not produce {target.name}')
    return target


def conversion_copy(source, out):
    """Canonicalize equivalent internal URIs for LibreOffice, preserving all other parts."""
    changed = {}
    with zipfile.ZipFile(source) as archive:
        for name in archive.namelist():
            if not name.endswith('.rels'):
                continue
            root = read_xml(archive, name)
            base = posixpath.dirname(posixpath.dirname(name)) if name != '_rels/.rels' else ''
            normalized = False
            for rel in root:
                if rel.get('TargetMode') == 'External':
                    continue
                uri = urlsplit(rel.get('Target', ''))
                resolved = relationship_target(base, rel.get('Target', ''))
                target = '/' + resolved if uri.path.startswith('/') else posixpath.relpath(resolved, base or '.')
                if target != unquote(uri.path):
                    rel.set('Target', urlunsplit(('', '', quote(target, safe='/'), uri.query, uri.fragment)))
                    normalized = True
            if normalized:
                changed[name] = etree.tostring(root, xml_declaration=True, encoding='UTF-8')
        if not changed:
            return source, 0
        directory = out / 'render-input'
        directory.mkdir(exist_ok=True)
        target = directory / source.name
        with zipfile.ZipFile(target, 'w') as copy:
            for entry in archive.infolist():
                copy.writestr(entry, changed.get(entry.filename, archive.read(entry.filename)))
    return target, len(changed)


def read_deck(source):
    from pptx import Presentation
    deck = Presentation(str(source))
    if not len(deck.slides):
        raise ValueError('Presentation has no slides')
    hints = []
    hidden = []
    # Geometry is a review aid. Overlays and objects that bleed past the slide
    # may be deliberate. Never approve or fail a slide on heuristics alone.
    for number, slide in enumerate(deck.slides, 1):
        if slide._element.get('show') in ('false', '0'):
            hidden.append(number)
        boxes = []
        for shape in slide.shapes:
            if len(hints) >= 20:
                break
            if not shape.has_text_frame or not shape.text.strip() or shape.rotation:
                continue
            x, y, w, h = shape.left, shape.top, shape.width, shape.height
            if None in (x, y, w, h, deck.slide_width, deck.slide_height):
                continue
            right, bottom = x + w, y + h
            if min(x, y, deck.slide_width - right, deck.slide_height - bottom) < -18000:
                hints.append(f'Slide {number}: text shape {shape.shape_id} extends past the slide edge')
            for other, left, top, r, b in boxes:
                overlap_w, overlap_h = min(r, right) - max(left, x), min(b, bottom) - max(top, y)
                if min(overlap_w, overlap_h) > 45000 and overlap_w * overlap_h > 0.15 * min(w * h, (r - left) * (b - top)):
                    hints.append(f'Slide {number}: check overlapping text boxes {other} and {shape.shape_id}')
                    break
            boxes.append((shape.shape_id, x, y, right, bottom))
    return {'slides': len(deck.slides), 'hidden_slides': hidden[:100], 'layout_warnings': hints[:20]}


def check_formulas(source, target):
    from openpyxl import load_workbook
    original = load_workbook(source, read_only=True, data_only=False)
    calculated = load_workbook(target, read_only=True, data_only=True)
    count = 0
    errors = []
    try:
        for sheet in original.worksheets:
            results = calculated[sheet.title]
            sheet.reset_dimensions()
            results.reset_dimensions()
            # Read both sheets once. Indexing a read-only sheet by coordinate
            # restarts the XML parser at row 1 for every formula.
            result_rows = results.iter_rows()
            for row in sheet.iter_rows():
                values = next(result_rows, ())
                for index, cell in enumerate(row):
                    if cell.data_type != 'f':
                        continue
                    count += 1
                    result = values[index] if index < len(values) else None
                    if getattr(result, 'coordinate', None) != cell.coordinate:
                        issue = 'missing recalculated cell'
                    elif result.data_type == 'e':
                        issue = result.value
                    elif result.value is None and result.data_type not in ('str', 's'):
                        issue = 'missing recalculated value'
                    else:
                        continue
                    if len(errors) < 20:
                        errors.append(f'{sheet.title}!{cell.coordinate}: {issue}')
        if errors:
            raise ValueError('Formula failed: ' + ', '.join(errors))
        return {'formulas_checked': count, 'engine': 'LibreOffice Calc'}
    finally:
        original.close()
        calculated.close()


def check_docx(source):
    result = subprocess.run(['docx', 'validate', str(source), '--json'], capture_output=True, text=True, timeout=120)
    if not result.stdout:
        raise ValueError(result.stderr[:3500] or 'Word validation returned no report')
    report = json.loads(result.stdout)
    if result.returncode or not report.get('valid') or report.get('errors'):
        issues = []
        for part in report.get('parts', []):
            for issue in part.get('issues', []):
                message = re.sub(r'\{https?://[^}]+\}', '', issue.get('message', ''))
                detail = f"{part['part']} line {issue.get('line', '?')}: {message}"
                if detail not in issues and len(issues) < 10:
                    issues.append(detail)
        raise ValueError('Word schema errors: ' + ('\n'.join(issues) or str(report))[:3500])
    return {'valid': True, 'parts': len(report['parts'])}


def validate(source, out):
    started = time.monotonic()
    out.mkdir(parents=True, exist_ok=True)
    original_hash = hashlib.sha256(source.read_bytes()).hexdigest()
    report = {'input_sha256': original_hash, 'source_sha256': original_hash, 'checks': [],
              'page_count': 0, 'renderer': 'LibreOffice', 'renderer_version': '', 'pdf_path': None}
    def check(name, action):
        try:
            detail = action()
            report['checks'].append({'name': name, 'status': 'passed', 'issues': [], 'detail': detail})
            return True
        except Exception as error:
            report['checks'].append({'name': name, 'status': 'unavailable' if isinstance(error, (FileNotFoundError, ImportError)) else 'failed', 'issues': [str(error)[:4000]]})
            return False
    def package():
        nonlocal source
        source, updated = prepare_package(source, out / ('delivery' + source.suffix.lower()))
        report['source_sha256'] = hashlib.sha256(source.read_bytes()).hexdigest()
        return {'parts': package_checks(source), 'updated_parts': updated}

    if check('ooxml_package', package):
        def metadata():
            # A second pass must be a no-op on the exact file about to be rendered.
            verified, _ = prepare_package(source, out / ('verify' + source.suffix.lower()))
            if verified != source:
                raise ValueError('Generator metadata or export repairs remain')
            return {'clean': True}
        check('office_metadata', metadata)
        if source.suffix.lower() == '.docx':
            check('docx_schema', lambda: check_docx(source))
        elif source.suffix.lower() == '.pptx':
            check('pptx_readability', lambda: read_deck(source))
        else:
            def read_book():
                from openpyxl import load_workbook
                book = load_workbook(source, read_only=True, data_only=False)
                try:
                    return {'sheets': book.sheetnames[:100], 'sheet_count': len(book.sheetnames)}
                finally:
                    book.close()
            check('xlsx_readability', read_book)
        profile = out / 'profile'
        conversion_input = None
        def input_for_conversion():
            nonlocal conversion_input
            if conversion_input is None:
                conversion_input = conversion_copy(source, out)
            return conversion_input
        def render():
            report['renderer_version'] = run(['libreoffice', '--version']).strip()
            render_source, normalized_parts = input_for_conversion()
            export = 'pdf'
            if source.suffix.lower() == '.pptx':
                export = 'pdf:impress_pdf_Export:{"ExportHiddenSlides":{"type":"boolean","value":"true"}}'
            pdf = convert(render_source, out, profile, export)
            info = run(['pdfinfo', str(pdf)])
            match = re.search(r'^Pages:\s+(\d+)', info, re.M)
            if not match or int(match[1]) < 1:
                raise ValueError('Rendered document has no pages')
            report['page_count'] = int(match[1])
            if source.suffix.lower() == '.pptx':
                from pptx import Presentation
                if report['page_count'] != len(Presentation(str(source)).slides):
                    raise ValueError('Rendered slide count differs from the saved deck')
            report['pdf_path'] = str(pdf)
            return {'pages': report['page_count'], 'normalized_relationship_parts': normalized_parts}
        check('actual_file_render', render)
        if source.suffix.lower() == '.xlsx':
            def formulas():
                recalc = out / 'recalculated'
                recalc.mkdir(exist_ok=True)
                target = convert(input_for_conversion()[0], recalc, profile, 'xlsx:Calc MS Excel 2007 XML')
                return check_formulas(source, target)
            check('xlsx_formulas', formulas)
        shutil.rmtree(profile, ignore_errors=True)
    else:
        dependent = {'docx': ['docx_schema'], 'pptx': ['pptx_readability'], 'xlsx': ['xlsx_readability', 'xlsx_formulas']}[source.suffix.lower()[1:]]
        for name in ['office_metadata', *dependent, 'actual_file_render']:
            report['checks'].append({'name': name, 'status': 'not_run', 'issues': ['Package integrity must pass first']})
    report['elapsed_ms'] = round((time.monotonic() - started) * 1000)
    report['peak_child_rss_kib'] = resource.getrusage(resource.RUSAGE_CHILDREN).ru_maxrss
    print(json.dumps(report))


def export_pdf(source, target):
    # Use a new profile and keep clickable links and bookmarks. Strip the exporter's
    # information dictionary and its XMP copy from the newly generated PDF.
    from pypdf import PdfReader, PdfWriter
    if target.suffix.lower() != '.pdf' or source == target:
        raise ValueError('Choose a different .pdf output path')
    with tempfile.TemporaryDirectory() as tmp:
        out = Path(tmp)
        prepared, _ = prepare_package(source, out / ('delivery' + source.suffix.lower()))
        package_checks(prepared)
        pdf = convert(conversion_copy(prepared, out)[0], out, out / 'profile', 'pdf')
        with PdfReader(pdf) as reader, PdfWriter(clone_from=reader) as writer:
            writer.pdf_header = reader.pdf_header
            writer.metadata = None
            writer.xmp_metadata = None
            writer.compress_identical_objects(remove_duplicates=False, remove_unreferenced=True)
            with atomic_output(target) as staged:
                writer.write(staged)
                with PdfReader(staged) as saved:
                    if not len(saved.pages) or len(saved.pages) != len(reader.pages) or saved.metadata or saved.xmp_metadata:
                        raise ValueError('PDF verification failed')
            return {'path': str(target), 'pages': len(reader.pages)}


def import_office(source, target):
    from office_uno import open_document, save_copy
    inputs = {
        '.docx': ('.doc', '.odt', '.rtf', '.dotx'),
        '.pptx': ('.ppt', '.odp', '.pps', '.ppsx', '.potx'),
        '.xlsx': ('.xls', '.ods', '.xltx'),
    }
    if source.suffix.lower() not in inputs.get(target.suffix.lower(), ()):
        raise ValueError('Convert a legacy, OpenDocument or template file to its matching DOCX, PPTX or XLSX format')
    if zipfile.is_zipfile(source):
        with zipfile.ZipFile(source) as archive:
            checked_entries(archive)
    with atomic_output(target) as staged:
        with open_document(source) as document:
            save_copy(document, staged)
        package_checks(staged)
    return {'path': str(target), 'format': target.suffix.lower()[1:],
            'review': 'Compare layout and features against the original. Conversion can change unsupported objects.'}


def pages(pdf, out, selected):
    out.mkdir(parents=True, exist_ok=True)
    scale = '1280' if os.environ.get('OFFICE_SLIDE_PREVIEW') == '1' else '2000'
    for page in selected:
        run(['pdftoppm', '-f', str(page), '-l', str(page), '-singlefile', '-scale-to', scale, '-jpeg', '-jpegopt', 'quality=90', str(pdf), str(out / f'page-{page}')])
    print(json.dumps({'pages': selected}))


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    actions = parser.add_subparsers(dest='action', required=True)
    inspect = actions.add_parser('inspect', help='read structured content without rendering or changing the file')
    inspect.add_argument('source', type=Path)
    inspect.add_argument('--slide', type=int, help='one-based PowerPoint slide number')
    inspect.add_argument('--sheet', help='Excel worksheet title')
    inspect.add_argument('--query', default='', help='case-insensitive literal search')
    inspect.add_argument('--offset', type=int, default=0, help='next_offset from the previous result')
    inspect.add_argument('--limit', type=int, default=40, help='maximum records, 1 to 100')
    for name, help_text in [
        ('validate', 'check an Office document and render its delivery copy into a directory'),
        ('pages', 'render selected PDF page numbers into a directory'),
        ('replace', 'apply a JSON array of literal text edits to a new DOCX or PPTX'),
        ('reorder', 'reorder all slides by their current numbers in a new PPTX'),
        ('clean', 'write a new Office file without generator properties'),
        ('import', 'convert DOC/ODT/RTF/DOTX, PPT/ODP/PPS/PPSX/POTX or XLS/ODS/XLTX into editable DOCX, PPTX or XLSX'),
        ('export-pdf', 'export a DOCX, PPTX or XLSX to a PDF without generator properties'),
    ]:
        command = actions.add_parser(name, help=help_text)
        command.add_argument('source', type=Path)
        command.add_argument('output', type=Path)
        if name == 'replace':
            command.add_argument('edits', type=argparse.FileType('r', encoding='utf-8'),
                                 help='JSON array of {part, paragraph, find, replace} from inspect, or - for stdin')
        if name == 'pages':
            command.add_argument('pages', type=int, nargs='+')
        if name == 'reorder':
            command.add_argument('order', type=int, nargs='+')
    args = parser.parse_args()
    try:
        source = args.source.resolve()
        if args.action == 'inspect':
            result = inspect_office(source, slide=args.slide, sheet=args.sheet, query=args.query,
                                    offset=args.offset, limit=args.limit)
            print(json.dumps(result, ensure_ascii=False))
            sys.exit(0)
        output = args.output.resolve()
        if args.action == 'replace':
            print(json.dumps(replace_text(source, output, json.load(args.edits))))
        elif args.action == 'reorder':
            print(json.dumps(reorder_slides(source, output, args.order)))
        elif args.action == 'pages':
            pages(source, output, args.pages)
        elif args.action == 'clean':
            if source.suffix.lower() not in MAIN_PARTS or output.suffix.lower() != source.suffix.lower():
                raise ValueError('Use matching DOCX, PPTX or XLSX extensions')
            _, updated = prepare_package(source, output, force_copy=True)
            print(json.dumps({'path': str(output), 'updated_parts': updated}))
        else:
            with open(f'/tmp/ai-tg-office-render-{os.getuid()}.lock', 'w') as lock:
                fcntl.flock(lock, fcntl.LOCK_EX)
                if args.action == 'validate':
                    validate(source, output)
                elif args.action == 'import':
                    print(json.dumps(import_office(source, output)))
                else:
                    print(json.dumps(export_pdf(source, output)))
    except Exception as error:
        print(json.dumps({'error': str(error)}))
        sys.exit(1)
