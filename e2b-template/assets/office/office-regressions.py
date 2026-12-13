"""Package and actual-render regressions. Runs inside the pinned Office contract."""
import contextlib
import io
import hashlib
import json
from pathlib import Path
import runpy
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from unittest.mock import patch
from zipfile import ZipFile, ZIP_DEFLATED

from lxml import etree
from docx import Document
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docxcompose.composer import Composer
from openpyxl import load_workbook
from openpyxl.drawing.image import Image
from openpyxl.packaging.custom import StringProperty
from pptx import Presentation
from pptx.util import Inches
from pypdf import PdfReader
from office_content import inspect_office, reorder_slides, replace_text
from office_package import prepare_package
from office_uno import NEVER_EXECUTE, NO_UPDATE, open_document, save_copy

office = runpy.run_path(sys.argv[2] if len(sys.argv) > 2 else '/usr/local/bin/office-files')
root = Path(sys.argv[1]).resolve()
relationship_ns = 'http://schemas.openxmlformats.org/package/2006/relationships'
office_ns = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/'


def rewrite(source, destination, change):
    with ZipFile(source) as archive:
        parts = {name: archive.read(name) for name in archive.namelist()}
    change(parts)
    with ZipFile(destination, 'w', ZIP_DEFLATED) as archive:
        for name, data in parts.items():
            archive.writestr(name, data)
    return destination


def report(source, output):
    captured = io.StringIO()
    with contextlib.redirect_stdout(captured):
        office['validate'](source, output)
    return json.loads(captured.getvalue())


def must_fail(action, message):
    try:
        action()
    except ValueError as error:
        assert message in str(error), error
    else:
        raise AssertionError(f'Expected failure: {message}')


def check_properties(archive):
    assert not archive.comment and not any(entry.comment for entry in archive.infolist())
    for name in archive.namelist():
        if name.startswith('docProps/') and name.endswith('.xml'):
            data = archive.read(name).lower()
            for marker in [b'ai-tg-bot', b'python-docx', b'python-pptx', b'openpyxl', b'pptxgenjs',
                           b'docx-cli', b'steve canny', b'xlsxwriter', b'<application>', b'<appversion>']:
                assert marker not in data, (name, marker)
        if name.endswith('.xlsx'):
            with ZipFile(io.BytesIO(archive.read(name))) as workbook:
                check_properties(workbook)


for file in ('contract.docx', 'report.docx', 'contract.pptx', 'edited.pptx', 'contract.xlsx'):
    source = root / file
    result = json.loads((root / (file + '.json')).read_text())
    assert hashlib.sha256(source.read_bytes()).hexdigest() == result['input_sha256']
    ready = source if result['input_sha256'] == result['source_sha256'] else root / ('qa-' + file) / ('delivery' + source.suffix)
    assert hashlib.sha256(ready.read_bytes()).hexdigest() == result['source_sha256']
    with ZipFile(ready) as archive:
        check_properties(archive)
    assert prepare_package(ready, root / ('repeat' + source.suffix)) == (ready, 0)

# Revisions, comments, visible text, native charts and worksheet formulas must survive.
word = inspect_office(root / 'cleaned.docx')['items']
assert any(item.get('deleted') == 'targeted edit' and item.get('has_insertions') for item in word), word
assert any(item.get('author') == 'Reviewer' and item.get('text') == 'Verified client name' for item in word)
assert any(item.get('table') == 1 and item.get('text') == 'Sales' for item in word)
cells = inspect_office(root / 'contract.xlsx', sheet='Sales', query='sum(')['items']
assert cells == [{'sheet': 'Sales', 'cell': 'B4', 'type': 'f', 'text': '=SUM(B2:B3)'}], cells
assert inspect_office(root / 'report.docx', limit=2)['next_offset'] == 2
assert inspect_office(root / 'report.docx', offset=2, limit=1)['items'][0]['paragraph'] == 3
assert any(item.get('fields') == 'PAGE' for item in inspect_office(root / 'report.docx', query='page')['items'])
must_fail(lambda: inspect_office(root / 'contract.xlsx', sheet='Missing'), 'No such sheet')
must_fail(lambda: inspect_office(root / 'report.docx', slide=1), 'only for a presentation')

