---
name: baku
description: Use Baku and headless Blender for general-purpose 3D modeling, editing .blend files, materials, lighting, GLB assets, still renders and 3D animation. Use OpenSCAD for dimensioned parametric parts and print-ready STL work.
---

# General 3D work with Baku

Use the installed `ba` CLI through `exec_command`. It drives headless Blender 5.3 with Psychoscript, JavaScript with Blender's data and operator APIs. Use `D` for `bpy.data`, `C` for `bpy.context` and `await ba.*` for Baku commands. Look up syntax with `ba guide`, `ba describe render.frame --full` or `ba describe export.glb`. If `ba` is missing on an older or ARM image, explain the limitation. Do not install or update it.

The bundled references in `/opt/baku/skills/baku/references/` cover the JavaScript bindings (`js.md`), cameras and asset libraries (`scene.md`) and keyframes (`animation.md`).

## Build or revise

Work in a project directory under `/home/user/workspace`. Read the runnable example, then adapt it to the brief. It builds a new scene, saves an editable Blender file, exports one mesh and renders a small preview. Change the geometry, composition, materials, lighting and filenames for the actual project.

```bash
cat /usr/local/share/ai-tg-bot/baku/example.js
```

Run each round from that directory with a distinct session name for the project. Keep related commands in one shell invocation. The temporary session can disappear between commands or turns. Save work in the workspace before shutting down, and keep the script for revisions.

```bash
set -e
trap 'ba --session studio session.shutdown >/dev/null' EXIT
ba --session studio script scene.js --root "$PWD"
```

- For edits, restore uploaded sources with `materialize_chat_files` and work on a copy. Replace the example's reset with `await ba.session.open({path: "/home/user/workspace/studio/source.blend"})`, inspect with `await ba.scene.inspect({})` and save to a new path. For GLB or glTF use `await ba.asset.import({path: "model.glb"})` in an empty scene. Keep embedded scripts disabled. Opening or resetting replaces the live scene.
- Use Cycles on CPU. Set `scene.render.engine = "CYCLES"` and `scene.cycles.device = "CPU"`. Pass `device: "CPU"` when rendering. EEVEE, Workbench and GPU baking are unavailable. Start with small, low-sample drafts. Raise resolution and samples after checking the composition.
- Build actual geometry. Check scale, silhouette, seams, surface detail, contact, shadows and framing from useful angles. For animation, key the moving parts with calls such as `model.keyframe_insert("rotation_euler", {frame: 12})`. Account for weight, anatomy and collisions. Inspect key frames and transitions before rendering the full sequence with `await ba.render.sequence({device: "CPU", out_dir: "frames", frame_start: 1, frame_end: 48, encode_mp4: "clip.mp4"})`. This writes `frames/clip.mp4`.

## Verify and deliver

Open the actual rendered PNG with `view_image`. Fix defects and review again. Reopen saved scenes to verify edits and dependencies. For static GLB exports, check triangle counts, bounds and material appearance. `ba.export.glb` exports the current frame. Keep animated scenes in Blender unless another format is requested. Check finished videos with `ffprobe` and inspect frames from the encoded file.

Honor the requested format. Default to a self-contained GLB for a portable static model, a packed .blend for an editable scene, PNG for a still or H.264 MP4 with yuv420p and AAC if there is audio for a video. Use `prepare_response` with absolute workspace paths, document delivery for models and videos and photo delivery for stills. Keep drafts, test renders and source scripts private unless requested.
