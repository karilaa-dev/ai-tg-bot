"""Inspect Office content in reading order and patch selected text without a library round trip."""
from collections import defaultdict
import json
import posixpath
import re
from zipfile import ZipFile

from lxml import etree

from office_package import WORD, checked_entries, read_xml, relationship_target, write_parts, xml_bytes

DRAW = '{http://schemas.openxmlformats.org/drawingml/2006/main}'
REL = '{http://schemas.openxmlformats.org/officeDocument/2006/relationships}'
SLIDE = '{http://schemas.openxmlformats.org/presentationml/2006/main}'
WORD_STORY = re.compile(r'word/(?:document|header\d*|footer\d*|footnotes|endnotes|comments)\.xml$')
SLIDE_STORY = re.compile(r'ppt/(?:slides/slide|notesSlides/notesSlide)\d+\.xml$')


def relations(archive, part):
    directory, filename = posixpath.split(part)
    path = posixpath.join(directory, '_rels', filename + '.rels')
    if path not in archive.NameToInfo:
        return {}
    result = {}
    for rel in read_xml(archive, path):
        target = rel.get('Target', '')
        if rel.get('TargetMode') != 'External':
            target = relationship_target(directory, target)
        result[rel.get('Id')] = (rel.get('Type', '').rsplit('/', 1)[-1], target)
    return result


def presentation_parts(archive):
    # Slide numbers are defined by sldIdLst. Filename order changes after a reorder.
    part = 'ppt/presentation.xml'
    root = read_xml(archive, part)
    links = relations(archive, part)
    slides = []
    for item in root.findall('p:sldIdLst/p:sldId', {'p': SLIDE[1:-1]}):
        kind, target = links[item.get(REL + 'id')]
        if kind != 'slide' or target not in archive.NameToInfo:
            raise ValueError('Missing presentation slide')
        slides.append(target)
    size = root.find(SLIDE + 'sldSz')
    dimensions = [round(int(size.get(key)) / 914400, 3) for key in ('cx', 'cy')] if size is not None else None
    return slides, dimensions


def reorder_slides(source, target, order):
    """Keep slide identities, animations, notes, media, charts and links intact."""
    if source.resolve() == target.resolve() or source.suffix.lower() != '.pptx' or target.suffix.lower() != '.pptx':
        raise ValueError('Write to a separate .pptx file')
    with ZipFile(source) as archive:
        checked_entries(archive)
        slides, _ = presentation_parts(archive)
        if not slides or sorted(order) != list(range(1, len(slides) + 1)):
            raise ValueError(f'List every slide from 1 to {len(slides)} exactly once')
        root = read_xml(archive, 'ppt/presentation.xml')
        if root.find('.//{*}sectionLst') is not None:
            raise ValueError('This presentation uses sections. Update section membership and slide order together.')
        sequence = root.find(SLIDE + 'sldIdLst')
        ids = sequence.findall(SLIDE + 'sldId')
        for index, number in enumerate(order):
            sequence.insert(index, ids[number - 1])
        write_parts(archive, target, {'ppt/presentation.xml': xml_bytes(root)})
    return {'path': str(target), 'order': order}


def ancestor(element, tags):
    return next((parent for parent in element.iterancestors() if parent.tag in tags), None)


def paragraph_text(paragraph, ns):
    pieces = []
    for item in paragraph.iter(ns + 't', ns + 'br', ns + 'tab', ns + 'cr'):
        # Text boxes can be nested inside a Word paragraph and have their own locators.
        if ancestor(item, {ns + 'p'}) != paragraph:
            continue
        if item.tag == ns + 't':
            pieces.append(item.text or '')
        else:
            pieces.append('\t' if item.tag == ns + 'tab' else '\n')
    return ''.join(pieces)


def table_locations(root, ns):
    cells = {}
    for table, tbl in enumerate(root.iter(ns + 'tbl'), 1):
        for row, tr in enumerate(tbl.iterchildren(ns + 'tr'), 1):
            for column, tc in enumerate(tr.iterchildren(ns + 'tc'), 1):
                cells[tc] = {'table': table, 'row': row, 'column': column}
    return cells


