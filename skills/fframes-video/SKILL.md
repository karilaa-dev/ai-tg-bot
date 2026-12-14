---
name: fframes-video
description: Create videos and animated GIFs with FFrames, including motion graphics, animated data and diagrams, explainers, product demos, title sequences, captions, audio visualizers, Lottie renders and seamless loops.
---

# Create a video with FFrames

Use the sandbox's `fframes-run` for timed, programmatic visuals. Keep still images, interactive web animations, editable slides, video analysis and basic media conversion in their usual workflows. For live action, use supplied or retrieved footage. FFrames composes assets and draws scenes from code. It cannot synthesize footage from a prompt.

## Compose

Work in a new workspace directory for this project, or reopen the same directory for revisions. Read the runnable example with Bash and adapt it to the request.

```bash
cat /usr/local/share/ai-tg-bot/fframes/example.rs
```

Write a self-contained `scene.rs` using the example's `Video` implementation and `fframes::cli::new` entry point. The runner compiles it against FFrames 1.4.4 on the CPU. No Cargo setup, package installs, GPU shaders or preview window are needed. Look up unfamiliar APIs in `/opt/fframes/src` with `rg`. The installed features include captions, Lottie and CPU 3D. If an older sandbox lacks the runner, explain the limitation and respect any explicit renderer requirement.

- Choose the aspect ratio, duration and pacing from the brief. A short landscape clip can start at 1280×720 and 30 fps. Use even dimensions and a matching SVG viewBox. Keep the SVG width and height bound to `ctx.current_video_size` so scaled previews work.
- Design the scenes around the content. Use a consistent grid, legible contrast and a clear focal point. Give text time to read. Preserve real values and labels in charts. Replace the example's artwork and text completely.
- Return `fframes::svgr!` from `render_frame`. Use `frame.seconds()`, `frame.index` and eased timelines for deterministic motion. Frames render in parallel. Keep I/O and mutable state out of the frame function. Make loops meet at the repeat boundary without duplicating the first frame.
- Restore user assets with `materialize_chat_files`. Copy only needed assets into a local `media/` directory. Run from its parent directory. For requested narration use `generate_speech` with `delivery: "workspace"`. An animation request alone does not authorize generative image creation.
- To embed media, declare `fframes::include_media_dir!(pub struct Media, "media");`, import `fframes::StaticMediaProvider`, call `let media = Media::prepare().expect("media");` in main and set `media: Some(&media)` in `RenderOptions`. Use the filename inside the directory, for example `<image href="photo.png" x="0" y="0" width="640" height="480" />`. For a soundtrack, import `fframes::{AudioTrack, AudioTimestamp::*}` and return `AudioMap::from([AudioTrack::new("voice.mp3", Second(0.)..Eof)])` from `audio`. Match scene timing to the actual audio.

## Preview and deliver

Run the checks in Bash. Include the contact sheet's logical workspace path in `inspect_images` on the same call.

```bash
set -e
fframes-run scene.rs inspect
fframes-run scene.rs strip -n 12 --columns 4 --width 400 -o review.png
```

Check composition, glyphs, cropping, timing, transitions and loop seams. For a closer look use `fframes-run scene.rs strip 1s..2s -n 8 -o detail.png`. Fix defects and inspect the changed frames.

```bash
set -e
fframes-run scene.rs render -o final.mp4
ffprobe -v error -show_entries stream=codec_name,width,height,avg_frame_rate:format=duration,size -of json final.mp4
```

Default to H.264 MP4. For longer work, render contiguous ranges such as `render 0s..10s -o part1.mp4` and join with FFmpeg. For requested GIFs, convert the render using FFmpeg's palettegen and paletteuse filters and check the loop. Verify the final file's format, dimensions, duration, audio when requested and size (maximum 50 MiB). Use `video_view` for playback analysis, including audio when relevant. Respect the Codex-only rule for recording analysis.

Call `finish_response` alone. Provide the logical path, MIME type and document delivery to preserve the finished file, for example `{"files":[{"path":"/project/final.mp4","mime":"video/mp4","delivery":"document"}]}`. Use `image/gif` for GIFs. Keep review images and intermediate files private. Include editable source and necessary assets only on request.
