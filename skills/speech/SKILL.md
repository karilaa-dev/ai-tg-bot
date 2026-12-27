---
name: speech
description: Create a playable voice reply, an MP3 download, or narration for another deliverable when the user asks for spoken audio.
---

# Spoken audio

Follow the current turn’s audio instructions when choosing a provider. For Fish speech, call `text(await tools.audio__generate_speech({text: script, delivery: "voice"}))` in Codex Code Mode. The worker holds the service key. If synthesis is unavailable, say so. Never request credentials or send the text to a substitute service.

Use native input audio to understand a voice note. A spoken request alone does not mean the answer should be spoken.

Write exactly the words the listener should hear in the requested language. Keep a single call at or below 4,000 characters. Omit markdown and URLs unless they should be read aloud. Omit the voice ID unless a known supported ID is supplied.

- Use `delivery: "voice"` for a playable Telegram message and `"document"` for an MP3 download. A successful call queues one file. Give a short final answer without attaching the same file again.
- Use `delivery: "workspace"` for narration that will be mixed, edited, or synced to video. Parse the JSON string returned by the tool, check for errors and use its absolute `path`. Measure the file with `ffprobe` before timing scenes. Stage only requested final deliverables with `create_file` or `prepare_response`.
- For long narration, split at sentence or paragraph boundaries and assemble workspace clips with FFmpeg. Check duration and listen across joins with `audio(await tools.audio__inspect_media({path}))`. Send clips of at most 20 minutes and 50 MiB to this tool. Keep intermediate clips out of delivery.