def word_records(archive):
    parts = sorted(name for name in archive.namelist() if WORD_STORY.fullmatch(name))
    if 'word/document.xml' not in parts:
        raise ValueError('Missing Word document')
    for part in sorted(parts, key=lambda name: name != 'word/document.xml'):
        root = read_xml(archive, part)
        links = relations(archive, part)
        cells = table_locations(root, WORD)
        pictures = set()
        for number, paragraph in enumerate(root.iter(WORD + 'p'), 1):
            record = {'part': part, 'paragraph': number, 'text': paragraph_text(paragraph, WORD)}
            style = paragraph.find(WORD + 'pPr/' + WORD + 'pStyle')
            if style is not None:
                record['style'] = style.get(WORD + 'val')
            record.update(cells.get(ancestor(paragraph, {WORD + 'tc'}), {}))
            if ancestor(paragraph, {WORD + 'txbxContent'}) is not None:
                record['text_box'] = True
            note = ancestor(paragraph, {WORD + name for name in ('footnote', 'endnote', 'comment')})
            if note is not None:
                record['note_id'] = note.get(WORD + 'id')
                if note.get(WORD + 'author'):
                    record['author'] = note.get(WORD + 'author')
            deleted = ''.join(item.text or '' for item in paragraph.iter(WORD + 'delText'))
            if deleted:
                record['deleted'] = deleted
            fields = ''.join(item.get(WORD + 'instr') or item.text or ''
                             for item in paragraph.iter(WORD + 'instrText', WORD + 'fldSimple'))
            if fields:
                record['fields'] = fields
            if paragraph.find('.//' + WORD + 'ins') is not None:
                record['has_insertions'] = True
            equations = paragraph.findall('.//{http://schemas.openxmlformats.org/officeDocument/2006/math}oMath')
            if equations:
                record['math_text'] = ' | '.join(''.join(eq.itertext()) for eq in equations)
            if record['text'] or len(record) > 3:
                yield record
            for drawing in paragraph.iter(WORD + 'drawing'):
                if ancestor(drawing, {WORD + 'p'}) != paragraph:
                    continue
                blip = drawing.find('.//' + DRAW + 'blip')
                if blip is None:
                    continue
                rid = blip.get(REL + 'embed') or blip.get(REL + 'link')
                target = links.get(rid, ('', None))[1]
                pictures.add(target)
                image = {'kind': 'image', 'part': part, 'paragraph': number, 'target': target}
                props = drawing.find('.//{*}docPr')
                if props is not None:
                    image['name'] = props.get('name')
                    if props.get('descr') or props.get('title'):
                        image['alt_text'] = props.get('descr') or props.get('title')
                yield image
        for kind, target in links.values():
            if kind in ('hyperlink', 'chart') or (kind == 'image' and target not in pictures):
                yield {'part': part, 'kind': kind, 'target': target}
            if kind == 'chart' and target in archive.NameToInfo:
                yield from chart_records(archive, target)
            if kind == 'diagramData' and target in archive.NameToInfo:
                yield from diagram_records(archive, target)


def diagram_records(archive, part):
    for point in read_xml(archive, part).iter('{*}pt'):
        text = '\n'.join(paragraph_text(p, DRAW) for p in point.iter(DRAW + 'p')).strip()
        if text:
            yield {'kind': 'diagram', 'part': part, 'point_id': point.get('modelId'), 'text': text}


def chart_records(archive, part):
    chart = read_xml(archive, part)
    for number, series in enumerate(chart.iter('{*}ser'), 1):
        for field in series:
            if not isinstance(field.tag, str):
                continue
            key = etree.QName(field).localname
            if key not in ('tx', 'cat', 'val', 'xVal', 'yVal', 'bubbleSize'):
                continue
            values = [value.text or '' for value in field.iter('{*}v')]
            yield {'kind': 'chart', 'part': part, 'series': number, 'field': key,
                   'formula': field.findtext('.//{*}f'), 'text': ' | '.join(values)}


def presentation_authors(archive):
    authors = {}
    for kind, target in relations(archive, 'ppt/presentation.xml').values():
        if kind in ('commentAuthors', 'authors') and target in archive.NameToInfo:
            for author in read_xml(archive, target):
                if author.get('id') and author.get('name'):
                    authors[author.get('id')] = author.get('name')
    return authors


