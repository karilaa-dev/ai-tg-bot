# ai-tg-bot

`ai-tg-bot` connects Telegram and the web chat to [Codex App Server](https://learn.chatgpt.com/docs/app-server). Each conversation has a persistent Codex thread. A user's chats share an on-demand Modal VM and have separate workspaces.

## Runtime model

| Part | Behavior |
| --- | --- |
| Telegram | Receives messages and files, streams a live preview, and sends generated files. |
| Codex App Server | Runs inside Modal and owns the turn loop, commands, edits, native tools, questions, compaction and forks. |
| Database | Uses SQLite by default. Set `DB_URL` for PostgreSQL. |
| Modal | Starts the server for a turn and stores workspaces, attachments and Codex rollouts on a per-user Volume. |
| [Minecraft in Toybox](minecraft/README.md) | Optional pinned management chat, separate per-user SQLite storage, and an on-demand headless Horizon player with Baritone. |
| Browser Use Cloud | Adds optional interactive browsing, screenshots, and downloads. |
| Web search | Native Codex search. Tavily provides optional URL extraction. |

The worker runs the same pinned `@openai/codex` version as the Modal image. The default chat model is [GPT-6.3 Astra](https://learn.chatgpt.com/docs/whats-new/gpt-63-astra) with low reasoning. Titles use `thread/sample` with `CODEX_HELPER_MODEL`. Native Codex manages context, automatic compaction, the tool loop, shell processes, patches, skill discovery and web search. Each conversation has one active Codex turn. Subagents, goals and the planning tool are disabled. User-initiated forks are available. Paired computer chats support interactive questions by default. Cloud chats can opt in.

The bot sends user input and renders App Server notifications. A normal final message completes the reply. `prepare_response` stages attachments and optional OpenUI for the website. It is unnecessary for ordinary text. The bot releases pending attachments on failure or cancellation.

During generation, corrections usually join the same turn through `turn/steer`. A new video waits for a fresh turn so Codex can check connector access for that upload. Later messages stay in order behind it. Corrections that arrive after the turn closes or during compaction also wait for another turn. `/stop` interrupts an active Codex turn and cancels its pending corrections.

Paired computer chats always support interactive questions on the website. Set `CODEX_QUESTIONS_ENABLED=true` on the worker and restart it to enable interactive questions in new and existing cloud chats. With the setting off or unset, cloud chats have neither question tool. Clarifications and numbered lists stay in plain chat text. Old question cards remain readable and their actions are closed. Progress notifications still work.

When enabled, Codex can ask a question and wait for an answer, or it can ask asynchronously and continue. Both clients support plain answers, single choices, multiple choices and numeric scales. A group of async questions appears as one card in both clients. Telegram shows up to three rows of choices at a time and keeps descriptions under Details. Tap a choice to advance, type a rating or answer an open question directly. A final typed answer submits the group. The website can pick up progress from Telegram until you start editing locally. Submitting the card closes it in both clients. A short delivery acknowledgement is folded into the card. A blocking answer goes back on the original server request. An asynchronous answer follows normal steering and queue rules. An async question stays actionable after the final reply until the next user input or another question. Secret requests are declined because chat replies are persistent. The bot also declines unrecognized permission and approval requests.

With `/stream` enabled, Telegram shows a temporary message with a **Stop** button while the assistant thinks or uses tools. You can keep typing and sending corrections. The bot edits progress at most once every two seconds across topics in the same chat, skips unchanged content and respects Telegram’s `retry_after` delay.

Answer text then streams as an animated Telegram draft. Telegram can temporarily replace Send with Stop during this phase. If another tool or correction supersedes an answer, the bot returns to editable progress. The final answer appears below your follow-ups. **Stop** cancels that reply and its pending corrections. `/stop` also works with streaming disabled.

`DRAFT_UPDATE_MS` controls the minimum interval between answer draft updates (default 250 ms). Idle drafts expire naturally.

Accepted messages receive a 👀 reaction until their response finishes, fails, or is cancelled. Topic titles show ⏳ while that topic has queued or running work. Indicator calls run in the background. Pending synchronization is stored in the database and retried after failures or restarts; unavailable or deleted Telegram messages are skipped. Indicator updates use the [Telegram Bot API](https://core.telegram.org/bots/api#setmessagereaction) and are best effort when Telegram rejects them.

## Audio, video and voice replies

Telegram and web uploads resolve to scoped files in the chat. The worker supplies supported images and recordings to Codex as `localImage` and `localAudio` alongside the user's text. A Telegram voice message can be the entire prompt. OGA and Opus use the native audio data URL input to preserve the recording when the CLI cannot recognize the extension. The worker converts FLAC, AAC and recordings too large to inline to Ogg Opus locally, with a 20-minute limit for conversion. Listening does not require an OpenRouter key.

- When the first user message in a new Telegram conversation is a voice note, the bot also requests a transcript for the title and history. It retains the original recording if recognition fails or credentials are missing. Later voice notes go straight to Codex. Website dictation uses the same OpenRouter model (`microsoft/mai-transcribe-2.5` by default) before sending. `inspect_media` plays earlier recordings and `transcribe_audio` requests a transcript on demand.
- File type and tool recommendations help the assistant choose a starting point. It can use any visible attachment or workspace file for the requested task, combine tools and convert formats. Local analysis, including extracting frames or audio with FFmpeg, works with either sign-in method.
- With ChatGPT sign-in, Video Understanding is an optional way to inspect media. The worker verifies read-only paths for visible chat attachments and temporary copies made by `materialize_chat_files` from a `workspace_path`. This lets the assistant inspect a conversion without delivering it. The connector can read only references issued during the current turn.
- `inspect_media` can play a video’s soundtrack. `transcribe_audio` accepts the same audio or video attachment ID or workspace path. For videos and oversized audio, FFmpeg extracts the first audio stream in the sandbox. Transcription sends only audio to the configured provider. If the MP3 still exceeds 20 MiB, the tool discards the partial result and suggests splitting the original into smaller clips.
- The assistant assembles collages and collections locally from supplied images or public originals by default. It checks for distinct works and lists credits and sources in layout order. Image synthesis and generative edits require an explicit request.
- Finished images normally go to Telegram as photos, even alongside a credits file. The bot uploads the original bytes without resizing. Telegram controls compression and its [Bot API](https://core.telegram.org/bots/api#sendphoto) has no HD setting. Ask for a document to preserve the exact file. Oversized images and photos rejected by Telegram can also arrive as documents.
- ChatGPT sign-in uses native Codex imagegen for generation and edits. If imagegen fails, generation stops. If chat retries with the API key, that retry has **no image generation tool**. Local edits and assembly still work.
- Only an API-only installation with no ChatGPT login registers the [OpenAI Images API](https://developers.openai.com/api/docs/guides/image-generation) tool. It defaults to `gpt-image-2.6-sunburst` for generation and edits. A malformed login or a token refresh failure keeps this tool disabled. It accepts workspace images and visible chat file IDs. Both generation methods queue completed images for delivery.
- With ChatGPT sign-in, the [Sound skill](skills/generate-audio/SKILL.md) is the default for new non-speech audio, including original instrumental music, effects and ambience for larger projects. It can continue saved clips from this chat and supports public VoiceCaster voices on explicit request. The bot cannot browse the shared account’s history, use private voices or save new voices. Sound requires the updated [Modal image](modal-template/README.md#codex-app-server) and access to Sound on the connected account.
- The [speech skill](skills/speech/SKILL.md) defaults to [Fish Audio S3 Pro on OpenRouter](https://openrouter.ai/fish-audio/s3-pro:free) for voices, narration and dialogue. Ask for a voice by name, language or style. The `generate_speech` tool's search-only mode (for example, `{ "search_voices": { "query": "narrator", "language": "en", "tags": ["warm"] } }`) queries the [public Fish Audio catalog](https://docs.fish.audio/api-reference/endpoint/model/list-models) without a key. It returns up to ten voices per page with links and IDs. Use a returned `voice_id` as `voice` in a separate synthesis call.
- Synthesis accepts up to 4,000 characters per call and inline directions such as `[whispering]`. By default the MP3 is queued for a Telegram voice reply and plays in the web chat. Use `delivery: "document"` to queue a file or `delivery: "workspace"` for an intermediate asset. Set `OPENROUTER_SPEECH_MODEL` to override the Fish model and `SPEECH_TIMEOUT_MS` to change the two-minute timeout.

### 3D modeling and rendering

The bot uses [Baku](https://anoma.ly/baku/) for general-purpose 3D work. Ask for a portable GLB model, an editable Blender scene, a still render or a 3D animation. For example, ask it to model a ceramic lamp, render it in a studio and attach the GLB. Dimensioned parametric parts and print-ready STL files use [OpenSCAD](skills/openscad/SKILL.md).

The [Baku skill](skills/baku/SKILL.md) runs headless Blender locally in the x86-64 Modal image. Rendering uses Cycles on CPU and needs no additional API key. Existing installations need a [toolbox image update](modal-template/README.md#baku).

### Creating animations and videos

Videos default to MP4 with H.264 video, yuv420p pixel format and AAC for any audio. You can request another format, such as a looping GIF. The bot reads the [bloodshot-video skill](skills/bloodshot-video/SKILL.md) and uses [Bloodshot](https://github.com/anomalyco/bloodshot) by default for motion graphics, animated charts, explainers, title sequences, caption effects and audio visualizers. It checks the rendered file before delivery. Simple trims and conversions use FFmpeg.

The x86-64 Modal image renders [JSON projects](modal-template/assets/bloodshot/example.json) and [custom Blood scenes](modal-template/assets/bloodshot/example.blood) locally with software Vulkan. Timed text layers and FFmpeg handle captions. Lottie assets use rlottie. Existing installations need a [toolbox image update](modal-template/README.md#blood-and-bloodshot).

### Blood programming

The [Blood skill](skills/blood/SKILL.md) supports writing, checking, testing and running standalone [Blood](https://github.com/anomalyco/blood) programs. The sandbox includes the compiler and standard library. Web chat highlights `blood` code blocks.

## Requirements

- Bun 1.5.0
- A Telegram BotFather token
- Modal service credentials and a toolbox image built from this checkout
- A ChatGPT sign-in for Codex, an OpenAI API key, or both
- Optional OpenRouter credentials for audio services and a Tavily key for URL extraction
- `ffmpeg` with `libopus` on the bot host for native audio conversion. With the default MAI model, Telegram voice transcription, web dictation and `transcribe_audio` use FFmpeg with `libmp3lame` to convert WebM, Ogg and MP4 recordings to mono MP3 in memory. The Railpack deployment installs the `ffmpeg` package via `railpack.json`.
- Optional Browser Use Cloud API key

## Local setup

Install [Bun 1.5.0](https://bun.com/docs/installation). The application and its scripts run on Bun. SQLite uses Bun's built-in `node:sqlite` API, including Unicode name search; existing database files need no conversion.

Bun loads `.env` automatically. Environment variables supplied by your deployment take precedence. Configuration still passes through the same validation at startup.

For local development, create a [Modal environment](https://modal.com/docs/guide/environments) such as `dev` and grant a dedicated [service user](https://modal.com/docs/guide/service-users) Contributor access only there. Put its credentials and `MODAL_ENVIRONMENT=dev` in the ignored `.env` before building. Give the local database its own `SANDBOX_DEPLOYMENT_ID`, such as `ai-tg-bot-dev`.

```bash
cp .env.example .env
# Set BOT_TOKEN, MODAL_TOKEN_ID and MODAL_TOKEN_SECRET. Configure OpenAI access below.
bun install --frozen-lockfile
bun run modal:build
# Copy the printed MODAL_IMAGE_ID into .env.
bun run modal:check --live
bun run dev
```

Sign in with `codex login` on the host, use **Codex connection** in the [admin website](#conversation-website), or supply `OPENAI_API_KEY` to the worker. The website uses the official device-code flow. CLI and website credentials use Codex's own file format.

The bot can read existing CLI credentials from `~/.codex/auth.json`. Set `CODEX_AUTH_FILE` to use another location. The containing directory must be writable because OAuth refresh replaces `auth.json` atomically. A single-file bind mount will break refreshes.

Signing in leaves the owner's personal Codex settings unchanged. The bot disables plugin bundles, the remote plugin catalog, install suggestions and automatic MCP setup from skills. The worker checks the image's [managed policy](modal-template/requirements.toml) before enabling selected Sound and Video Understanding methods. If the check fails, all ChatGPT apps stay off. See [App Server isolation](modal-template/README.md#codex-app-server).

Website sign-in writes `CODEX_AUTH_DIR/auth.json` (default `./data/codex/auth.json`). This takes precedence over the CLI cache. The worker serializes refreshes through a temporary local App Server. The Modal process receives the current access token and account ID or the API key through private stdio using `account/login/start`. The refresh token stays on the worker. The image uses an ephemeral credential store. Model tools receive no provider credentials in their environment.

Configure `CODEX_MODEL`, `CODEX_HELPER_MODEL` and `CODEX_REASONING_EFFORT` on the worker. `CODEX_FAST_MODE=true` requests priority service. `CODEX_TURN_TIMEOUT_MS=0` leaves the application deadline disabled. A positive value includes time spent waiting for a question. Modal resource limits still apply.

## Database

The default database is `sqlite:./data/bot.db`. PostgreSQL URLs use the usual `postgresql://` form.

Threads and files have UUID identifiers, including API paths and attachment markers. Telegram user/chat/topic IDs remain Telegram IDs; message, turn and chunk IDs stay numeric for ordering. Startup migrates existing thread/file IDs and their relationships, search indexes and saved references in a transaction. The migration is recorded and does not repeat. Existing Pi session files are preserved while migrated copies use the new references.

External bookmarks using old numeric thread or file IDs need to be refreshed.

## Dokploy

Dokploy can deploy this repository with Railpack auto-detection. The `packageManager` field pins Bun 1.5.0, and `bun.lock` fixes dependency versions. Railpack runs `bun run build` and starts the bot with `bun run start`.

Mount persistent storage at `/app/data`. SQLite remains the default; leave `DB_URL` unset or set it to `sqlite:/app/data/bot.db`, and set `CODEX_AUTH_DIR=/app/data/codex` and `FILE_STORAGE_PATH=/app/data/files`. To use PostgreSQL, set `DB_URL` to an explicit `postgres://` or `postgresql://` URL.

Set the Telegram and Modal credentials and the prebuilt `MODAL_IMAGE_ID` in Dokploy. Configure ChatGPT sign-in or `OPENAI_API_KEY`. Keep the credential directory writable and persistent. Use one bot worker and the same deployment ID for maintenance. Browser Use, Tavily and OpenRouter are optional.

## Chat progress

Computer chats show progress updates while the assistant works. Expand a group of tool calls to see individual actions, inputs and results. When the reply starts, the activity collapses above it. Select the elapsed time to reopen it.

Cloud chats keep the compact view by default. Turn on **Settings → Show progress in cloud chats** to use the same view across your account. This setting does not affect computer chats or change whether reply text streams.

## Scheduled chats

In a regular chat, ask the bot to check something later or periodically, or choose **Schedule…** in the chat’s website menu. The **Scheduled** page lets you edit, pause, resume, or delete schedules. Each conversation can have one schedule, either once at a future time or repeating every minute or longer on paired computers and every 60 minutes or longer in cloud chats. Repeats measure elapsed time, so daylight saving changes can shift the local start time.

Schedules run while the bot is online, even with the website closed. Cloud results appear in the chat and its Telegram topic. Computer schedules use the same PC, folder and access mode as the chat. Results stay in the website chat. If the computer is offline or the saved mode is disabled, the check waits. Removing a computer pauses its schedules.

After downtime, the bot runs one overdue check and advances to a future occurrence. Checks never overlap another turn in their chat. Cloud checks start at most once per hour per chat, including after edits or deletion and recreation. On paired computers the assistant can schedule a one-time follow-up for a background job, end the turn and check again when due. If the job may need more checks, the assistant sets a deadline up to 24 hours after the first scheduled check. Each scheduled turn can arrange one more check of that same job within the deadline. Editing or pausing the schedule clears this permission. Ordinary one-time reminders cannot renew themselves. The scheduler scans every 30 seconds. Expand the clock entry in the chat to read the saved prompt. Archived chats do not run. Revoked accounts have their schedules paused. Pausing or deleting stops future runs. Use **Stop** in the conversation to cancel an already queued or running check.

In [Toybox → Minecraft](minecraft/README.md#scheduled-checks), ask the bot to schedule a check or use the calendar in the chat header. The Minecraft chat supports one schedule at a time. Run a check once or repeat it as often as every minute. Manage the schedule and read results in that chat.

Chat search shows message snippets and a conversation preview without marking the chat read. Unread indicators apply only to conversations originally created on the website.

## Modal sandboxes

The bot uses Modal for all sandbox work. Set `MODAL_TOKEN_ID`, `MODAL_TOKEN_SECRET` and `MODAL_IMAGE_ID` on the worker. Use the same `MODAL_ENVIRONMENT` and `MODAL_APP_NAME` for the build and the worker. Keep `SANDBOX_DEPLOYMENT_ID` stable for the life of the database. Both the app name and deployment ID default to `ai-tg-bot`.

For an existing installation, keep the deployment ID that owns the current volumes. Startup checks the database before accessing Modal. If a previous workspace transfer is incomplete, finish it with the version that started it before upgrading.

- Every model turn needs Modal, including text-only requests and title sampling. The worker keeps the database, search index, memory, local file storage and provider credentials. The VM runs Codex and the workspace toolbox.
- Different chats can run concurrently. The server holds a VM activity lease while nested operations can use the same workspace. A heartbeat keeps a blocked question alive. An idle VM expires after three minutes. If it expires before Codex can start, the worker keeps the same request and reconnects automatically. Repeated startup retries wait up to 30 seconds between attempts and respect cancellation and the configured turn timeout. The worker never replays a running turn to recover a sandbox.
- Each user's VM can use up to 8 physical CPU cores and 16 GiB of RAM by default. Set `MODAL_CPU_LIMIT` in cores and `MODAL_MEMORY_LIMIT_MIB` in whole MiB (16384 for 16 GiB) to override either limit. The [minimum requests](https://modal.com/docs/guide/sandbox-resources) stay at 0.125 core and 128 MiB. Linux can report less memory at startup and more as a program uses it. Public outbound networking is enabled. The bot requests no public ports and has no site-publishing tool.
- A user owns one Modal Volume v2 mounted at `/workspace`. The runner builds a separate mount tree and PID namespace for each operation. Only the current chat's workspace, read-only restored files and its generated images are exposed. Codex sees its fork family's rollouts in a separate mount denied to model commands. The VM's CPU, memory and networking, including loopback, are shared by the same user's chats.
- The writable `/home/user/workspace` persists independently of the image. For a toolbox upgrade, build the image once, update `MODAL_IMAGE_ID` and restart the worker after draining turns. On the next authorized use, the bot syncs and replaces a VM with an outdated image or resource settings and remounts the same volume. Changing CPU or memory settings alone requires no image rebuild or workspace migration.
- `/home/user/telegram-files` holds read-only materialized attachments, including native media inputs. Copy a file into the workspace before editing it.
- Native Codex discovers the reviewed [skills](skills/README.md) installed in `/etc/codex/skills`. Bloodshot executes locally. The web-preview skill uses Bun and headless Chromium to capture an accessible project demo inside the workspace. Speech synthesis and other operations requiring service credentials use scoped dynamic tools on the worker.
- `inspect_office_file` reads DOCX, PPTX and XLSX by chat file ID or workspace path. It supports literal search, pagination and a slide or worksheet filter. Results locate Word paragraphs, revisions and comments, presentation shapes, speaker notes, native chart series, and worksheet formulas. Inspection does not grant approval.
- `validate_office_file` checks the package, metadata, format, rendering and spreadsheet formulas. It also reports visual review coverage and advisory slide-layout warnings. `render_office_preview` converts actual saved DOCX/PPTX/XLSX files through LibreOffice and Poppler, returning up to four page images for tool inspection without Browser Use. Record per-page `visual_reviews` with the returned `source_sha256` after every 24 pages and at the end. A response can submit findings for earlier previews and request the next pages together. The model must receive each new image before reviewing it.
- Within a turn, previews return `previously_passed_pages` for pages already reviewed successfully on the exact same file. Slide previews use 1280 pixels on the long edge. Set `reinspect: true` to inspect fine details at 2000 pixels or revisit passed pages. Document and spreadsheet previews always use 2000 pixels. These sizes apply only to review images. A new turn or changed file requires fresh review.
- Validation removes generator properties and known library defaults on a separate delivery copy before rendering. This includes embedded Office workbooks. It preserves the workspace draft, document text, comments, media and genuine author credits. The model submits the same workspace path. The host verifies both the draft and reviewed bytes and stores only the approved export as the attachment.
- Office delivery requires every applicable check and every page review to pass for the exact exported bytes. Edits invalidate approval. Unvalidated browser downloads are staged in the workspace for review. Failed or incomplete checks withhold the file; successful delivery preserves the requested caption and keeps validation metadata internal. These checks do not certify Microsoft Office rendering, animations, or external workbook connections.
- Codex supplies web search. Set `TAVILY_API_KEY` to add `web_extract` for specified URLs.

### Toolbox

The [Modal image](modal-template/README.md) contains the chat runner, pinned tools and capability checks. Build it with `bun run modal:build` and save the printed image ID.

The [Office toolbox](modal-template/README.md#office-toolbox) includes Word authoring and document composition, editable slides and charts, worksheet editing and recalculation, and conversions from legacy Office and OpenDocument formats. Its `office-files export-pdf` command removes the exporter’s information dictionary and XMP metadata from the new PDF.

Default `python` and `python3` scripts can use Pillow, Requests, NumPy, pandas, Matplotlib, Beautiful Soup, and PyYAML without setup. Their versions and dependencies are pinned in the image and exercised by the live toolbox contract.

`MODAL_REQUEST_TIMEOUT_MS` covers short control requests. `TELEGRAM_FILE_RESTORE_TIMEOUT_MS` covers Telegram restoration and large file transfers. `BASH_TIMEOUT_MS` defaults to two minutes for the bot’s PDF and Office helpers. Codex manages native command execution.

## Files and retrieval

- Original Telegram uploads, website uploads and generated files are saved in `FILE_STORAGE_PATH` (default `./data/files`). Each filename is the file UUID; display names stay in the database. Writes are atomic and downloads verify byte size and SHA-256. Back up this folder alongside the database, including when using PostgreSQL.
- `materialize_chat_files` restores explicitly selected, visible files from either frontend into `/home/user/telegram-files` for sandbox work.
- Agent-created files retain local bytes before they enter the outgoing queue. Final delivery verifies and repairs that copy before publishing the attachment. Reused gallery images and recommendation thumbnails are also retained before the visual response is published. Downloading these files does not require a running sandbox.
- TXT/CSV files up to 256 KiB are placed inline or split into searchable chunks. CSV indexing is limited to 10,000 records, 2,048 columns, 50,000 cells, and 64 KiB per record, and parses each file once. Larger or more complex files retain their original source for sandbox inspection. A CSV that cannot be parsed, for example because of an unclosed quote, is still accepted and kept byte for byte as a source, so the assistant can inspect or repair it; other attachments in the same message are unaffected. DOCX, PPTX, XLSX and PDF uploads also retain their original source and are inspected in the sandbox with the document tools. A photo card contains a file reference and the current filename. The original caption stays with the message. The assistant can reload an earlier photo with `load_message`.
- Website attachments default to 50 MiB per file. Created files and Telegram document sends have a 50 MiB limit. Telegram-only downloads and audio transcription retain their separate 20 MiB limits. One answer can attach at most 25 created files.

Existing Telegram-only attachments and legacy database upload blobs are cached locally when read. New uploads are downloaded eagerly; no file extension is blocked. Keep the local storage folder accessible to every app instance using the same database.

The assistant can search older attachments by filename or extension with `search_thread`, including files from its own replies and visible fork history. It can reuse a queued attachment by ID before sending it. When the worker recognizes a request to resend an available file in English, Russian or Ukrainian, it withholds the request and gives Codex one chance to continue with the existing files. If the request repeats, the worker reports the blocker. This check uses wording and visible attachment metadata, so it cannot identify every phrasing.

Run `bun scripts/cache-visible-files.ts` against an initialized database to cache existing visible attachments in advance. It verifies each file, downloads recoverable originals from Telegram or legacy web blobs with two workers, and reports UUIDs it could not recover. By default it never starts a sandbox. Add `--recover-sandbox-sources` for a one-time recovery of older originals from saved Modal snapshots. A VM started solely for a read stops afterward. The command exits with status 1 if any original remains unavailable. Rerunning it safely reuses verified local copies.

## Browser Use Cloud

```dotenv
BROWSER_USE_API_KEY=<secret>
BROWSER_USE_DEPLOYMENT_ID=ai-tg-bot
BROWSER_USE_DEFAULT_TIMEOUT_MINUTES=5
BROWSER_USE_IDLE_TIMEOUT_MS=300000
BROWSER_USE_API_TIMEOUT_MS=30000
BROWSER_USE_NAVIGATION_TIMEOUT_MS=45000
```

The bot stores one opaque Browser Use profile per Telegram user. Cookies and browser storage follow the user across threads. The assistant can access tabs and element references only in their owning thread. When you take control, you can see and switch between all tabs in your browser session, open and close tabs, enter website addresses and use Back, Forward and Reload.

Browser creation passes no custom proxy, sets `proxyCountryCode` to `null`, and disables recordings. Unexpected provider-reported proxy use or cost is logged without disabling subsequent sessions. The runtime never uses Telegram IDs, usernames, or names as provider profile IDs.

`browser_open` accepts 5 to 240 minutes for an AI task. `browser_extend_session` replaces the active session with a longer one, using the same profile and restoring owned URLs, scroll positions, and tab IDs. Form values and other transient JavaScript state do not survive that replacement. `browser_close_session` stops billing and saves profile state.

After a handoff, the browser closes after five minutes of inactivity by default (`BROWSER_USE_IDLE_TIMEOUT_MS=300000`). Opening the preview, clicking, typing, scrolling, navigating and using tabs reset the timer. Watching the stream, resizing the preview and connection checks leave the timer unchanged.

Browser Use fixes the lifetime when a session starts. With web chat enabled, the server requests the [four-hour provider limit](https://docs.browser-use.com/cloud/api-v3/browsers/create-browser-session) so taking control can preserve the current page. Browser Use charges upfront and refunds unused time on stop, rounded to the minute. AI KaRiLaA enforces the shorter AI task limit until handoff. The worker records the provider session ID and expiry so it can stop leftover sessions on restart. While the worker is offline, charges can continue until the provider limit. If you are still active near that limit, the preview reconnects automatically with the same profile. Tabs reload without query strings or fragments. Unsaved forms and other page state can be lost.

With `WEB_ENABLED=true` and `WEB_PUBLIC_URL` configured, the assistant can call `browser_request_user_action` to pause for sign-in or another personal action. For private account data such as favorites, the assistant checks the saved login first. If signed out, it offers **Open browser and sign in** before asking for a public link. Tap the preview in web chat or the button under the Telegram message. Check the site address and enter passwords and verification codes only on the site. Choose **Done** or reply in the chat to let the assistant continue. Closing the browser leaves the request pending. The assistant is instructed to leave CAPTCHA handling to Browser Use.

Only the signed-in owner can open the pending request. AI KaRiLaA relays the active tab’s live Browser Use screencast and your input over one authenticated WebSocket at `/api/chat/browser/live`. Reverse proxies must allow WebSocket upgrades at this path. Browser Use connection credentials stay on the server. The chat stores a small preview from before the handoff when available and a restart address. Live frames and keystrokes are excluded from chat history. Reading history does not start a browser. Opening an expired preview starts a new session with the same profile and tab ID at the saved site path. Query strings, fragments and unfinished forms are discarded, so some sign-in flows may need to start again.

Browser screenshots normally go to Telegram as photos. Browser downloads bypass the sandbox and honor the request's tab ownership and file-size limits. A download may be unavailable when more than one tab downloads a file with the same name.

Keep the Browser Use key in `.env`. Client errors redact it.

## Provider controls

The worker prefers ChatGPT OAuth. Without usable credentials, or after a recognized auth, quota or upstream failure before visible work, it can retry using the official OpenAI API. Set `OPENAI_API_KEY` to enable this. The retry starts a fresh App Server with the API key and resumes the same thread. Native Sound, image generation and the video connector stay disabled on this retry. Local file processing and analysis remain available. An empty failed turn is reverted before retry. A failed request after a tool, visible output, question or correction is never replayed. A transport disconnect with unknown state fails closed.

OpenRouter is limited to transcription and voice generation. Removing its key leaves chat, image handling and native listening available.

## Permanent memory

The bot includes a native TypeScript port of [OptMem](https://github.com/VictorTaelin/OptMem/tree/1fb164cf39028047781f72ac3bb1e5a691c1dcb0). Each Telegram user has one permanent memory shared across their threads, forks, model changes, and conversation compactions. Other users have separate stores. The main agent records facts with `memo note`, supplies summaries through `memo nap`, and reads its memory with `wake`, `recall`, and `zoom`. Helpers do not receive the memory tool. Existing thread-history search remains available.

Notes and summaries are stored in the application database selected by `DB_URL`, with support for SQLite and PostgreSQL. One global set of `OPTMEM_*` environment settings applies to everyone. The bot uses a 48-line wake budget to reduce input tokens. Set `OPTMEM_WAKE_LINES=96` for the [upstream budget](https://github.com/VictorTaelin/OptMem#files). This changes the mix of summaries and recent notes. All notes remain searchable. Users can enable or disable their own memory with `/memory on` or `/memory off`, and browse saved notes with `/memory view`. The admin website also offers **Memories for this person** after selecting a user. Both views show dated notes, oldest first, with pagination and remain available when memory is disabled. Disabling keeps saved notes. Memory runs on the bot host, independently of sandbox execution, with no Python process or background summarizer.

The host runs `memo wake` before the first model request in a chat or fork and on the first turn after native compaction. It supplies the output as untrusted Codex context, including page cursors and pending `nap` work. Normal resumes and steering reuse the chat history. Recording a note does not append another full snapshot. Notes added in other chats are available through `recall` or the next wake. A deletion, summary reset or re-enabling memory triggers a fresh wake on the next turn.

Codex saves context and explicit tool results in the user's private chat history. Earlier snapshots can remain in checkpoints, forks and the context used to generate chat titles. Disabling memory blocks new memo calls and tells Codex to ignore older snapshots. Disabling memory or deleting a saved note does not erase existing chat history.

`forget` drops the summaries for rebuilding and retains the original notes. To inspect or import notes for an existing Telegram user, run the operator CLI with the bot's `DB_URL`.

```sh
bun run memo --user 123456 wake
bun run memo --user 123456 import ./dated-memories.txt
bun run memo --user 123456 config
```

Imports take UTF-8 lines in `YYYY-MM-DD text` format. Back up the database, host file storage and user Volumes. Store OAuth credentials separately and restrict access to backups.

## Conversation state and upgrades

The database maps a chat to `codex_thread_id` and records `codex_turn_id` for native turn boundaries. A new chat starts with `thread/start` using paginated history. A later turn uses `thread/resume`. The application never reconstructs a prompt by concatenating the visible transcript. The model receives scoped file and session metadata and the user's enabled memory through untrusted additional context.

Codex manages context limits and prompt caching. `/compact` calls `thread/compact/start` and waits for the native checkpoint. A fork uses `thread/fork` at the selected completed assistant turn. Each branch gets an independent workspace. Ancestor rollouts must stay available to paginated forks.

The worker also requests native compaction for large idle chats. By default, the final model call of a successful reply must use at least 200,000 tokens and report a cache read or write. Codex reports token counts without an expiry timestamp. For GPT-5.6 and later, the worker estimates [OpenAI’s default 30-minute cache lifetime](https://developers.openai.com/api/docs/guides/prompt-caching#cache-lifetime) from the last call and tries to compact during the final two minutes. Actual cache reuse can vary. This can start a Modal VM and use inference credits.

The deadline survives worker restarts. New turns supersede older deadlines. The worker skips expired deadlines, active or queued chats, unanswered questions, and chats already compacted during or since the last turn. Background work has a two-minute timeout unless you set a positive `CODEX_TURN_TIMEOUT_MS`. The website shows the automatic compaction in chat history without moving the chat up the list or sending a Telegram notification. Messages and files remain available.

Set `CODEX_IDLE_COMPACTION_MIN_TOKENS=0` to disable idle compaction or choose a different positive threshold. `CODEX_PROMPT_CACHE_TTL_MS` adjusts the worker’s estimate (default `1800000`, must exceed `120000`). It does not change the provider’s retention policy. Manual and native context-limit compaction work independently.

**Upgrade requires a new [Modal image](modal-template/README.md).** Drain turns, back up the database, local files and existing Pi state, then switch the worker and image together. Preserve the deployment ID and volume mappings. Sign in again if the only existing credentials are in Pi's storage format. Remove obsolete `PI_*`, `MODEL_CONTEXT_TOKENS`, `CODEX_SERVER_COMPACTION` and OpenRouter chat/image model settings.

The [Pi cutover tools](scripts/pi-cutover/README.md) can preview the environment changes, check the existing SQLite deployment, verify a stopped-worker backup and rehearse the schema upgrade on a temporary copy.

This change leaves previous chat histories in place. Existing messages and attachments remain available in both clients and through scoped retrieval. The first new turn in an old conversation starts a fresh Codex thread. Old messages do not have native checkpoints. See the [history migration design](docs/codex-history-migration.md) for a future offline import.

## Telegram commands

- `/lang`: change language
- `/timezone`: set the timezone
- `/stream`: toggle live previews
- `/stop` cancels the active Codex turn or file processing
- `/fork` creates a conversation branch in a Telegram topic
- `/compact` requests native Codex compaction
- `/help`: show command help

## Verification

Pull requests and direct pushes to `main` run type checks, a focused unit suite (`bun run test:ci`), and the production build. CI skips the checks when GitHub confirms the pushed commit is a merged PR. Browser and database tests are available locally.

Run the local checks before deploying:

```bash
bun run typecheck
bun run test
bun run build
```

Use `bun run test` to run the Vitest suite under Bun. `bun test` invokes Bun's separate test runner. The toolbox contract tests also need Node.js 24 to exercise the scripts that run inside the sandbox.

The integration tests launch the pinned App Server with fresh local homes and a simulated Responses endpoint. They exercise login, fallback, native tools, media, user input, streaming, interruption, cold resume, compaction and forks without paid inference. Use `bun run test:web:browser` after building the web client. For transport, skills and isolation in the actual image, follow the [offline Docker check](modal-template/README.md#local-check).

The [local Docker checks](modal-template/README.md#local-check) also exercise the image, scoped photo and voice inputs, native command execution, VM replacement, compaction and forks without external services.

These optional checks consume live service resources.

```bash
bun run modal:check --live
bun run live:codex-tools-check
bun run live:browser-use-check
```

The live Codex check uses a temporary Modal Volume and VMs, an in-memory database and real inference. It verifies a native command, a scoped search, compaction, recall after replacing a VM and recall in a fork. It sends no Telegram messages.

## Conversation website

Set `WEB_ENABLED=true` to serve user chat at `/` and the separate admin viewer at `/admin`. Everyone, admins included, signs in with Telegram, so the website requires Telegram login. Obtain dedicated **Client ID** and **Client Secret** values from BotFather's Telegram Login settings, register the exact callback `https://chat.example.com/api/auth/telegram/callback`, then configure:

```dotenv
WEB_ENABLED=true
WEB_TELEGRAM_CLIENT_ID=your-numeric-client-id
WEB_TELEGRAM_CLIENT_SECRET=your-dedicated-oauth-client-secret
WEB_PUBLIC_URL=https://chat.example.com
# Telegram accounts that also get the admin dashboard:
WEB_ADMIN_USER_IDS=123456789
WEB_HOST=0.0.0.0
WEB_PORT=3000
WEB_AUTOLOAD_MAX_BYTES=5242880
WEB_FILE_MAX_BYTES=52428800
WEB_UPLOAD_USER_MAX_BYTES=5368709120
WEB_UPLOAD_MIN_FREE_BYTES=536870912
```

`WEB_ADMIN_USER_IDS` is a comma-separated list of numeric Telegram IDs; leave it empty to keep the admin dashboard closed. The retired `WEB_ADMIN_TOKEN` and `BOT_ALLOWED_USER_IDS` settings are ignored.

Admins manage membership at **Admin → Allowed users**. Add a numeric Telegram user ID there before inviting that person to send `/start` to the bot. Ordinary messages never register a new account. The website requires the same approval and registered account. Removing an ID blocks subsequent bot activity and website requests, including downloads; existing website sessions lose chat access. The allowlist is readable and editable only through authenticated admin endpoints. On the first upgrade, existing registered users are added once; later restarts do not restore revoked access. Configured admins can open the dashboard before bot registration, so they can add the first user. Admin status alone does not grant chat access.

The chat shows all of the signed-in user's conversations already stored by the bot, including Telegram topics and inherited fork history. It uses the same durable turn queue, model sessions, files, memories, language, timezone, and streaming preference as Telegram. Users can send attachments, stop a reply, fork or compact a conversation, view and delete memories, search conversations, and change settings. Time zones are named IANA zones such as `America/Los_Angeles`, so daylight saving time follows the zone. A user without a time zone is asked above the composer to use the browser's zone or pick another in Settings, which searches zones by city or region and shows each zone's current time and offset; "Not now" is remembered on that device. An offset saved earlier in Telegram keeps working, and Settings offers to replace it with a named zone. The profile menu shows the user's Telegram profile photo, fetched through the Bot API (accounts without a visible photo show their initial), and an **Admin** link for accounts in `WEB_ADMIN_USER_IDS`. The chat interface supports English, Russian and Ukrainian using the same language preference as Telegram; usage and cost reports remain in the admin dashboard at `/admin`. Creating a chat or fork on the website links a Telegram topic when private-chat topics are enabled and Telegram is available. If linking fails, the website conversation still works. Creating a fork from Telegram requires topics to provide a separate place to continue it.

Computer chats require AI KaRiLaA 0.0.12 or later. Older clients stay paired so you can update them from **Settings → Computers**. Workspaces, scheduled tasks and file access on that computer remain unavailable until the updated client connects.

In **New chat**, choose a paired computer to run commands on Windows, macOS or Linux. The server keeps the model credentials and conversation. Auto uses the native Codex sandbox to limit writes to the chosen project. It can still read outside that folder. Full access runs commands with the desktop user's permissions after a timed confirmation. See the [client setup and release guide](https://github.com/karilaa-dev/ai-karilaa-client#connect-a-computer).

When you upload a file to a paired computer, the agent receives its path in the selected folder. It can open an image directly with `view_image`. Older uploads are located using `materialize_chat_files`.

If the computer disconnects during a reply, for example during a requested restart, the agent can continue reasoning and tell you what it could verify. The connection loss alone cannot confirm the result of a command. The worker never resends an interrupted command or switches to another computer. Once the client reconnects, send a new message to verify the result. Stopping the turn or revoking access still ends the active session.

**Toybox** opens website-only experiments. Each account’s Toybox history stays separate from regular chats, Telegram and assistant memory. Choose **Back to regular chats** to restore the regular sidebar.

When enabled, [**Minecraft**](minecraft/README.md) has one pinned chat, its own tools and a private workspace. The agents share the same VM as the headless Horizon player during gameplay.

**Kashka** supports multiple conversations. Choose **New chat** to start another one. Kashka runs without search, tools or a workspace VM.

Set `KASHKA_BASE_URL` (for example `http://127.0.0.1:8000/v1`) and `KASHKA_API_KEY` on the web server to connect [Kashka CPU](https://github.com/karilaa-dev/kashka-cpu#openai-compatible-chat-completions). Without these settings, saved threads remain readable. The server uses OpenAI Chat Completions with model `kashka`, text only and up to 40 reply tokens. Each request includes the thread’s history, dropping the oldest complete exchanges only when needed to fit the 64 KiB request limit.

Send another message while Kashka is answering and it waits in the queue until the current reply finishes playing. Queued messages run in order. You can remove a waiting message with **×**. If a send fails or you reopen a chat with pending messages in the same tab, select **Retry** to resume the queue.

Kashka reads new replies aloud by default. Open the speaker menu in the composer to change volume or mute replies. This browser remembers both settings per account. With audio enabled, the server sends only the saved reply to OpenRouter (`fish-audio/s3-pro:free`, voice `f913e92ff5f74fba83173087198a4ec7`). Text appears immediately and playback starts when the audio is ready. Muting skips speech synthesis, and any audio failure leaves the text readable. Audio is never stored in chat history. The microphone uses the same dictation flow as regular chats and inserts editable text. Both speech and dictation use `OPENROUTER_API_KEY`.

Regular website messages are echoed by the bot in the linked Telegram topic as plain text after a globe icon. Telegram link previews are disabled for these copies. Bot responses reply to that echoed message, including file replies. Every message the bot sends to Telegram is silent, so neither echoes nor replies make a notification sound. Website turns use one static Telegram “Thinking…” message, edited into the final answer, while the website shows each reply's reasoning and tool calls as one chronological, collapsible chain with friendly English, Russian or Ukrainian names. While a reply generates, the collapsed chain shows the current step and elapsed time; finished replies show how long they took (for example, “Worked for 32s”). The website uses the same chain during generation and after completion. Both frontends show the same saved replies. A deleted Telegram topic uses the existing titled-message fallback, and a rejected echo is marked in the web transcript without preventing the assistant from answering there.

To dictate in a new or open chat, select the microphone, allow access, then select the checkmark to transcribe or **×** to discard. A spinner in the message field shows when transcription is in progress. Each transcript goes into the draft at the cursor, replacing any selected text. You can edit it before sending. The recording goes to the OpenRouter transcription service when configured. Speech recognition uses automatic language detection independently of the interface language. The website keeps it in memory only and never attaches it to the message or shares it with the chat model. Dictation requires a browser with microphone recording support and accepts up to 20 MiB or the configured website file limit, whichever is smaller.

Drop files anywhere in a new or open chat to add them to the draft. Attachments accept every file format, including archives, videos, legacy Office documents, executables, and files without extensions. Unknown or binary formats are stored unchanged and made available to the sandbox; supported text and media keep their richer handling. Uploads allow at most 10 files per message. `WEB_FILE_MAX_BYTES` sets the per-file website upload and download limit in bytes (50 MiB by default). For 200 MiB per file, set `WEB_FILE_MAX_BYTES=209715200` and restart the application. A full batch then allows 2,000 MiB plus multipart overhead. Files over 50 MiB stay available on the website and in the sandbox and are skipped when mirroring to Telegram. The assistant can resize oversized images in the sandbox for inspection or editing. Each user can have one upload being accepted at a time, and at most three users can upload at once; text-only messages never wait for these upload slots. Multipart uploads stream into private temporary files and are ingested one at a time; temporary files are removed on completion, rejection or cancellation. A reverse proxy may impose a lower total request limit. Telegram videos, round video notes and animations are accepted too. A durable local copy remains available when Telegram mirroring fails, and uploads only become visible to the bot after their message is accepted.

Blue dots indicate unread assistant replies. Read status is shared across website sessions and advances when the latest response is visible in a focused tab or the user interacts with the thread in Telegram. The [Telegram Bot API](https://core.telegram.org/bots/api) does not expose passive read receipts for ordinary bot chats or let bots clear the user's native unread badge.

[OpenUI](https://www.openui.com/) is available when the latest request comes from the website, including in conversations created in Telegram. A correction sent during generation updates the available interface while the existing delivery continues. Switching clients preserves the same conversation history. The assistant uses a trusted Kumo component library through `prepare_response.openui`: connected causal flows with emphasized failure points, key-value panels, thumbnail recommendation rows with verified source links, photo galleries, charts and comparison tables. Guidance favors visuals that explain relationships or help a choice, and avoids merely repeating prose as a numbered list. Verified map links are supported; embedded maps are not. Its instructions use the OpenUI SDK prompt generator with the same validated component schemas. Pictures reference authenticated chat files; generated UI cannot fetch arbitrary image URLs. Source links accept HTTPS pages only and open without referrer information. Images actually rendered in a gallery or recommendation row replace their separate attachment rows; the visual keeps its own named download control. Unrepresented files and failed visual renders keep their ordinary attachments. Images load when first visible, share a three-request queue, and retry temporary busy responses automatically. Loaded images are cached in memory for the verified browser session (32 MiB of idle blobs, with displayed blobs retained until released); logout revokes the cache. Buttons submit ordinary chat messages. Website tool details separately show expandable arguments, results, status, and code; Telegram keeps its existing concise tool summaries. Generated UI labels follow the answer language, independently of website settings; new responses save that language and older responses infer it from their prose. For web requests, text supplies the narrative while visuals carry structured detail without a duplicate prose list. Telegram keeps the text and important files with a localized placeholder linking to the website visualization. The UI is rendered after completion, and invalid payloads are suppressed while the accompanying text remains readable. Telegram requests receive text and attachment replies. When someone asks for an interactive message there, the assistant suggests continuing the conversation on the website. It asks before substituting a standalone HTML file.

`BOT_TOKEN` remains the bot's API credential; it is not an OAuth client secret and no secret is derived from it. All three OAuth settings are required together. `WEB_PUBLIC_URL` must be the canonical HTTPS origin, without a path or query (explicit loopback HTTP is supported for local setup). The user must already have started this bot in Telegram. Membership comes from the database allowlist managed on the admin page. Login uses authorization code with S256 PKCE, a browser-bound single-use state, nonce, and verified Telegram signatures, issuer, audience, expiry, and numeric `id` claim. Username and OIDC `sub` never authorize access.

User login creates a persistent HttpOnly, SameSite=Lax cookie, Secure over HTTPS. Sessions are stored as token hashes in the application database without an automatic timeout and survive app restarts. Authenticated requests renew the browser cookie for 400 days. Signing in on another device keeps existing devices signed in. Logout revokes the current session immediately; removing a member's access revokes their sessions. Pending logins expire after ten minutes and are cleared on restart. The same session opens `/admin` only for accounts in `WEB_ADMIN_USER_IDS`; other accounts receive 403 from every admin API. The API always derives identity from the session and checks thread ownership before history, mutations, or downloads.

The first upgrade from in-memory website sessions requires users to sign in once. Later restarts preserve those sessions. Back up the application database to preserve sign-ins alongside conversations.

Behind a reverse proxy, set `WEB_TRUSTED_PROXY_IPS` to the comma-separated exact IP addresses of your trusted proxy hops (for example, `127.0.0.1,::1` for a local proxy). The proxy must overwrite `X-Forwarded-For` with the real client address or append the actual connecting peer. OAuth rate limits then use the first untrusted hop, walking from the socket toward the client. Forwarded headers from other peers are ignored. Without this setting, clients behind a proxy share its OAuth rate limits. CIDRs and hostnames are not accepted.

Every authenticated chat request, including downloads and logout, requires `X-Chat-User` matching the signed-in Telegram ID returned by the public session endpoint. This is an account assertion, never authentication: a tab left open for another account receives 401 before reading or changing the current account's data. Every user API write also requires `X-Chat-Request: 1`. Browser Origin and Sec-Fetch-Site must identify the same origin; CORS is not enabled. Download `GET /api/chat/threads/:threadId/files/:fileId?mode=download` uses the existing bounded resolver. Starting a sandbox for a download requires a POST with `mode=download&sandbox=start` and `X-Conversation-Sandbox-Consent: start`. OAuth starts and API requests are rate-limited; oversized or slow bodies are rejected.

Web uploads have a durable storage budget of 5 GiB per user by default. Existing uploads and concurrent reservations count toward this limit, including after restarts. `WEB_UPLOAD_USER_MAX_BYTES` configures the per-user budget. `WEB_UPLOAD_MIN_FREE_BYTES` keeps 512 MiB free on temporary and persistent upload volumes by default; uploads fail before writing when space is low. These limits do not automatically delete accepted files. A website upload that dies before its message is accepted, for example when the process is killed, is recorded durably (including its private temporary directory) under a five-minute lease that live requests keep renewing. After the lease expires, startup, a periodic task and later uploads reclaim the invisible file, its bytes and its quota, never touching accepted or shared attachments; removals that fail are kept and retried. Only artifacts that were recorded are removed, by file UUID or generated directory name and only on the storage volume that recorded them (`FILE_STORAGE_PATH` holds an `.upload-instance` marker). Private upload spool directories live under the host's temporary root, so their records are owned by that volume plus the host and temporary root: a process with a different temporary root never touches or forgets them, and records left by a host whose temporary storage no longer exists stay in the database until that root is back. Reclamation also fences what it removes, so a request that was merely paused cannot publish afterwards: a reclaimed stored file is replaced by an empty directory at its UUID path (linking, renaming or writing onto it fails) and a reclaimed spool path by a zero-byte file (neither `mkdir` nor creating files under it succeeds). Fences are permanent, tiny and never in the way because names are random; stranded staging copies of fenced files are swept at startup. Leftovers from before this tracking existed are not guessed at and must be cleaned manually. Attachment downloads allow one outstanding request per user, three active users globally, and at most 24 distinct users waiting in FIFO order. Cancellation and timeouts release waiting and active slots.

Run `bun install --frozen-lockfile`, `bun run build`, then `bun run start`. Both modes use Bun 1.5.0, pinned in `package.json`. The website defaults to disabled and opens no listener in that mode.

`bun run dev` watches the backend and enables Bun's HTML development server when `WEB_ENABLED=true`. React and Tailwind edits update the browser through HMR, preserving React state without a separate frontend build. Use this mode for local development: Bun serves source maps and development diagnostics. API responses and attachments retain the production privacy and consent checks.

Open the chat over HTTPS and use the browser’s install or Add to Home Screen action. The installed app launches at `/chat/`. After the first cache fill, its interface opens offline and checks the session again when the connection returns. Sign-in and conversations require a connection. Interrupted text sends can be retried after a reload in the same window once the account is verified. A notice appears when an update is ready. The update takes over once all chat windows using the previous version close.

Ordinary browser tabs at `/` and `/admin` reuse fingerprinted scripts, styles and images through the HTTP cache. On return visits, unchanged pages can revalidate with a small `304` response. Profile photos and attachment downloads use the browser’s private HTTP cache and revalidate access before reuse. The admin viewer stays outside the installed app.

Point a reverse proxy hostname at port `3000`, or your configured `WEB_PORT`, with the website at `/`. Terminate HTTPS at the proxy, preserve the original `Host`, and set `X-Forwarded-Proto: https`. `/admin` signs in with Telegram and returns to the dashboard afterward. Conversation APIs, usage reports, file downloads, and Codex controls all require a Telegram session for an account in `WEB_ADMIN_USER_IDS`. Signing out of the chat ends admin access too; restarting the app preserves signed-in sessions. To revoke an admin, remove their ID and restart the app.

Persist the existing bot data volume as before; there is no separate website database. Allow GET, HEAD, POST, PATCH, and DELETE through the proxy. PATCH updates user settings. Admin mutations keep their separate `X-Admin-Request: 1` contract.

While the admin dashboard is visible, it checks the local Codex status every 15 seconds. A banner links to sign-in when credentials are missing, malformed, or rejected. The bot detects remote revocation when a request or token refresh fails. A successful Codex request or a new login clears the rejection.

Open **Codex connection** to check saved credentials and start or cancel a headless login. The page shows a one-time code and an OpenAI verification link, then confirms when the bot has connected. Existing credentials remain in use until a new login succeeds. Persist the credential directory and keep it writable so login and refresh survive restarts. For Dokploy, set `CODEX_AUTH_DIR=/app/data/codex` so website logins are saved on the data volume. The pinned CLI ships as an application dependency.

Users appear by most recent activity. The browser uses saved usernames and names, with Telegram IDs as a fallback. Search accepts names, usernames, and IDs. The bot itself is excluded, including old records accidentally saved for it. Threads include archived conversations and inherited messages up to each fork point. The latest 50 messages open first; use **Load older** for earlier history. Visible lists and messages refresh every 10 seconds while the tab is active.

Open **Usage** for model and conversation totals over 7, 30, 90 days, or all time. Daily graphs use UTC and cover up to 365 days. Reports refresh every 30 seconds while visible. Each model row shows tokens and estimated USD cost. Fast requests appear as a separate variant of the model. Replies with no usage records have no usage line.

The conversation header shows all-time totals. Expand **Details** to see the models used. Each reply includes the tools that helped produce it. Inherited messages keep their usage in the original conversation. The thread list and conversation header show when a response is queued, generating, sending, or stopping. Active conversations refresh every three seconds and inactive conversations every ten seconds.

New replies indicate whether the bot started a Modal VM, reused one, or worked without one. Conversations, profiles and usage reports sum starts and active time. Active time measures sandbox operations during inference, including workspace setup and file sync. Overlapping operations within one reply count once. It excludes provisioning, queueing, idle time and browser downloads. Chats can use the same VM concurrently, so the sum measures work across chats and can differ from billed uptime. Older replies have no VM data.

**Modal sandboxes** shows compute costs in USD separately from model costs. Bot and user totals use [Modal’s sandbox cost reports](https://modal.com/docs/guide/sandbox-resources#cost-attribution) before credits and reservations. The bot matches the existing volume tag to the owning user in this deployment. It caches the daily reports and refreshes recent days as charges arrive. Larger date ranges can take several dashboard refreshes to fill in.

Each chat’s cost is an estimate. For each UTC day, the bot divides the user’s sandbox cost among their chats in proportion to recorded VM active time. Each turn’s VM time counts toward the day inference started, even if delivery finished later. For example, if two chats ran for one and three minutes, they get 25% and 75% of that day’s sandbox cost. Charges on days without recorded activity stay in the user and bot totals as unassigned. The day selector shows model and sandbox costs separately.

If a day’s charge is missing, the bot estimates recorded active time at the [published sandbox rates](https://modal.com/pricing) for the requested CPU and memory. These estimates exclude idle time and resource bursts, and concurrent chats can overlap. A total that includes this fallback is marked **est.** No cost is inferred for chats without recorded VM time.

**Refresh usage** reloads the selected report. **Refresh prices** downloads the latest LiteLLM rates for all chats, including archived ones. Saved usage and provider-reported costs stay unchanged.

When Codex reports a cost, the bot uses it directly. Otherwise, estimates follow [ccusage's token calculation method](https://ccusage.com/guide/cost-modes), multiplying each token category by its current [LiteLLM rate](https://github.com/BerriAI/litellm/blob/main/model_prices_and_context_window.json). The server downloads the public catalog on demand, caches it for 24 hours, keeps the last successful catalog during outages, and retries failures after five minutes. No conversation data is sent to the pricing source. Each call uses its own model, context size, cache lifetime and delivered service tier. If the provider omits the tier, the bot uses the requested tier. Reasoning tokens count once as output. Saved nonzero model costs provide a fallback when a rate is unavailable, including for unattributed calls. Older saved turn totals use their recorded model and standard rates. Totals include only available data.

The worker records the usage reported by Codex, including cached input. The dashboard retains historical cost estimates for older sessions. Cache writes and costs inferred from nearby calls are estimates. The worker does not maintain a second model cache or calculate digests of new prompts.

The model estimates show API-equivalent costs and may differ from subscription charges. They include recorded model tokens for compaction, branch summaries and tools. They exclude separate fees for image generation, transcription, speech synthesis, sandboxes, search and other tools. Historical estimates can change with current rates. Usage is saved after inference even when cancellation or delivery failure follows. Abrupt process loss can still leave a turn untracked.

In chat, open **Settings** → **Color theme** to choose **Standard** or **Burgundy**. Standard follows your device until you select light or dark in the account menu or admin sidebar. Burgundy is dark only and has its own logo. The browser remembers your theme across chat and admin and restores your preferred mode when you switch back to Standard. Images reserve preview space while loading and include a download control. Saved descriptions supply alternative text.

Attachments up to 5 MiB load into the page automatically with at most three concurrent downloads. In both chat and the admin viewer, multiple images attached to one message share a gallery with thumbnails, arrow keys, and a download for the selected image. Open a photo for a full-screen preview. Use the arrows, keyboard or a horizontal swipe to change photos. Closing the preview keeps the last photo selected. Select the filename on a text attachment to open a separate, scrollable preview of the first 64 KiB. Columns stay aligned until you enable line wrapping. Copy uses the displayed text and Download saves the complete file. Chat file cards use the default widths of 60% for replies and 40% for uploads, subject to the available space. Audio and video play inline without autoplay. Only incoming Telegram voice notes use the waveform preview. Other recordings show the filename, elapsed and total time, seeking, volume and playback speed. Saved speech appears under **Transcription**. For larger or unknown-size media, choose **Download** to save the original directly or open the preview separately. The player uses the original aspect ratio. If the browser cannot play the format or decode the video track, only **Download** is available. It always saves the original file. `WEB_AUTOLOAD_MAX_BYTES=0` disables automatic loading. Downloads respect `WEB_FILE_MAX_BYTES`. Telegram cloud sources have a separate 20 MiB download cap. Files whose Telegram or sandbox sources are unavailable show a retry action. The browser tries Telegram and other non-sandbox copies before the workspace. If a workspace file needs a connection, the page asks before starting a VM. A sandbox opened solely for retrieval closes after success, failure or cancellation. An existing VM serving other work stays available. Browsing never starts an AI turn. HTML and SVG attachments are downloads, and external Markdown images are not fetched.

Expand a reply’s tool activity to see calls, timing, parameters and results. Open an image to see it at full size. Each turn can save up to 24 previews totaling 24 MiB.

On a cloud computer, previews include supported images from `view_image`, chat file inspection, PDF and Office renders and explicit browser screenshots. Private browser snapshots are excluded. The server saves previews with the reply, separately from attachments, subject to the same history and fork boundaries. The page fetches a small thumbnail when the call is expanded and on screen.

On a paired computer, the chat owner can preview `view_image` calls inside the selected folder while the computer is connected. The browser retrieves the image through the encrypted file transfer and respects the attachment loading limits. Compatible desktop clients keep local snapshots of up to 12 MiB each. The client checks the saved bytes against a digest of the original image read. If the file changed before capture or concurrent reads of the same path cannot be matched, the preview is labeled as the current file and may differ from what the agent saw. The same label applies to older chats without a snapshot. An expired snapshot stays unavailable.

The admin transcript identifies the saved computer, platform and access mode. For successful paired `view_image` calls the server also keeps small WebP previews of images already transferred to the model. It renders these from the matching file read only, up to 768 pixels on the long edge, with a 4 MiB total preview budget per turn. These previews follow message deletion and fork boundaries. Admins can view them offline. They cannot restore the original file or supply a missing attachment. Ordinary encrypted transfers and private browser snapshots are excluded.

For a local preview with synthetic conversations and files, run `bun test/web/http-smoke.ts --preview --web-dev`, then open `http://127.0.0.1:3005/admin` and sign in with `preview-admin-token`. The preview simulates Codex login with `DEMO-CODE` and completes after 30 seconds; do not enter that code on OpenAI. To preview production assets, run `bun run build:web` and omit `--web-dev`. This uses an in-memory database and does not contact Telegram or the sandbox provider. `bun run test` includes real Bun route and HTTP lifecycle tests.

To preview the user chat with synthetic data, run `bun run build:web`, then `bun test/web/chat-preview.ts`, and open `http://127.0.0.1:3006`. This fixture provides a signed-in demo account, OpenUI replies, uploads, and settings without real Telegram login or model calls.

For browser interaction checks, install Chromium once with `bun node_modules/playwright-core/cli.js install --with-deps chromium`, then run `bun run build:web && bun run test:web:browser`. The admin checks cover rejected-token retry, mobile input sizing, chart label readability, and keyboard day selection. The chat checks use the real application bundle with controlled API responses to cover live drafts, sign-out races, account switching, and delayed send/create/fork callbacks. Run `bun test/web/chat-browser-smoke.ts` to check Bun's development bundle too.

### Passkeys

After signing in with Telegram, each account is offered a passkey once, on its first visit to the chat's home or a conversation, or to `/admin`, from a browser that supports WebAuthn. Any authenticator can answer: Touch ID, Windows Hello, a phone, a password manager or a security key. The server records the offer as soon as one browser shows it, so ignoring it, reloading, other tabs and other devices do not ask again. **Settings → Sign-in** lists the account's passkeys and adds more, including security keys, renames them, and removes them; on `/admin`, the **Sign-in** section does the same, so configured admins who never used the bot can add passkeys too without gaining chat access. The sign-in page and `/admin` then offer **Sign in with a passkey** next to Telegram, which keeps working.

Passkeys belong to `WEB_PUBLIC_URL`: its hostname is the WebAuthn relying party ID and its origin is the only one accepted, so open the website at that address. They need an HTTPS domain, or `http://localhost` for local setup; with an IP address or other plain-HTTP origin the passkey options are hidden. The server verifies every registration and sign-in with [SimpleWebAuthn](https://simplewebauthn.dev): single-use five-minute challenges, origin, RP ID hash, user presence, signature, and signature counter. Discoverable credentials carry a random user handle instead of the Telegram ID. A passkey sign-in applies the same allowlist and `/start` rules as Telegram and creates the same session. Removing a passkey asks supporting browsers to drop it from the password manager (WebAuthn Signal API). The first start of this version adds the `web_passkey_accounts` and `web_passkeys` tables.

`bun test/web/passkey-browser-smoke.ts` runs enrollment, Settings management, passkey sign-in, removal, and an admin without a bot profile in Chromium against the real website and database, with Chrome's virtual WebAuthn authenticator standing in for the device. Add `--production` to test `dist/web`, and set `PLAYWRIGHT_CHROMIUM_EXECUTABLE` to use an installed Chromium.
