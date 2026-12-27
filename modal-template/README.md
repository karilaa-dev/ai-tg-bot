# Modal toolbox image

The image starts from the official `ubuntu:26.10` registry image on both Modal and Docker. [The runtime installer](assets/install-runtimes.sh) verifies Node.js 24, the headless Chrome build used by Playwright and the standalone FFmpeg 9.1 tools. The sandbox user retains UID and GID 1000.

From the project root, install dependencies with `bun install --frozen-lockfile`. Set `MODAL_TOKEN_ID` and `MODAL_TOKEN_SECRET` on the host. Keep `MODAL_ENVIRONMENT` and `MODAL_APP_NAME` consistent with the worker. The build includes only the assets listed in [image.ts](image.ts) and the [workspace runner](workspace.py).

```sh
bun run modal:build
# Set MODAL_IMAGE_ID to the printed ID before running the check.
bun run modal:check --live
```

Both commands use paid Modal resources. The check uses synthetic data, an in-memory database, a fresh volume and temporary VMs. It checks chat isolation, VM reuse, attachment permissions, snapshots, file persistence after a restart, outbound networking and the installed tools. It removes test resources on normal exit. Check the Modal dashboard if the process is interrupted.

To update the toolbox, drain active turns and restart the worker with the new image ID. Keep the deployment ID and volume bindings unchanged. The next workspace operation replaces an outdated VM and remounts the user's volume.

## Codex App Server

The build reads the exact `@openai/codex` version from the installed dependency and installs it in the image. Rebuild and update `MODAL_IMAGE_ID` when changing the CLI, the [permission profile](codex.toml), the [managed policy](requirements.toml), the runner or any installed skill. Keep the same deployment ID and existing volumes.

The image and the worker disable both Codex subagent backends, goals and the plan tool. The bot accepts tool calls only for the current thread and turn. Plugin bundles and remote plugin discovery stay off. The ChatGPT apps integration is separate. On OAuth turns the worker allows selected Sound methods and two Video Understanding methods. A new process reapplies the defaults for every turn, including when a conversation resumes, forks, or switches to an API key.