def slide_records(archive, part, slide_numbers, authors, notes=False):
    root = read_xml(archive, part)
    links = relations(archive, part)
    if not notes:
        yield {'kind': 'slide', 'part': part, 'hidden': root.get('show') in ('0', 'false'),
               'layout': next((target for kind, target in links.values() if kind == 'slideLayout'), None)}
    cells = table_locations(root, DRAW)
    paragraphs = {p: number for number, p in enumerate(root.iter(DRAW + 'p'), 1)}
    for shape in root.iter(SLIDE + 'sp', SLIDE + 'pic', SLIDE + 'graphicFrame', SLIDE + 'cxnSp', SLIDE + 'grpSp'):
        props = shape.find('./*/' + SLIDE + 'cNvPr')
        if props is None:
            continue
        record = {'part': part, 'shape_id': props.get('id'), 'name': props.get('name')}
        placeholder = shape.find('./*/' + SLIDE + 'nvPr/' + SLIDE + 'ph')
        if placeholder is not None:
            record['placeholder'] = placeholder.get('type', 'obj')
            if notes and record['placeholder'] in ('sldImg', 'sldNum', 'hdr', 'ftr', 'dt'):
                continue
        if props.get('descr'):
            record['alt_text'] = props.get('descr')
        group = ancestor(shape, {SLIDE + 'grpSp'})
        if group is not None:
            record['group_id'] = group.find('./*/' + SLIDE + 'cNvPr').get('id')
        xfrm = shape.find(SLIDE + 'xfrm')
        if xfrm is None:
            xfrm = shape.find('./*/' + DRAW + 'xfrm')
        if xfrm is not None:
            off, ext = xfrm.find(DRAW + 'off'), xfrm.find(DRAW + 'ext')
            if off is not None and ext is not None:
                record['box_in'] = [round(int(value) / 914400, 3) for value in
                                    (off.get('x'), off.get('y'), ext.get('cx'), ext.get('cy'))]
        group_shape = shape.tag == SLIDE + 'grpSp'
        # A slide jump targets an internal relationship. Resolve the current
        # number from the presentation order, even after moving either slide.
        for action in (props if group_shape else shape).iter(DRAW + 'hlinkClick', DRAW + 'hlinkMouseOver'):
            kind, target = links.get(action.get(REL + 'id'), ('', None))
            if kind == 'slide':
                yield {**record, 'kind': 'slide_link', 'target': target, 'target_slide': slide_numbers.get(target)}
        if group_shape:
            yield {**record, 'kind': 'group'}
            continue
        image = shape.find('.//' + DRAW + 'blip')
        if image is not None:
            record['media'] = links.get(image.get(REL + 'embed') or image.get(REL + 'link'), ('', None))[1]
        has_text = False
        for paragraph in shape.iter(DRAW + 'p'):
            text = paragraph_text(paragraph, DRAW)
            if not text:
                continue
            has_text = True
            cell = cells.get(ancestor(paragraph, {DRAW + 'tc'}), {})
            sizes = sorted({int(run.get('sz')) / 100 for run in paragraph.iter(DRAW + 'rPr') if run.get('sz')})
            yield {**record, **cell, 'kind': 'notes' if notes else 'text',
                   **({'font_pt': sizes[:8]} if sizes else {}),
                   'paragraph': paragraphs[paragraph], 'text': text}
        if not has_text and not notes:
            yield {**record, 'kind': 'picture' if image is not None else 'shape'}
    for kind, target in links.values():
        if kind == 'notesSlide' and not notes:
            yield from slide_records(archive, target, slide_numbers, authors, notes=True)
        elif kind == 'comments' and target in archive.NameToInfo:
            for comment in read_xml(archive, target).iter('{*}cm', '{*}reply'):
                author = comment.get('authorId')
                text = comment.findtext(SLIDE + 'text')
                if text is None:
                    text = '\n'.join(paragraph_text(p, DRAW) for p in comment.findall('./{*}txBody/' + DRAW + 'p'))
                yield {'kind': 'comment', 'part': target, 'author': authors.get(author, author),
                       'comment_id': comment.get('id') or comment.get('idx'), 'text': text}
        elif kind == 'diagramData' and target in archive.NameToInfo:
            yield from diagram_records(archive, target)
        elif kind == 'chart' and target in archive.NameToInfo:
            yield from chart_records(archive, target)
        elif kind in ('hyperlink', 'video', 'audio'):
            yield {'part': part, 'kind': kind, 'target': target}


