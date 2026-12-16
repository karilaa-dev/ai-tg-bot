---
name: pptxgenjs
description: Create visually designed, editable PowerPoint presentations with researched imagery, original artwork, diagrams, tables, and charts. Use pptx-edit for changes to an existing PPTX.
---

# New PowerPoint presentations

Use preinstalled PptxGenJS 4.0.1. Write CommonJS scripts in the workspace and run `pptxgenjs-run deck.cjs`. `require('pptxgenjs')` resolves through the wrapper. Keep the script and original assets for revisions. Preserve explicit visual preferences. If the user supplied an existing presentation or template, start with the pptx-edit skill and `tools.office__inspect_office_file`. When turning a report into slides, extract its main claims and supporting figures, then build a story for the audience. Carry over source labels, caveats and useful presenter detail into notes.

## Audience and purpose

Identify what the audience should understand or decide. Infer reasonable scope for a short brief. Give each slide one job and a title that conveys its point. Put useful supporting detail in `slide.addNotes(...)`. Keep internal drafting instructions out of both slides and notes.

Choose imagery, type and color that suit the subject and the user's brief. Check language coverage with `fc-list`. Design the opening and a representative body slide together so the approach works for both. Vary layouts according to the material while maintaining a consistent visual hierarchy.

For topics such as places, products, architecture, history and nature, gather relevant photos before composing slides, even without a separate picture request. Make the defining details visible at presentation size. Use editable diagrams or text when they better explain the idea.

For explicitly requested original art or generative edits follow the current turn’s image instructions. Specify aspect ratio, focal point and crop space. Inspect the preview, confirm a local source path before embedding and avoid reattaching queued images. Label speculative scenes that could be mistaken for evidence. Use supplied or retrieved material for factual photos and logos.

## Find usable image assets

- When available, use `tools.chat__web_extract` with `include_images: true`. Otherwise look for originals on relevant source pages or through public APIs. Official sources, museums, and Wikimedia Commons are useful starting points.
- Download selected URLs into `assets/` with `exec_command`. Use URLs actually returned by tools or a public API. Check the response is an image, inspect its dimensions, and call `view_image` before placing it. Descriptions and filenames do not establish what an image depicts.
- Preserve source page URLs, image URLs, creator/license information when supplied, and attribution requirements in an asset manifest or speaker notes. Cite factual claims separately. Do not invent credits or assume that discovery grants unrestricted reuse.
- If a download fails, try another credible source or its image API. If retrieval fails, complete the other slides and disclose the gap. Ask before replacing a required photo with a different deliverable. Failed retrieval does not authorize generation.

## Compose for the material

Select a composition that helps the audience understand each point.

- An opening image can occupy the whole slide with a short title in its quiet area, or share space with a large typographic title. Choose a crop with a recognizable focal point.
- A real project can use one large photograph or plan with two or three short annotations anchored to visible details.
- A route or process can use an editable diagram whose connections carry information, instead of paragraphs placed in separate cards.
- A comparison can use two aligned images, a chart, or a before/after composition. Charts require real, cited values; do not fabricate data to fill space.
- A speculative scene can pair original artwork with a small, clearly labeled scenario. A closing slide should land the central idea; detailed sources belong in notes or a quiet appendix.

Keep text, labels, tables and charts editable. Preserve image proportions. Check readability at presentation size, cutting excess copy before shrinking text. Keep captions clear of busy image areas.

Account for rendered line count: a two-line title needs a taller box and a lower starting position for the next block. Keep clear space between a wrapped heading, its subtitle, and the body. Do not reuse one-line heading geometry on every slide. At review time, inspect these gaps at full slide size, not just whether bounding boxes technically intersect.

## Build editable content

Use `deck.layout = "LAYOUT_WIDE"` for a 13.333 × 7.5 inch canvas unless a different format is requested. Establish a common left edge, margins, title rhythm, type scale, chart colors and footer treatment. Use `deck.defineSlideMaster` for recurring elements and `deck.addSlide({masterName: "BODY"})` to apply a defined master. Choose fonts installed for the language and test line breaks with the actual text. Start around 30–40 pt for headings and 18–24 pt for body text and adjust for the audience. Keep supporting text readable. Avoid decorative clutter, repetitive cards, tiny labels and arbitrary slide numbers.

Use `addText` with rich text runs for emphasis, `addShape` for editable diagrams, `addTable` for tabular data and `addChart` with numeric series for charts backed by embedded workbooks. Give meaningful names to shapes and alt text to images. Preserve units, category order and source notes. Use consistent scales across comparisons. For a complex visual, plan its bounding boxes and reading order before drawing. Keep editable labels separate from photographs. Verify any auto-paginated tables and look for unintended extra slides.

Set an accurate document title if useful. Leave generator credits, tool names, fabricated author/company names, private paths and drafting prompts out of properties. Keep genuine attributions.

## Author and review

The two-slide example at `/opt/office/node/example-deck.cjs` demonstrates native text, a table, chart, image crop and speaker notes. Run `pptxgenjs-run /opt/office/node/example-deck.cjs example.pptx` for the editable comparison bars, or append an image path and quoted alt text to use a photograph. Adapt the design to the brief.

Use the helpers in `/opt/office/node/pptx-helpers.cjs` for the following tasks.

- `text(slide, value, {x,y,w,h}, options)` with geometry in inches and font size in points.
- `picture(slide, absolutePath, {x,y,w,h,altText,focusX,focusY}, 'contain' | 'crop')` measures the image. Contain shows the entire image. Crop fills the box with an editable crop. Optional horizontal and vertical focus values run from 0 (left or top) to 1 (right or bottom), centered at 0.5. Inspect the actual crop around faces, objects and captions.
- `await save(deck, fileName)`, the writer that cleans library properties in the deck and embedded workbooks and fixes unused master declarations. Put asynchronous work inside `async function main()` and surface failures with `main().catch(error => { console.error(error); process.exitCode = 1; })`.

Save the actual PPTX, run `tools.office__validate_office_file`, read any hidden-slide and layout warnings, and render every slide with `tools.office__render_office_preview` in batches of up to four. Review both individual slides and the sequence. Check imagery relevance, meaningful visual hierarchy, presentation-size legibility, composition variety, image crops, and whether the title's point is evident at a glance, as well as clipping, overlap, contrast, and content accuracy. A slide may be mechanically clean and still need redesign. Revise weak slides before recording passing visual_reviews with the current source_sha256. Every edit requires fresh review.

After three unsuccessful repair cycles, explain the blocker and retain the workspace draft without attaching it. When approved, pass the same workspace path to `tools.prepare_response`. Use `office-files export-pdf deck.pptx slides.pdf` for a requested PDF and inspect the result. Send only the requested deliverables. Describe its useful content briefly. Validation metadata, renderer versions, hashes, and page-review counts are internal checks; include them in user-facing text or captions only when requested.