# Long matches across page boundaries must be reachable without reading unrelated chunks.
story = Document()
story.add_paragraph('A' * 4798 + 'Case [1]' + 'B' * 4800 + 'Case [1]')
for kind in ['begin', 'separate', 'end']:
    run = story.add_paragraph().add_run()
    field = OxmlElement('w:fldChar')
    field.set(qn('w:fldCharType'), kind)
    run._r.append(field)
    if kind == 'separate':
        story.add_paragraph('Protected result')
story.add_paragraph('Editable result')
fields = root / 'fields.docx'
story.save(fields)
found = inspect_office(fields, query='case [1]', limit=1)
assert found['next_offset'] == 1 and 'Case [1]' in found['items'][0]['text'], found
second = inspect_office(fields, query='case [1]', offset=1, limit=1)
assert second['next_offset'] is None and second['items'][0]['text'].endswith('Case [1]')
field_edit = {'part': 'word/document.xml', 'paragraph': 4, 'find': 'result', 'replace': 'value'}
must_fail(lambda: replace_text(fields, root / 'unsafe.docx', [field_edit]), 'found 0')
replace_text(fields, root / 'safe.docx', [dict(field_edit, paragraph=6)])
assert inspect_office(root / 'safe.docx', query='Editable value')['items']


def add_diagram_data(parts):
    name = 'word/_rels/document.xml.rels'
    rels = etree.fromstring(parts[name])
    etree.SubElement(rels, '{' + relationship_ns + '}Relationship', {
        'Id': 'diagram', 'Type': office_ns + 'diagramData', 'Target': 'diagrams/data1.xml',
    })
    parts[name] = etree.tostring(rels)
    parts['word/diagrams/data1.xml'] = b'''<dgm:dataModel
        xmlns:dgm="http://schemas.openxmlformats.org/drawingml/2006/diagram"
        xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
        <dgm:ptLst><dgm:pt modelId="7"><dgm:t><a:p><a:r><a:t>Harvest</a:t></a:r>
        <a:r><a:t> planning</a:t></a:r></a:p></dgm:t></dgm:pt></dgm:ptLst></dgm:dataModel>'''


diagram = rewrite(root / 'report.docx', root / 'diagram.docx', add_diagram_data)
assert inspect_office(diagram, query='harvest planning')['items'] == [
    {'part': 'word/diagrams/data1.xml', 'kind': 'diagram', 'point_id': '7', 'text': 'Harvest planning'}]

# Replace one literal across two styled runs. Keep both remaining styles and the rest of the package.
source = root / 'mixed.docx'
target = root / 'updated.docx'
doc = Document()
doc.core_properties.author = 'Claude Nguyen'
doc.core_properties.title = 'How OpenAI models work'
doc.core_properties.last_modified_by = 'ai-tg-bot'
p = doc.add_paragraph()
p.add_run('Topic: Key').bold = True
p.add_run('word and OpenAI').italic = True
doc.add_paragraph('Twice Twice')
doc.add_paragraph('First\tSecond')
doc.save(source)
before = source.read_bytes()
edit = {'part': 'word/document.xml', 'paragraph': 1, 'find': 'Keyword', 'replace': 'Analysis'}
replace_text(source, target, [edit])
with ZipFile(source) as original, ZipFile(target) as edited:
    assert all(original.read(n) == edited.read(n) for n in original.namelist() if n != edit['part'])
