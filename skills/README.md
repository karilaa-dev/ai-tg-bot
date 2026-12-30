# Codex skills for the chat workspace

The Word skill adapts `kklimuk/docx-cli` release 0.25.0, commit `e528738ed22d1294be7938d7614525b4a585fa56`. The original license is [included with the skill](docx-cli/LICENSE). Binary notices ship with the [Office toolbox](../modal-template/assets/office/licenses/docx-cli/NOTICES).

The [Modal image](../modal-template/image.ts) installs the reviewed directories in `/etc/codex/skills`. Codex discovers the metadata at startup and reads the instructions when needed. Keep the image allowlist in sync when adding a skill.

The chat skills cover [bot, website and desktop client help](bot-guide/SKILL.md), document inspection, Word, Excel, new and existing PowerPoint decks, [Baku for general 3D](baku/SKILL.md), OpenSCAD for parametric parts, [Blood programming](blood/SKILL.md), [Bloodshot for video](bloodshot-video/SKILL.md), [local web previews](web-preview/SKILL.md) and speech. Baku and Bloodshot render locally. [Sound](generate-audio/SKILL.md) defaults to the native ChatGPT connector for music, effects and ambience on supported OAuth turns. [Fish speech](speech/SKILL.md) handles voices, narration and dialogue. Its deferred host tool searches public voices anonymously and keeps synthesis credentials outside the workspace. The optional Video Understanding connector complements local analysis with FFmpeg, frame inspection and audio tools.

Use the Code Mode names in the current tool catalog. Dynamic tools return strings. Parse JSON for structured work, pass each image data URL to `image()` and send recordings to `audio()`. Keep credentials, user data and per-chat state out of skills.
