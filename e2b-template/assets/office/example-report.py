"""Editable report example. Run with office-python example-report.py output.docx."""
from pathlib import Path
import sys
from tempfile import TemporaryDirectory

from docx import Document
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from docx.shared import Inches, Pt, RGBColor
from office_package import prepare_package


def build_report():
    document = Document()
    document.core_properties.title = 'Orchard harvest'
    section = document.sections[0]
    section.page_width, section.page_height = Inches(8.5), Inches(11)
    section.left_margin = section.right_margin = Inches(1)
    section.top_margin = section.bottom_margin = Inches(0.9)

    for name, size, color in [('Normal', 12, '243448'), ('Title', 34, '173552'),
                              ('Heading 1', 18, '116756'), ('Footer', 10, '455F70')]:
        style = document.styles[name]
        style.font.name, style.font.size = 'Carlito', Pt(size)
        style.font.color.rgb = RGBColor.from_string(color)
        style.paragraph_format.widow_control = True
        if name in ('Heading 1', 'Title'):
            style.paragraph_format.keep_with_next = True
    document.styles['Normal'].paragraph_format.space_after = Pt(7)

    footer = section.footer.paragraphs[0]
    footer.alignment = WD_ALIGN_PARAGRAPH.RIGHT
    footer.add_run('Orchard harvest    /    ')
    page = OxmlElement('w:fldSimple')
    page.set(qn('w:instr'), 'PAGE')
    footer._p.append(page)

    document.add_heading('Orchard harvest', level=0)
    lead = document.add_paragraph()
    lead.add_run('Harvest volume rose 15% ').bold = True
    lead.add_run('in the second week. The north block accounted for 12 of the 15 additional crates.')
    document.add_heading('Crates collected by block', level=1)
    table = document.add_table(rows=0, cols=3)
    table.style = 'Light Shading Accent 1'
    table.autofit = False
    for column, width in zip(table.columns, [3.0, 1.75, 1.75]):
        column.width = Inches(width)
    for values in [('Block', 'Week 1', 'Week 2'), ('North', 60, 72), ('South', 40, 43), ('Total', 100, 115)]:
        row = table.add_row()
        row._tr.get_or_add_trPr().append(OxmlElement('w:cantSplit'))
        for index, (cell, value) in enumerate(zip(row.cells, values)):
            paragraph = cell.paragraphs[0]
            if index:
                paragraph.alignment = WD_ALIGN_PARAGRAPH.RIGHT
            paragraph.add_run(str(value)).bold = values[0] in ('Block', 'Total')
    table.rows[0]._tr.get_or_add_trPr().append(OxmlElement('w:tblHeader'))
    document.add_heading('Packing plan', level=1)
    document.add_paragraph('Reserve 15 additional crate spaces if the second week’s pace holds.')
    return document


if __name__ == '__main__':
    with TemporaryDirectory() as tmp:
        draft = Path(tmp) / 'draft.docx'
        build_report().save(draft)
        prepare_package(draft, Path(sys.argv[1]), force_copy=True)