result = report(target, root / 'mixed-qa')
assert all(check['status'] == 'passed' for check in result['checks']), result
doc = Document(root / 'mixed-qa/delivery.docx')
assert doc.core_properties.author == 'Claude Nguyen' and doc.core_properties.title == 'How OpenAI models work'
assert not doc.core_properties.last_modified_by and not doc.core_properties.comments
lead, rest = doc.paragraphs[0].runs
assert lead.bold and lead.text == 'Topic: Analysis' and rest.italic and rest.text == ' and OpenAI'
assert source.read_bytes() == before
previous = target.read_bytes()
for number, find, why in [(2, 'Twice', 'Ambiguous'), (1, 'stale', 'found 0'), (3, 'FirstSecond', 'found 0')]:
    must_fail(lambda: replace_text(source, target, [edit, dict(edit, paragraph=number, find=find)]), why)
    assert target.read_bytes() == previous
must_fail(lambda: prepare_package(source, source), 'different output')
signed = rewrite(source, root / 'signed.docx', lambda parts: parts.update({'_xmlsignatures/sig1.xml': b'<Signature/>'}))
must_fail(lambda: prepare_package(signed, target), 'signature')
assert target.read_bytes() == previous
joined = Composer(Document(root / 'report.docx'), preserve_styles=True)
joined.append(doc)
joined.save(root / 'joined.docx')
assert inspect_office(root / 'joined.docx', query='Analysis')['items']

book = load_workbook(root / 'contract.xlsx')
book.custom_doc_props.append(StringProperty(name='Generated By', value='OpenAI'))
book.custom_doc_props.append(StringProperty(name='AI Model', value='text model'))
book.custom_doc_props.append(StringProperty(name='GeneratorVersion', value='1'))
book.custom_doc_props.append(StringProperty(name='Project', value='North shore'))
book.save(root / 'properties.xlsx')
prepare_package(root / 'properties.xlsx', root / 'properties-clean.xlsx')
book = load_workbook(root / 'properties-clean.xlsx')
assert book.custom_doc_props.names == ['Project'] and book.custom_doc_props['Project'].value == 'North shore'
assert book.active['B4'].value == '=SUM(B2:B3)'

# Library defaults can expose private asset names in drawing properties. Check
# all three writers without touching image bytes or a real accessibility label.
asset = root / 'generated-2f31648d-0838-4edc-941c-8309c4b83d44.png'
asset.write_bytes((root / 'artwork.png').read_bytes())
document = Document()
photo = document.add_picture(str(asset))
photo._inline.docPr.set('descr', 'North block in May')
slides = Presentation()
page = slides.slides.add_slide(slides.slide_layouts[6])
page.shapes.add_picture(str(asset), 0, 0)
book.active.add_image(Image(str(asset)), 'D4')
for ext, model, prefix in [('docx', document, 'word'), ('pptx', slides, 'ppt'), ('xlsx', book, 'xl')]:
    original, cleaned = root / ('photo.' + ext), root / ('ready.' + ext)
    model.save(original)
    prepare_package(original, cleaned, force_copy=True)
    with ZipFile(original) as before, ZipFile(cleaned) as after:
        xml = b''.join(after.read(name) for name in after.namelist() if name.endswith('.xml'))
        assert asset.name.encode() not in xml, ext
        if ext == 'docx':
            assert b'North block in May' in xml
            image = inspect_office(cleaned, query='North block in May')['items'][0]
            assert image['kind'] == 'image' and image['paragraph'] == 1 and image['target'] == 'word/media/image1.png'
        part = next(name for name in before.namelist() if name.startswith(prefix + '/media/'))
        assert after.read(part) == before.read(part) == asset.read_bytes()

deck = root / 'contract.pptx'
with ZipFile(deck) as original, ZipFile(root / 'revised.pptx') as modified:
    assert any(name.endswith('.xlsx') for name in original.namelist())
    changed = {n for n in original.namelist() if original.read(n) != modified.read(n)}
    assert changed == {'ppt/presentation.xml', 'ppt/slides/slide1.xml'}, changed
    assert original.read('ppt/media/image-1-1.png') == (root / 'artwork.png').read_bytes()
