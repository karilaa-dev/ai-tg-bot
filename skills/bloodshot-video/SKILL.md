---
name: bloodshot-video
description: Create videos, animated diagrams, motion graphics, explainers, titles, caption effects, audio visualizers and loops with Bloodshot JSON timelines or custom Blood films. Render Lottie assets and requested GIFs.
---

# Make a video with Bloodshot

Work in a project directory under `/home/user/workspace` using `exec_command`. Bloodshot 0.1.1 runs headlessly on CPU with software Vulkan. Check `bloodshot --version` if the image may be older. If unavailable, explain the limitation and respect any explicit renderer choice. Keep web animation, general 3D modeling (Baku), video analysis and simple FFmpeg trims or conversions in their usual workflows. Use real footage for live action.

## Compose a timeline

Start with the installed example and replace the artwork, layout, text and timing. Keep editable files and restored assets together for revisions. Use `materialize_chat_files` for attachments.

```bash
cat /usr/local/share/ai-tg-bot/bloodshot/example.json
bloodshot project schema --index
bloodshot project schema --section generators --pretty
```

Write `scene.json`. Use an even canvas size and a frame rate appropriate to the brief. Try 1280×720 at 30 fps for short landscape clips. Coordinates and transforms are in pixels, so scale them with the canvas. Use even integer clip rectangles. Set `at`, `in` and `duration` in frames. Higher tracks draw on top. Keyframe clip transforms relative to the clip start and use smooth or bezier easing. Put a loop's final return key just after its last displayed frame.

- Choose a clear focal point, consistent typography and legible contrast. Preserve real values and labels in charts. Give viewers time to read. For physical movement, consider perspective, weight, contacts and occlusion. Animate the moving parts instead of stretching a still image.
- Use separate text clips for timed captions. The Linux automatic caption planner lacks Unicode line breaking. For existing SRT or ASS files, FFmpeg's subtitles filter can burn them into a copy. Inspect glyphs and line breaks.
- Follow this turn’s sound availability. Default to native Sound for music, ambience and effects. Use the Fish speech skill with `delivery: "workspace"` for narration and dialogue. Time the cut against the actual track. To edit footage, inspect its dimensions and rate with ffprobe, then adapt `bloodshot project init clip.mp4 --size 1280x720 --rate 30 -o edit.json`. Omitting the size defaults to 1920×1080. Use FFmpeg for a separate audio mix as needed.
- For Lottie, use Python's `rlottie_python.LottieAnimation.from_file("input.json")` or `.from_tgs("input.tgs")`. Render frames with `render_pillow_frame(i)` at the source frame rate. Verify the rendered assets before compositing or encoding.

## Custom Blood films

Use this route for procedural drawing, simulations or explicit Blood requests. Read the blood skill for language help. Adapt `/usr/local/share/ai-tg-bot/bloodshot/example.blood` into a single `scene.blood` with `namespace bloodshot.film` and `pub fn main() -> u8`. The first offline compile can take a few minutes. Let it finish. During the turn, subsequent commands reuse the last compiled film until the source changes. Search `/opt/bloodshot/src` for API definitions and examples. Keep file I/O outside the painter. Derive motion from `sample.t_ns`.

```bash
bloodshot run scene.blood --lint --json
bloodshot run scene.blood --still preview.png --at f30
bloodshot run scene.blood --render final.mp4
```

## Check and deliver

For a JSON project, validate the layout, check a representative still and render. Choose a frame inside the actual cut.

```bash
set -e
bloodshot project validate scene.json --preflight
bloodshot project still scene.json --engine vulkan --at f30 -o preview.png
bloodshot project render scene.json --engine vulkan --codec h264 -o final.mp4
```

For either workflow, review the encoded file.

```bash
bloodshot sheet --in final.mp4 --count 12 --cols 4 --tile-w 400 --labels --out review.png
ffprobe -v error -show_entries stream=codec_name,pix_fmt,width,height,avg_frame_rate:format=format_name,duration,size -of json final.mp4
```

Open the still and contact sheet using `view_image` with absolute paths. Check composition, glyphs, cropping, transitions, continuity and loop seams. Use `--frames 28,29,30,31` instead of `--count` around contacts or reversals. Fix issues and inspect the new export. Listen to any audio mix with `audio(await tools.audio__inspect_media({path}))`. The native video connector accepts original chat uploads only.

Deliver a playable MP4 with H.264, yuv420p and AAC for any audio unless the user requests another format. Convert with FFmpeg if necessary. Use palettegen and paletteuse for requested GIFs. Check duration, dimensions and the 50 MiB attachment limit. Call `tools.prepare_response` with the absolute workspace path, MIME type and document delivery, for example `{"files":[{"path":"/home/user/workspace/project/final.mp4","mime":"video/mp4","delivery":"document"}]}`. Keep review files private. Include editable sources and assets only on request.