The private App Server can still discover account-wide metadata when using ChatGPT apps. Chat clients have no direct access to its RPC stream. The image blocks shell access to the discovery cache and uses a [managed Codex hook](https://learn.chatgpt.com/docs/hooks) to deny the three generic MCP resource operations. Only managed hooks can run. A worker that cannot verify the policy with `configRequirements/read` keeps apps disabled.

The [Sound skill](../skills/generate-audio/SKILL.md) uses the native `connector_openai_audiogen` app. The worker allows `generate_audio`, `get_audio_result`, `extend_audio`, `list_voices` and `get_voice`. Lookups require a task ID from the current turn or a voice ID from that turn’s public VoiceCaster catalog. The [receiver](save-sound.py) gets signed links on stdin, checks the download host, format and byte count, and saves completed files in the chat’s volume. Codex sees this directory read-only at `/home/user/sound`. Only continuation files there qualify for upload. The skill copies deliverables into the workspace for normal attachment delivery. Images predating the skill can still use Video Understanding.

Codex persists dynamic tool definitions at thread creation. All turns hide the former local video namespace. The native connector is optional. The worker accepts read-only paths to visible attachments or temporary snapshots of local conversions. The sandbox can analyze media directly with tools such as FFmpeg even if the connector is unavailable.

ChatGPT turns use native imagegen. A chat retry through the API has no image generation tool. Only threads started without a ChatGPT login can register the separately billed Images API tool. The worker also checks the current authentication mode before dispatching a saved tool or reading any reference images.

The worker opens a private binary exec stream and runs `codex app-server --strict-config --stdio` inside the chat namespace. A temporary Codex home holds local indexes and locks. The runtime mounts the fork family's persistent sessions and only this chat's generated images. The chat profile gives model commands write access to the workspace and temporary files. It blocks the sessions mount and the Codex databases. Codex normally mounts a private `/proc`. When the kernel blocks a nested mount, the runner masks the outer init and App Server processes. Before login the worker checks for a private PID namespace view or both masks and stops if neither is present. The worker sends a short-lived ChatGPT access token or an OpenAI API key to the server over stdio for ephemeral sign-in. OAuth refresh credentials remain on the worker. No provider key is baked into the image. Install reviewed skills under `/etc/codex/skills` via the allowlist in [image.ts](image.ts).

The check starts a real server, verifies skill discovery and exercises command permissions while another bot operation uses the workspace. It also runs the full toolbox contract through App Server under the chat permission profile. It uses a dummy login with no inference. The separate `bun run live:codex-tools-check` command uses the configured credentials and consumes paid resources for native inference, compaction, cold resume and fork recall.

## Local check

The Docker check runs without network access on a Linux host. It needs a trusted image because Bubblewrap requires `SYS_ADMIN` and a relaxed seccomp profile in the temporary container. Use an empty build context to keep local files and credentials out of the build.

```sh
context=$(mktemp -d)
bun modal-template/build.ts --dockerfile > "$context/Dockerfile"
docker build -t ai-tg-modal-tools:test "$context"
bun run modal:check --docker ai-tg-modal-tools:test
bun run modal:check --docker ai-tg-modal-tools:test --codex
```

The Docker `--codex` check runs the application, App Server, dynamic tools, command execution and Volume persistence together. A loopback server in the disposable container supplies synthetic Responses events, including a compaction checkpoint. The test verifies that the initial turn includes a real Ogg recording and PNG as native inputs. The fixture only returns the expected facts if the checkpoint reappears after VM replacement and in the fork. The image and production configuration are unchanged.

## Blood and Bloodshot

The [installer](assets/bloodshot/install.sh) verifies the Bloodshot 0.1.1 source archive and uses its pinned installer for Blood 0.0.23 and the matching standard library. The `blood` command supports standalone programs on Linux x86-64 and ARM64. Run `blood guide` for offline help.

On x86-64 the image compiles Bloodshot and its project helpers on Ubuntu with Clang 19. It uses Mesa software Vulkan, wgpu-native 29 and a private FFmpeg 8.1.4 build. The shared libraries stay inside Bloodshot so other commands use FFmpeg 9.1. Local ARM builds skip the renderer. No GPU or additional API credentials are required.

Run these examples in a fresh workspace directory.

```sh
examples=/usr/local/share/ai-tg-bot/bloodshot
cp "$examples/example.json" scene.json
bloodshot project validate scene.json --preflight
bloodshot project render scene.json --engine vulkan --codec h264 -o motion.mp4
bloodshot sheet --in motion.mp4 --count 4 --out review.png
cp "$examples/example.blood" scene.blood
bloodshot run scene.blood --render film.mp4
```

The [runner](assets/bloodshot/bloodshot) adds `run` for single-file films with `namespace bloodshot.film`. It stages the source in the chat's private `/tmp` and runs the compiled film from the caller's directory. Keep source, media and outputs in the persistent workspace. For most edits, use JSON projects to avoid compiling a film. The [toolbox check](assets/tool-contract.sh) exercises both examples and a standalone Blood program as the sandbox user.

## Baku

The [installer](assets/baku/install.sh) verifies the pinned Baku 0.7.5 Linux x86-64 archive and installs it with its patched Blender 5.3.0 library under `/opt/baku`. Local ARM builds skip Baku because the release has no Linux ARM binary. The [CLI wrapper](assets/baku/ba) disables GPU use and puts session state in the chat's private `/tmp`. Keep scripts, saved scenes and exports in the persistent workspace.

Run the [example](assets/baku/example.js) from a fresh workspace directory inside the image.

```sh
set -e
trap 'ba --session demo session.shutdown >/dev/null' EXIT
ba --session demo script /usr/local/share/ai-tg-bot/baku/example.js --root "$PWD"
```

The [toolbox check](assets/tool-contract.sh) runs this example as the sandbox user, checks the GLB and CPU-rendered PNG, then reopens the Blender scene in a fresh session.

## Office toolbox

The installed `office-python` environment includes python-docx, docxcompose, python-pptx, openpyxl, XlsxWriter and pypdf. The `office_uno` module loads Ubuntu's matching LibreOffice Python bindings for advanced edits in a detached document. Use `docx` for Word locators, redlines and comments. Use `pptxgenjs-run` for new decks. The runnable [report](assets/office/example-report.py) and [presentation](assets/office/example-deck.cjs) examples exercise native text, tables, charts, notes and proportional image placement.

```sh
office-files inspect brief.docx --query "Revenue"
office-files inspect deck.pptx --slide 2
office-files inspect book.xlsx --sheet Sales --offset 0 --limit 20
office-files replace deck.pptx revised.pptx edits.json
office-files reorder revised.pptx final.pptx 2 1 3
office-files import older.doc editable.docx
office-files clean draft.docx report.docx
office-files export-pdf report.docx report.pdf
```

The replace command accepts an array of `{part, paragraph, find, replace}` objects from inspection. Each literal must match once within the specified Word or slide paragraph. Reordering needs one occurrence of each current slide number. Import opens legacy, OpenDocument and template inputs with macro execution and automatic link updates disabled. A format conversion may change advanced features. Retain the source and compare the rendered copy.

`office-files validate <file> <scratch-directory>` checks and renders a prepared copy. The report contains the draft hash in `input_sha256` and the delivery hash in `source_sha256`. The file `delivery.<extension>` exists when a rewrite was necessary. Only the host can grant visual approval. All slides including hidden ones are rendered for review. A regular PDF export respects hidden slides. Generated PDFs omit producer, creator and XMP metadata. Arbitrary uploaded PDFs are never rewritten by this command.

The image build runs `office-contract` as the sandbox user against actual files and the installed renderer. It checks the generated packages, embedded metadata, selective edits, preserved content, imports, hidden slides, cropping, hyperlinks, formulas, corrupt archives and missing tools. To rerun these local checks in an already provisioned sandbox, execute `office-contract`. Rebuild the image after changing any [skill](../skills/README.md) and use the App Server check to verify discovery.

## Python dependency locks

Run these commands from the repository root to refresh both Python 3.14 environments.

```sh
uv pip compile --upgrade --python-version 3.14 --generate-hashes --output-file modal-template/assets/python/requirements.txt modal-template/assets/python/requirements.in
uv pip compile --upgrade --python-version 3.14 --generate-hashes --output-file modal-template/assets/office/requirements.txt modal-template/assets/office/requirements.in
```

The [toolbox recipe](toolbox.ts) and [toolbox contract](assets/tool-contract.sh) list installed tools and executable checks. [Office dependencies](assets/office) use a separate environment.