def sheet_records(book, selected):
    if selected and selected not in book.sheetnames:
        raise ValueError('No such sheet')
    for sheet in book.worksheets:
        if selected and sheet.title != selected:
            continue
        yield {'sheet': sheet.title, 'kind': 'sheet', 'visibility': sheet.sheet_state,
               'rows': sheet.max_row, 'columns': sheet.max_column}
        # Do not let an inflated or stale dimension conceal data or allocate a giant rectangle.
        sheet.reset_dimensions()
        for row in sheet.iter_rows():
            for cell in row:
                if cell.value is not None:
                    yield {'sheet': sheet.title, 'cell': cell.coordinate, 'type': cell.data_type,
                           'text': str(getattr(cell.value, 'text', cell.value))}


def page_records(records, query, offset, limit):
    if offset < 0 or not 1 <= limit <= 100:
        raise ValueError('Use a nonnegative offset and a limit from 1 to 100')
    items, length, index = [], 0, 0
    literal = re.compile(re.escape(query), re.IGNORECASE) if query else None
    width = 1600
    for record in records:
        text = record.get('text', '')
        # Search the entire paragraph, including phrases that cross chunk boundaries.
        # Return context around a match at the end of a long paragraph immediately.
        starts = range(0, max(len(text), 1), width)
        if literal and not any(literal.search(str(value)) for key, value in record.items()
                               if key != 'text' and value is not None):
            starts = match_windows(text, literal, width)
        for start in starts:
            if index >= offset:
                item = record.copy()
                for key, value in record.items():
                    if key != 'text' and isinstance(value, str) and len(value) > 500:
                        hit = literal.search(value) if literal else None
                        pos = max(0, hit.start() - 100) if hit else 0
                        item[key] = value[pos:pos + 500]
                        item.setdefault('truncated_fields', []).append(key)
                if 'text' in item:
                    item['text'] = text[start:start + width]
                    if len(text) > width:
                        item.update(text_offset=start, total_chars=len(text))
                length += len(json.dumps(item, ensure_ascii=False))
                if len(items) == limit or (items and length > 9500):
                    return {'items': items, 'next_offset': index}
                items.append(item)
            index += 1
    return {'items': items, 'next_offset': None}


def match_windows(text, literal, width):
    end = 0
    for match in literal.finditer(text):
        if match.end() <= end:
            continue
        start = min(max(0, len(text) - width), max(0, match.start() - 200))
        yield start
        end = start + width


def inspect_office(source, *, slide=None, sheet=None, query='', offset=0, limit=40):
    with ZipFile(source) as archive:
        checked_entries(archive)
        names = set(archive.namelist())
        if slide is not None and 'ppt/presentation.xml' not in names:
            raise ValueError('Use slide only for a presentation')
        if sheet is not None and 'xl/workbook.xml' not in names:
            raise ValueError('Use sheet only for a workbook')
        if 'ppt/presentation.xml' in names:
            slides, dimensions = presentation_parts(archive)
            if slide is not None and not 1 <= slide <= len(slides):
                raise ValueError(f'Choose a slide from 1 to {len(slides)}')
            numbers = {name: i for i, name in enumerate(slides, 1)}
            authors = presentation_authors(archive)
            records = ({'slide': i, **item} for i, part in enumerate(slides, 1)
                       if slide is None or i == slide for item in slide_records(archive, part, numbers, authors))
            return {'format': 'pptx', 'slides': len(slides), 'size_in': dimensions,
                    **page_records(records, query, offset, limit)}
        if 'word/document.xml' in names:
            return {'format': 'docx', **page_records(word_records(archive), query, offset, limit)}
        if 'xl/workbook.xml' in names:
            from openpyxl import load_workbook
            with source.open('rb') as stream:
                book = load_workbook(stream, read_only=True, keep_links=False)
                try:
                    return {'format': 'xlsx', 'sheets': len(book.sheetnames),
                            **page_records(sheet_records(book, sheet), query, offset, limit)}
                finally:
                    book.close()
        raise ValueError('Expected a Word, PowerPoint or Excel OOXML file')


