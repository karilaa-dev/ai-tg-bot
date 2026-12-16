---
name: openscad
description: Create or edit parametric OpenSCAD models and deliver a print-ready STL with one inline exact render, plus SCAD source only when requested.
---

# OpenSCAD models

`openscad-build` is already installed in the thread's sandbox toolbox. Work under `/home/user/workspace`. Do not probe for, install, or replace OpenSCAD, POV-Ray, CAD libraries, slicers, or printer profiles. Do not generate the mesh with Python or another CAD tool. The wrapper handles OpenSCAD, POV-Ray and mesh validation together.

## Build and inspect

Create or update `model.scad`. Use millimeters, expose important dimensions as named variables, and keep the model self-contained. Do not introduce BOSL2 or other libraries. For expensive curves, `$preview` may select a lower facet count while the final render uses the full value.

Check the dimensions in the source against the request, including inner versus outer diameters, wall thicknesses and mating clearances. State any fit assumptions that affect use. A render alone cannot prove physical fit. Keep both visual inspections.

After saving the SCAD file, run the fast internal preview with `exec_command` in the model directory.

```bash
openscad-build preview model.scad
```

Inspect the actual PNG in Code Mode with `image(await tools.view_image({path}))`. Use the absolute path printed by `openscad-build` for `model.preview.png`. Check the overall shape, holes, joins, clearances, orientation, and whether the result matches the request. Correct, rebuild, and inspect again only when the image reveals a problem. Preview geometry may use lower detail selected by `$preview`.

Use one automatically framed isometric view by default. Render extra temporary camera views only when the user asks for them or one view leaves the geometry ambiguous. Do not add separate view tools or deliver extra views unless requested.

Once the preview is correct, run the exact build with `exec_command`.

```bash
openscad-build final model.scad
```

This produces and validates a binary `model.stl` and `model.final.png` together. Do not run separate existence, format, dimension, size, or mesh-validation commands after a successful build. If the wrapper reports that the STL exceeds the delivery limit, reduce excessive facet counts and rebuild without silently changing the model's dimensions. Open `model.final.png` with `view_image` and rebuild only if it exposes a problem. If the build succeeds but inspection fails, retry only `view_image` for that image.

## Delivery gate

After the exact build and visual inspection succeed, call `tools.prepare_response` and give your final reply. Use the exact build paths in `files`. For a model in the workspace root, include these two files once each by default.

1. `/home/user/workspace/model.stl` with `delivery: "document"`
2. `/home/user/workspace/model.final.png` with `mime: "image/png"` and `delivery: "photo_only"`

Include a concise final explanation in `text` or the PNG caption. Partial failures retain successful attachments. Repair only failed paths.

Queue `/home/user/workspace/model.scad` with `delivery: "document"` only when the user explicitly asks for the SCAD or editable source. Do not generate or deliver 3MF. Never deliver `model.preview.png`, attach draft revisions, or send the final PNG as a document. If a build or inspection fails, address the reported cause and retry the affected step. Explain any remaining blocker without claiming completion.
