---
name: xlsx
description: Inspect, create and edit Excel workbooks with openpyxl, XlsxWriter and LibreOffice Calc. Use for data, formulas, charts, tables, formatting and print layout.
---

# Excel workbooks

Run scripts with `office-python` through `exec_command`. openpyxl 3.1.5 and XlsxWriter are installed. For existing workbooks, use `tools.office__inspect_office_file` with a chat `file_id` or workspace `path`. Filter by exact `sheet` title or case-insensitive literal `query` and follow `next_offset`. It returns sheet visibility, coordinates, cell types, text and formulas. For exhaustive calculations, iterate the full source with Python. Copy read-only sources into the workspace before editing. Use `office-files import source.xls source.xlsx` for older workbooks. Keep originals.

Use `Workbook()` for new files and `load_workbook(path, data_only=False)` for edits. Inspect sheets, formulas, styles, merged cells, and print settings first. `data_only=True` reads cached results and must not be used for an edit/save workflow that needs to preserve formulas. openpyxl does not calculate formulas.

Use XlsxWriter for new workbooks with formatted tables, charts, conditional formats, validations or sparklines. Use `with xlsxwriter.Workbook("report.xlsx", {"strings_to_formulas": False, "strings_to_urls": False}) as book:` to close the archive reliably. Write user-provided text as strings, trusted formulas with `write_formula`, and deliberate links with `write_url`. Anchor charts to worksheet ranges so they remain editable. Calculate and supply an accurate cached formula result when available. Reopen the final file to check formula strings and cell types.

For edits, preserve sheet visibility, names, named ranges, formulas, hyperlinks, filters, frozen panes, charts, validation rules and conditional formats. Verify that insertions and deletions maintain formula and chart references, especially across worksheets. Avoid loading large data-only sheets into memory when `read_only=True` suffices. For unsupported native features, inspect the original package and compare the output before deciding whether a library round trip is safe.

Make the workbook usable by the intended reader. Label units, periods and assumptions. Preserve numeric and date types, keep missing values distinct from zero, and use formulas for derived values that must update when inputs change. Check a representative calculation and reconcile totals with the source.

Apply readable number formats. Set print areas for all intended visible data, column widths, row heights, repeated headers, and sensible page orientation. Fit to page width without forcing a long sheet onto one unreadable page. Do not hide content or narrow a print area to evade review.

For unsupported features such as macros or shapes that may be lost, preserve the original and complete any safe analysis. Explain the limitation and ask before providing a lossy conversion.

Omit generator credits and tooling details from file properties. Use `office-files export-pdf report.xlsx report.pdf` for a requested print export and inspect its pages.

Call `tools.office__validate_office_file` on the saved workbook. It checks the package and readability and uses a temporary LibreOffice Calc copy to check recalculated formulas without overwriting your file. Formula checking uses Calc, not Microsoft Excel; static rendering does not prove external data connections or interactive features work. For formula-driven new workbooks, request recalculation on open with `CalcProperties(fullCalcOnLoad=True)` from `openpyxl.workbook.properties`.

Render every output page in batches of up to four with `tools.office__render_office_preview` and verify data, headings, formula results, print coverage, clipped cells, and page breaks. Record visual_reviews through `tools.office__validate_office_file` with the source_sha256. Any edit requires fresh validation and review. After three unsuccessful repair cycles explain the blocker without attaching the draft. Finish only when approved is true, using the same workspace path. The reviewed delivery copy has generator properties removed.