def field_results(root):
    """A Word field (e.g. the table of contents) can span many paragraphs."""
    depth = 0
    for node in root.iter(WORD + 'fldChar', WORD + 't'):
        if node.tag == WORD + 'fldChar':
            kind = node.get(WORD + 'fldCharType')
            if kind == 'begin':
                depth += 1
            elif kind == 'end':
                depth = max(0, depth - 1)
        elif depth:
            yield node


def text_groups(paragraph, ns, protected):
    """Group adjacent text runs. Never overwrite a field, tab, hyperlink boundary or revision."""
    group, previous_link = [], None
    for child in paragraph:
        if child.tag == ns + 'r':
            link = child.find('.//' + DRAW + 'hlinkClick')
            link_id = link.get(REL + 'id') if link is not None else None
            if link_id != previous_link:
                yield group
                group = []
            previous_link = link_id
            for item in child:
                if item.tag == ns + 't' and item not in protected:
                    group.append(item)
                elif item.tag != ns + 'rPr':
                    yield group
                    group = []
        else:
            yield group
            group = []
            if child.tag == WORD + 'hyperlink':
                yield from text_groups(child, ns, protected)
    yield group


def replace_once(paragraph, ns, find, replace, protected):
    if not isinstance(find, str) or not find or not isinstance(replace, str) or any(c in replace for c in '\r\n\t'):
        raise ValueError('Provide nonempty find text and a single-line replacement string')
    matches = []
    for nodes in text_groups(paragraph, ns, protected):
        text = ''.join(node.text or '' for node in nodes)
        start = text.find(find)
        if start >= 0:
            if text.find(find, start + 1) >= 0:
                raise ValueError('Ambiguous replacement. Include more surrounding text')
            matches.append((nodes, start))
    if len(matches) != 1:
        raise ValueError(f'Expected one contiguous match, found {len(matches)}. Inspect the paragraph and its formatting')
    nodes, start = matches[0]
    end = start + len(find)
    position = 0
    for node in nodes:
        original = node.text or ''
        stop = position + len(original)
        if stop > start and position < end:
            # The new span inherits the first run. Preserve the suffix in its own run.
            prefix = original[:max(0, start - position)]
            suffix = original[max(0, end - position):]
            node.text = prefix + (replace if position <= start else '') + suffix
            if ns == WORD and node.text != node.text.strip():
                node.set('{http://www.w3.org/XML/1998/namespace}space', 'preserve')
        position = stop


def replace_text(source, target, edits):
    if source.resolve() == target.resolve() or source.suffix.lower() != target.suffix.lower():
        raise ValueError('Write to a separate file with the same extension')
    if not isinstance(edits, list) or not edits:
        raise ValueError('Expected an array of {part, paragraph, find, replace} edits')
    by_part = defaultdict(list)
    for edit in edits:
        if not isinstance(edit, dict) or set(edit) != {'part', 'paragraph', 'find', 'replace'}:
            raise ValueError('Each edit needs exactly part, paragraph, find and replace')
        by_part[edit['part']].append(edit)
    with ZipFile(source) as archive:
        checked_entries(archive)
        changes = {}
        for part, requests in by_part.items():
            if source.suffix.lower() == '.docx' and WORD_STORY.fullmatch(part):
                ns = WORD
            elif source.suffix.lower() == '.pptx' and SLIDE_STORY.fullmatch(part):
                ns = DRAW
            else:
                raise ValueError('Use a Word story, presentation slide or notes part from inspect')
            root = read_xml(archive, part)
            paragraphs = list(root.iter(ns + 'p'))
            protected = set(field_results(root)) if ns == WORD else set()
            for edit in requests:
                number = edit['paragraph']
                if type(number) is not int or not 1 <= number <= len(paragraphs):
                    raise ValueError(f'Invalid paragraph in {part}')
                try:
                    replace_once(paragraphs[number - 1], ns, edit['find'], edit['replace'], protected)
                except ValueError as error:
                    raise ValueError(f'{part} paragraph {number}: {error}') from error
            changes[part] = xml_bytes(root)
        write_parts(archive, target, changes)
    return {'path': str(target), 'replacements': len(edits), 'parts': list(changes)}