notes = inspect_office(root / 'revised.pptx', slide=2)['items']
assert [r['text'] for r in notes if r['kind'] == 'notes'] == ['The two orchard blocks reported a combined increase of 15 crates.']
assert any(r.get('alt_text') == 'Orchard harvest' for r in notes)
must_fail(lambda: reorder_slides(deck, root / 'duplicate.pptx', [1, 1]), 'exactly once')
must_fail(lambda: reorder_slides(deck, root / 'missing.pptx', [2]), 'exactly once')
must_fail(lambda: inspect_office(deck, slide=3), 'Choose a slide')
with ZipFile(root / 'sizing.pptx') as archive:
    check_properties(archive)
    slide = etree.fromstring(archive.read('ppt/slides/slide1.xml'))
    assert str(root).encode() not in archive.read('ppt/slides/slide1.xml')
    rect = slide.find('.//{*}srcRect')
    assert abs(int(rect.get('l')) - 10938) <= 1 and abs(int(rect.get('r')) - 32813) <= 1
images = inspect_office(root / 'sizing.pptx')['items'][1:]
assert images[0]['box_in'] == [1, 1, 3, 3] and images[0]['alt_text'] == 'Wide field', images
assert images[1]['box_in'] == [5, 1.656, 3, 1.688], images

presentation = Presentation(str(deck))
presentation.slides[1]._element.set('show', '0')
presentation.slides[0].shapes[1].left = Inches(-1)
presentation.slides[0].shapes[1].click_action.target_slide = presentation.slides[1]
hidden = root / 'hidden.pptx'
presentation.save(str(hidden))
result = report(hidden, root / 'hidden-qa')
assert result['page_count'] == 2 and all(c['status'] == 'passed' for c in result['checks']), result
readability = next(c for c in result['checks'] if c['name'] == 'pptx_readability')['detail']
assert readability['hidden_slides'] == [2] and readability['layout_warnings']
assert inspect_office(hidden, slide=2)['items'][0]['hidden']
assert inspect_office(hidden, slide=1, query='slide_link')['items'][0]['target_slide'] == 2
reorder_slides(hidden, root / 'swapped.pptx', [2, 1])
assert inspect_office(root / 'swapped.pptx', slide=2, query='slide_link')['items'][0]['target_slide'] == 1

# The optional native API can work with a detached document in a private process.
before = deck.read_bytes()
with open_document(deck) as model:
    args = {p.Name: p.Value for p in model.getArgs()}
    assert args['MacroExecutionMode'] == NEVER_EXECUTE and args['UpdateDocMode'] == NO_UPDATE
    assert args['AsTemplate'] and not model.getURL()
    model.duplicate(model.DrawPages[0])
    comment = model.DrawPages[0].createAndInsertAnnotation()
    comment.Author = 'Alyssa'
    comment.TextRange.String = 'Check the amounts'
    save_copy(model, root / 'duplicated.pptx')
assert deck.read_bytes() == before
assert inspect_office(root / 'duplicated.pptx')['slides'] == 3
note = inspect_office(root / 'duplicated.pptx', slide=1, query='the amounts')['items'][0]
assert note['kind'] == 'comment' and note['author'] == 'Alyssa'
office['package_checks'](root / 'duplicated.pptx')

for extension, main in [('docx', 'word/document.xml'), ('pptx', 'ppt/presentation.xml'), ('xlsx', 'xl/workbook.xml')]:
    for prefix in ['/', './unused/../', './']:
        def normalize(parts):
            rels = etree.fromstring(parts['_rels/.rels'])
            for rel in rels:
                if rel.get('Type', '').endswith('/officeDocument'):
                    rel.set('Target', prefix + main)
            parts['_rels/.rels'] = etree.tostring(rels)
        variant = rewrite(root / f'contract.{extension}', root / f'normalized.{extension}', normalize)
        office['package_checks'](variant)

# Pass the original noncanonical targets through all real readers and converters.
for extension in ['docx', 'pptx', 'xlsx']:
    source = root / f'normalized.{extension}'
    before = source.read_bytes()
    output = root / f'normalized-{extension}-qa'
    normalized = report(source, output)
    assert all(check['status'] == 'passed' for check in normalized['checks']), normalized
    assert source.read_bytes() == before
    ready = source if normalized['input_sha256'] == normalized['source_sha256'] else output / f'delivery.{extension}'
    with ZipFile(ready) as original, ZipFile(output / 'render-input' / ready.name) as prepared:
        assert original.namelist() == prepared.namelist()
        for name in original.namelist():
            if name != '_rels/.rels':
                assert original.read(name) == prepared.read(name), name

requests = []


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        requests.append(self.path)
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b'external resource must not be fetched')

    def log_message(self, *args):
        pass


server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
thread = threading.Thread(target=server.serve_forever, daemon=True)
thread.start()
url = f'http://127.0.0.1:{server.server_port}/resource'
try:
    for kind in ['image', 'attachedTemplate', 'externalLinkPath', 'unknown', 'hyperlink']:
        def external(parts):
            rels = etree.fromstring(parts['_rels/.rels'])
            etree.SubElement(rels, '{' + relationship_ns + '}Relationship', {
                'Id': 'external-resource', 'Type': office_ns + kind,
                'TargetMode': 'External', 'Target': 'file:///etc/passwd' if kind == 'hyperlink' else url,
            })
            parts['_rels/.rels'] = etree.tostring(rels)
        variant = rewrite(root / 'contract.pptx', root / f'external-{kind}.pptx', external)
        # A rejected package must never reach any converter, even if the renderer
        # is configured to update links or changes its behavior in a later release.
        with patch.dict(office['validate'].__globals__, convert=lambda *args: (_ for _ in ()).throw(AssertionError('conversion invoked'))):
            result = report(variant, root / f'external-{kind}-qa')
        checks = {check['name']: check for check in result['checks']}
        assert checks['ooxml_package']['status'] == 'failed', result
        assert 'External resource' in checks['ooxml_package']['issues'][0], result
        assert checks['actual_file_render']['status'] == 'not_run', result

    # Calling a linked image relationship a hyperlink must not evade the policy.
    def disguised_image(parts):
        name = 'ppt/slides/_rels/slide1.xml.rels'
        rels = etree.fromstring(parts[name])
        rel = next(rel for rel in rels if rel.get('Type', '').endswith('/image'))
        rel.set('Type', office_ns + 'hyperlink')
        rel.set('TargetMode', 'External')
        rel.set('Target', url)
        parts[name] = etree.tostring(rels)
    disguised = rewrite(root / 'contract.pptx', root / 'disguised-image.pptx', disguised_image)
    result = report(disguised, root / 'disguised-qa')
    assert result['checks'][0]['status'] == 'failed', result
    assert 'outside a hyperlink' in result['checks'][0]['issues'][0], result

    # Preserve ordinary clickable links and prove rendering them makes no request.
    presentation = Presentation(str(root / 'contract.pptx'))
    run = presentation.slides[0].shapes[0].text_frame.paragraphs[0].runs[0]
    run.hyperlink.address = url
    linked = root / 'hyperlink.pptx'
    presentation.save(str(linked))
    result = report(linked, root / 'hyperlink-qa')
    assert all(check['status'] == 'passed' for check in result['checks']), result
    pdf = root / 'presentation.pdf'
    assert office['export_pdf'](linked, pdf)['pages'] == 2
    with PdfReader(pdf) as reader:
        assert not reader.metadata and not reader.xmp_metadata
        assert any(a.get_object().get('/A', {}).get('/URI') == url for a in reader.pages[0].annotations)
    assert b'LibreOffice' not in pdf.read_bytes() and b'pypdf' not in pdf.read_bytes()
    assert not requests, requests
finally:
    server.shutdown()
    server.server_close()
    thread.join()

print('Office metadata, inspection, native edits, rendering, formulas and hyperlink checks passed')
