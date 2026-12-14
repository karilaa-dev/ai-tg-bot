# ai-tg-bot

`ai-tg-bot` is a private Telegram assistant built on persistent Pi sessions. Each user shares one on-demand Modal VM across their chats. Each chat has its own persistent working directory.

## Runtime model

| Part | Behavior |
| --- | --- |
| Telegram | Receives messages and files, streams a live preview, and sends generated files. |
| Pi | Keeps one conversation session per Telegram thread. |
| Database | Uses SQLite by default. Set `DB_URL` for PostgreSQL. |
| Modal | Runs tools on demand and persists chat files on a separate volume for each user. |
| Browser Use Cloud | Adds optional interactive browsing, screenshots, and downloads. |
| Web search | Tavily search, image discovery and page extraction with `TAVILY_API_KEY`. |

Main conversations use [GPT-6.3 Astra](https://developers.openai.com/api/docs/models/gpt-6.3-astra) with low reasoning by default. Pi uses Codex OAuth when available. If Codex is unconfigured or a retryable request fails before producing output, the bot uses [the same model on OpenRouter](https://openrouter.ai/openai/gpt-6.3-astra). OpenRouter is still required for fallback inference, image generation, audio transcription and speech synthesis.

The defaults are `CODEX_MODEL=gpt-6.3-astra`, `OPENROUTER_MAIN_MODEL=openai/gpt-6.3-astra`, and `PI_THINKING_LEVEL=low`. Explicit environment settings take precedence. Remove older overrides or update them before restarting. Thread titles use the separate GPT-6 Luna helper by default.

For ordinary text the assistant can answer directly, including after using tools. It uses `finish_response` for attachments, retained drafts and OpenUI. After the model starts sending text, reasoning or tool arguments, a provider failure ends that attempt. The bot marks a partial answer as incomplete and withholds pending attachments on interruption, truncation or a turn limit. Only a successful `finish_response` can deliver files without text. A failed replacement blocks the older copy until the new export succeeds. Other ready files can still accompany a clean text reply.

Send another message in the same Telegram topic or web chat while the assistant is generating to steer the reply. The assistant reads updates in order after the current model call and any tools finish, then sends one revised answer. Messages sent after generation closes or behind a queued turn or manual compaction wait for a separate reply.

With `/stream` enabled, Telegram shows a temporary message with a **Stop** button while the assistant thinks or uses tools. You can keep typing and sending corrections. The bot edits progress at most once every two seconds across topics in the same chat, skips unchanged content and respects Telegram’s `retry_after` delay.

Answer text then streams as an animated Telegram draft. Telegram can temporarily replace Send with Stop during this phase. If another tool or correction supersedes an answer, the bot returns to editable progress. The final answer appears below your follow-ups. **Stop** cancels that reply and its pending corrections. `/stop` also works with streaming disabled.

`DRAFT_UPDATE_MS` controls the minimum interval between answer draft updates (default 250 ms). Idle drafts expire naturally. Answers supplied by `finish_response` appear once the tool has succeeded and the response has passed validation.

Accepted messages receive a 👀 reaction until their response finishes, fails, or is cancelled. Topic titles show ⏳ while that topic has queued or running work. Skill reads show the skill name in the tool status, for example `Loading skill pptxgenjs`. Indicator calls run in the background. Pending synchronization is stored in the database and retried after failures or restarts; unavailable or deleted Telegram messages are skipped. Indicator updates use the [Telegram Bot API](https://core.telegram.org/bots/api#setmessagereaction) and are best effort when Telegram rejects them.

## Audio, video and voice replies

Both clients send the user’s text, file references and selected images to the main model. Uploading a photo does not start an image description request. Uploaded audio and video are available on demand. Only voice input starts transcription automatically. Telegram voice messages supply a transcript or a bounded preview alongside the caption. Captioned voice messages without speech remain available for listening. An empty uncaptioned voice prompt or a failed transcription reports an error. Use `/stop` to cancel processing.

- `transcribe_audio` reads spoken words, including audio attached as a document (WAV, MP3, FLAC, M4A, OGG/Opus, WebM or AAC). Set `OPENROUTER_TRANSCRIPTION_MODEL` or `TRANSCRIPTION_TIMEOUT_MS` to override the defaults.
- `inspect_media` uses [native audio input](https://developers.openai.com/api/docs/guides/audio-understanding) with GPT-6.3 Astra through Codex OAuth only. It answers a focused question about one chat `file_id` or workspace `path`. Only the text findings enter chat history. If Codex is unavailable, the tool returns an error without trying another provider. Inline WAV, MP3, M4A, OGG/Opus and WebM audio must fit a 50 MiB data URL (under 37.5 MiB before encoding) and the 20-minute provider limit.
- `video_view` inspects one Telegram video, round video note or workspace file (MP4, MOV or WebM up to 4K, 20 MiB for Telegram downloads or 50 MiB for local files). Use `modalities: []` for local metadata only. By default FFmpeg samples about ten frames without sound. Select a time range with `start` and `end` in seconds, raise `fps` for detail, or request `["frames", "audio"]` or `["audio"]` when sound matters. Frame times are approximate. Each page contains at most 12 frames and 120 seconds of requested audio. Pass `next_cursor` as `cursor` to continue.

  Video analysis sends only the selected images and sound to Astra in a separate Codex OAuth request. Chat history receives the metadata and text findings. If Codex fails, the tool stops without sending media to another provider. The temporary local copy is deleted after sampling.

- `generate_speech` uses [Fish Audio S3 Pro on OpenRouter](https://openrouter.ai/fish-audio/s3-pro:free) for requested speech. It accepts up to 4,000 characters per call, inline directions such as `[whispering]`, and an optional Fish voice ID. By default the MP3 is queued for a Telegram voice reply and plays in the web chat. Use `delivery: "document"` to queue a file or `delivery: "workspace"` for an intermediate asset. Set `OPENROUTER_SPEECH_MODEL` to override the Fish model and `SPEECH_TIMEOUT_MS` to change the two-minute timeout.

### Creating animations and videos

Ask for a result such as “Make a looping GIF of three bouncing dots” or “Animate these sales figures as a six-second MP4.” The bot reads the [fframes-video skill](skills/fframes-video/SKILL.md) and uses [FFrames](https://github.com/dmtrKovalenko/fframes) by default for motion graphics, animated charts, explainers, title sequences, caption effects and audio visualizers. It previews sampled frames before delivering the requested file. Simple trims and conversions use FFmpeg. Recording analysis still uses `video_view`.

The Modal image precompiles FFrames 1.4.4 for CPU rendering. `fframes-run` compiles a Rust scene against the installed libraries and runs its CLI without downloading dependencies. The [example](modal-template/assets/fframes/example.rs) supports `inspect`, `strip` and `render`. No Rust installation or extra API key is needed on the bot host.

For an existing deployment, [upgrade the Modal image](modal-template/README.md) to pick up the renderer.

## Requirements

- Bun 1.4.4
- A Telegram BotFather token
- An OpenRouter API key and a Modal token. Web search and page extraction require a Tavily key.
- Optional Codex CLI OAuth credentials for primary inference
- `ffmpeg` and `ffprobe` on the bot host for `video_view`. Web dictation with the default MAI model also uses FFmpeg with `libmp3lame` to convert WebM, Ogg and MP4 recordings to mono MP3 in memory. The Railpack deployment installs the `ffmpeg` package via `railpack.json`.
- Optional Browser Use Cloud API key

## Local setup

Install [Bun 1.4.4](https://bun.com/docs/installation). The application and its scripts run on Bun. SQLite uses Bun's built-in `node:sqlite` API, including Unicode name search; existing database files need no conversion.

Bun loads `.env` automatically. Environment variables supplied by your deployment take precedence. Configuration still passes through the same validation at startup.

For local development, create a [Modal environment](https://modal.com/docs/guide/environments) such as `dev` and grant a dedicated [service user](https://modal.com/docs/guide/service-users) Contributor access only there. Put its credentials and `MODAL_ENVIRONMENT=dev` in the ignored `.env` before building. Give the local database its own `SANDBOX_DEPLOYMENT_ID`, such as `ai-tg-bot-dev`.

```bash
cp .env.example .env
# Set BOT_TOKEN, MODAL_TOKEN_ID, MODAL_TOKEN_SECRET and OPENROUTER_API_KEY.
bun install --frozen-lockfile
bun run modal:build
# Copy the printed MODAL_IMAGE_ID into .env.
bun run modal:check --live
bun run dev
```

To use Codex as the primary provider, enable the [admin website](#conversation-website), sign in with a Telegram account listed in `WEB_ADMIN_USER_IDS`, and open **Codex connection**. Choose **Connect Codex**, open the OpenAI link, and enter the one-time code. Enable device code login in your ChatGPT security settings first. This uses [OpenAI's headless device-code flow](https://developers.openai.com/codex/auth#login-on-headless-devices) and needs no terminal login. You can use the same page to sign in again when credentials expire or to switch accounts.

Existing credentials from `codex login` still work.

The bot can read existing CLI credentials from `~/.codex/auth.json`. Set `CODEX_AUTH_FILE` to use another location. The containing directory must be writable because OAuth refresh replaces `auth.json` atomically. A single-file bind mount will break refreshes.

Website login saves credentials in `PI_CODING_AGENT_DIR/auth.json` and updates the running bot without restarting it. Pi credentials take precedence over `CODEX_AUTH_FILE`, including after a restart. Signing in through the website leaves the separate Codex CLI login file untouched.

Set `CODEX_FAST_MODE=true` to request the priority service tier for Codex main, helper, and image-generation requests. It defaults to `false`. OpenRouter requests never inherit this setting, including fallback after a Codex failure. Usage records retain the setting for each call, the requested tier, and the delivered tier when the provider reports it. Changing the environment later does not change those records.

## Database

The default database is `sqlite:./data/bot.db`. PostgreSQL URLs use the usual `postgresql://` form.

Threads and files have UUID identifiers, including API paths and attachment markers. Telegram user/chat/topic IDs remain Telegram IDs; message, turn and chunk IDs stay numeric for ordering. Startup migrates existing thread/file IDs and their relationships, search indexes and saved references in a transaction. The migration is recorded and does not repeat. Existing Pi session files are preserved while migrated copies use the new references.

External bookmarks using old numeric thread or file IDs need to be refreshed.

## Dokploy

Dokploy can deploy this repository with Railpack auto-detection. The `packageManager` field pins Bun 1.4.4, and `bun.lock` fixes dependency versions. Railpack runs `bun run build` and starts the bot with `bun run start`.

Mount persistent storage at `/app/data`. SQLite remains the default; leave `DB_URL` unset or set it to `sqlite:/app/data/bot.db`, and set `PI_CODING_AGENT_DIR=/app/data/pi` and `FILE_STORAGE_PATH=/app/data/files`. To use PostgreSQL, set `DB_URL` to an explicit `postgres://` or `postgresql://` URL.

Set the Telegram, Modal and OpenRouter credentials and the prebuilt `MODAL_IMAGE_ID` in Dokploy. Use one bot worker and the same sandbox configuration for maintenance commands. Tavily and Browser Use remain optional. For Codex inference and compaction, keep the credential directory on persistent storage and make it writable so token refresh can replace `auth.json`.

## Scheduled chats

Ask the bot to check something later or periodically, or choose **Schedule…** in a web chat's menu. The **Scheduled** page lets you edit, pause, resume, or delete schedules. Each conversation can have one schedule, either once at a future time or repeating every 60 minutes or longer. Repeating intervals measure elapsed time; an every-24-hours schedule can move by an hour on the local clock when daylight saving changes.

Schedules are stored in the database and run while the bot process is online, even if the website is closed. Results appear in the same conversation and its Telegram topic. After downtime, the bot runs one overdue check and advances to a future occurrence. Checks never overlap another turn in their chat and start at most once per hour per chat, including after edits or deletion and recreation. Archived chats do not run; revoked accounts have their schedules paused. Pausing or deleting stops future runs; use **Stop** in the conversation to cancel an already queued or running check.

Chat search shows message snippets and a conversation preview without marking the chat read. Unread indicators apply only to conversations originally created on the website.

## Modal sandboxes

The bot uses Modal for all sandbox work. Set `MODAL_TOKEN_ID`, `MODAL_TOKEN_SECRET` and `MODAL_IMAGE_ID` on the worker. Use the same `MODAL_ENVIRONMENT` and `MODAL_APP_NAME` for the build and the worker. Keep `SANDBOX_DEPLOYMENT_ID` stable for the life of the database. Both the app name and deployment ID default to `ai-tg-bot`.

For an existing installation, keep the deployment ID that owns the current volumes. Startup checks the database before accessing Modal. If a previous workspace transfer is incomplete, finish it with the version that started it before upgrading.

- Pi sessions, messages, search, memory and the attachment store stay on the bot host. Text responses, indexed reads and web search can complete without contacting Modal. The agent is prompted to skip unnecessary shell work and use tools whenever they improve the answer.
- The first workspace operation acquires a named VM for this user and deployment. Chats can run concurrently. Operations within a single chat run in order. Only active workspace work renews the three-minute idle timeout. Processes and temporary files end with their command.
- Each user's VM can use up to 4 physical CPU cores and 8 GiB of RAM. The [minimum requests](https://modal.com/docs/guide/sandbox-resources) are 0.125 core and 128 MiB. Linux can report less memory at startup and more as a program uses it. Public outbound networking is enabled. The bot requests no public ports and has no site-publishing tool.
- A user owns one Modal Volume v2 mounted at `/workspace`. The trusted runner exposes only the active chat under `/workspace/chats/<thread UUID>/` through its own mount and PID namespaces. The user's simultaneous commands share CPU, memory and networking, including loopback.
- The writable `/home/user/workspace` persists independently of the image. For a toolbox upgrade, build the image once, update `MODAL_IMAGE_ID` and restart the worker after draining turns. On the next authorized use, the bot syncs and replaces a VM with an outdated image or resource settings and remounts the same volume. Changing CPU or memory settings alone requires no image rebuild or workspace migration.
- `/home/user/telegram-files` contains only the attachments restored for sandbox tools, including `materialize_chat_files` and `inspect_office_file`. The bot keeps previous restorations additive and makes the directory read-only to agent commands. Copy a file into the workspace before editing it.
- `generate_image` synthesizes or generatively edits one workspace asset when the user clearly requests it. Finding or arranging existing images uses retrieval and installed editing tools. A request for a document or presentation alone does not request generated artwork. The tool returns a model-only image preview, path, dimensions, and provider metadata. It neither queues delivery nor ends inference. Use chat-file IDs or workspace paths as references, five total. Explicitly requested artwork can be embedded in an Office file or sent through normal file delivery. Both Codex OAuth and OpenRouter image requests use `moderation: "low"` globally for generation and edits; provider safety restrictions still apply.
- `inspect_office_file` reads DOCX, PPTX and XLSX by chat file ID or workspace path. It supports literal search, pagination and a slide or worksheet filter. Results locate Word paragraphs, revisions and comments, presentation shapes, speaker notes, native chart series, and worksheet formulas. Inspection does not grant approval.
- `validate_office_file` checks the package, metadata, format, rendering and spreadsheet formulas. It also reports visual review coverage and advisory slide-layout warnings. `render_office_preview` converts actual saved DOCX/PPTX/XLSX files through LibreOffice and Poppler, returning up to four model-only page images without Browser Use. Record per-page `visual_reviews` with the returned `source_sha256` after every 24 pages and at the end. A response can submit findings for earlier previews and request the next pages together. The model must receive each new image before reviewing it.
- Within a turn, previews return `previously_passed_pages` for pages already reviewed successfully on the exact same file. Set `reinspect: true` to see their images again. A new turn or changed file requires fresh review.
- Validation removes generator properties and known library defaults on a separate delivery copy before rendering. This includes embedded Office workbooks. It preserves the workspace draft, document text, comments, media and genuine author credits. The model submits the same workspace path. The host verifies both the draft and reviewed bytes and stores only the approved export as the attachment.
- Office delivery requires every applicable check and every page review to pass for the exact exported bytes. Edits invalidate approval. Unvalidated browser downloads are staged in the workspace for review. Failed or incomplete checks withhold the file; successful delivery preserves the requested caption and keeps validation metadata internal. These checks do not certify Microsoft Office rendering, animations, or external workbook connections.
- Set `TAVILY_API_KEY` to enable both `web_search` and `web_extract`. The main model gets titles, URLs and snippets directly from Tavily and can request image candidates with `include_images: true`. Search never calls a separate model. Without this key, neither tool is offered, including with a Codex login.

### Toolbox

The [Modal image](modal-template/README.md) contains the chat runner, pinned tools and capability checks. Build it with `bun run modal:build` and save the printed image ID.

The [Office toolbox](modal-template/README.md#office-toolbox) includes Word authoring and document composition, editable slides and charts, worksheet editing and recalculation, and conversions from legacy Office and OpenDocument formats. Its `office-files export-pdf` command removes the exporter’s information dictionary and XMP metadata from the new PDF.

Default `python` and `python3` scripts can use Pillow, Requests, NumPy, pandas, Matplotlib, Beautiful Soup, and PyYAML without setup. Their versions and dependencies are pinned in the image and exercised by the live toolbox contract.

`MODAL_REQUEST_TIMEOUT_MS` covers short control requests. `TELEGRAM_FILE_RESTORE_TIMEOUT_MS` covers Telegram restoration and large file transfers. `BASH_TIMEOUT_MS` defaults to two minutes for sandbox commands.

## Files and retrieval

- Original Telegram uploads, website uploads and generated files are saved in `FILE_STORAGE_PATH` (default `./data/files`). Each filename is the file UUID; display names stay in the database. Writes are atomic and downloads verify byte size and SHA-256. Back up this folder alongside the database, including when using PostgreSQL.
- `materialize_chat_files` restores explicitly selected, visible files from either frontend into `/home/user/telegram-files` for sandbox work.
- Agent-created files retain local bytes before they enter the outgoing queue. Final delivery verifies and repairs that copy before publishing the attachment. Reused gallery images and recommendation thumbnails are also retained before the visual response is published. Downloading these files does not require a running sandbox.
- TXT/CSV files up to 256 KiB are placed inline or split into searchable chunks. CSV indexing is limited to 10,000 records, 2,048 columns, 50,000 cells, and 64 KiB per record, and parses each file once. Larger or more complex files retain their original source for sandbox inspection. A CSV that cannot be parsed, for example because of an unclosed quote, is still accepted and kept byte for byte as a source, so the assistant can inspect or repair it; other attachments in the same message are unaffected. DOCX, PPTX, XLSX and PDF uploads also retain their original source and are inspected in the sandbox with the document tools. A photo card contains a file reference and the current filename. The original caption stays with the message. The assistant can reload an earlier photo with `load_message`.
- Website attachments default to 50 MiB per file. Created files and Telegram document sends have a 50 MiB limit. Telegram-only downloads and audio transcription retain their separate 20 MiB limits. One answer can attach at most 25 created files.

Existing Telegram-only attachments and legacy database upload blobs are cached locally when read. New uploads are downloaded eagerly; no file extension is blocked. Keep the local storage folder accessible to every app instance using the same database.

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

The bot stores one opaque Browser Use profile per Telegram user. Cookies and browser storage follow the user across threads. Tabs and element references remain private to the thread that created them.

Browser creation passes no custom proxy, sets `proxyCountryCode` to `null`, and disables recordings. Unexpected provider-reported proxy use or cost is logged without disabling subsequent sessions. The runtime never uses Telegram IDs, usernames, or names as provider profile IDs.

`browser_open` accepts 5 to 240 minutes for a new session. `browser_extend_session` replaces the active session with a longer one, using the same profile and restoring owned URLs, scroll positions, and tab IDs. Form values and other transient JavaScript state do not survive that replacement. `browser_close_session` stops billing and saves profile state.

Browser screenshots normally go to Telegram as photos. Browser downloads bypass the sandbox and honor the request's tab ownership and file-size limits. A download may be unavailable when more than one tab downloads a file with the same name.

Keep the Browser Use key in `.env`. Client errors redact it.

## Provider controls

Run `bun run live:codex-tools-check` with Codex credentials to verify encrypted-checkpoint recall after reopening a temporary session, metadata updates, and a second compaction followed by forked recall. This check sends no Telegram messages and starts no sandbox.

## Permanent memory

The bot includes a native TypeScript port of [OptMem](https://github.com/VictorTaelin/OptMem/tree/1fb164cf39028047781f72ac3bb1e5a691c1dcb0). Each Telegram user has one permanent memory shared across their threads, forks, model changes, and conversation compactions. Other users have separate stores. The main agent records facts with `memo note`, supplies summaries through `memo nap`, and reads its memory with `wake`, `recall`, and `zoom`. Helpers do not receive the memory tool. Existing thread-history search remains available.

Notes and summaries are stored in the application database selected by `DB_URL`, with support for SQLite and PostgreSQL. One global set of `OPTMEM_*` environment settings applies to everyone, using the original OptMem defaults when unset. Users can enable or disable their own memory with `/memory on` or `/memory off`, and browse saved notes with `/memory view`. The admin website also offers **Memories for this person** after selecting a user. Both views show dated notes, oldest first, with pagination and remain available when memory is disabled. Disabling keeps saved notes. Memory runs on the bot host, independently of sandbox execution, with no Python process or background summarizer.

With memory enabled, the host runs the same `memo wake` command before the first model request at startup and after compaction. The model gets the command output, including page cursors and pending `nap` work. OptMem's configured limits govern pagination. The startup output is temporary and excluded from checkpoints. Deletion invalidates the cached output. Disabling memory removes the tool and the temporary output. Earlier messages and explicit tool results remain in the conversation history.

`forget` drops the summaries for rebuilding and retains the original notes. To inspect or import notes for an existing Telegram user, run the operator CLI with the bot's `DB_URL`.

```sh
bun run memo --user 123456 wake
bun run memo --user 123456 import ./dated-memories.txt
bun run memo --user 123456 config
```

Imports take UTF-8 lines in `YYYY-MM-DD text` format. Back up the application database for notes and preferences, and back up the Pi session directory for conversation state.

## Conversation state and caching

The bot keeps one Pi session ID per conversation across process restarts and provider switches. A fork starts a separate session. Changes to the time, title and file inventory are appended as context updates. On compatible Codex models, newly discovered tools are declared where they become available. GPT-6.2 and newer receive standing instructions at the start of the input. Changed permissions, removed or revised tools, attachment selection and compaction can still change the prefix.

Before the next request, Pi limits ordinary tool text to 32,000 UTF-8 bytes per result and shares a 96,000-byte target across parallel results. Small items keep their text. Long extractions retain excerpts from each page where space permits. The limit leaves image blocks, pinned skill instructions, memory operations, validation and delivery receipts intact. Scripts can still process the full structured results.

The bot shortens reviewed Office previews and other large tool results in batches to preserve the prompt between tool calls. The model keeps page references, validation status, pending pages and all failures. The original results and usage remain in the session history. When results are shortened, the worker logs counts and estimated token changes by tool, without arguments or contents. If reviews fall behind or context runs low, older images can be omitted and requested again.

By default Pi starts automatic compaction above 120,000 context tokens. `MODEL_CONTEXT_TOKENS` sets the total window, including the compaction reserve. The default window is 136,384 with Pi's standard 16,384-token reserve. An explicit window or reserve override changes the threshold.

Automatic recovery and `/compact` try a single native Codex checkpoint first, even during an inference cooldown. It does not clear an existing cooldown. A server rejection, timeout or invalid checkpoint falls back to Pi's text summarizer through the provider router. Cancelling stops both paths. Without Codex credentials or with `CODEX_SERVER_COMPACTION=false`, Pi handles compaction directly.

Only the matching Codex model can use the encrypted checkpoint. For OpenRouter and model changes, the bot retains Pi's recent message window and up to 16,000 UTF-8 bytes of earlier conversation excerpts, bounded to 4,000 bytes per message. These excerpts are incomplete. Earlier messages remain available through `search_thread` and `load_message`. Successful native compaction requires no separate summary request.

On a reused Codex WebSocket, Pi can send just the new input when the prefix matches. If the continuation has expired, Pi can resend the full context. A session ID or a short WebSocket request alone does not establish a billable cache hit. The dashboard includes cache reads and writes in the token total.

An idle runtime checks the saved session pointer and file revision before reuse. For large transcripts the bot verifies local appends against the entire file in chunks. A changed transcript from another worker is reloaded. If an established session is missing, unreadable, has the wrong ID or has lost its last recorded message, the bot keeps the original pointer and fails the turn. Restore the matching session file before retrying. Attachment bytes loaded for model context are cached only for the current turn.

The router can retry a request through OpenRouter only before model output begins. Codex authentication and quota failures pause ordinary inference and media requests. Temporary failures have separate cooldowns for main inference, helpers, images, audio and video, with one recovery probe per cooldown.

Agent turns have no tool-call, model-cycle, repeated-failure, or total-duration limit by default. Set `PI_MAX_TOOL_CALLS`, `PI_MAX_MODEL_CYCLES`, `PI_MAX_CONSECUTIVE_TOOL_FAILURES`, `PI_MAX_IDENTICAL_TOOL_FAILURES`, or `PI_TURN_TIMEOUT_MS` to a positive integer to enable that limit; `0` disables it. Counts include nested codemode calls. `/stop` cancels an active turn even when these limits are disabled. Each provider request, including its streamed response, has a separate 15-minute deadline controlled by the positive integer `PI_REQUEST_TIMEOUT_MS` in milliseconds. Individual tool and network request timeouts remain separately configurable.

Run `bun run live:pi-tools-check` to verify parallel research, specialist discovery, and final completion with the configured provider. Set `PI_SMOKE_FORCE_OPENROUTER=1` to check fallback. The command uses a disposable session and database, sends nothing to Telegram, and reports the initial tool declaration size against declaring every bot tool.

## Telegram commands

- `/lang`: change language
- `/timezone`: set the timezone
- `/stream`: toggle live previews
- `/stop`: cancel the active Pi turn
- `/fork`: branch the current Pi session into a Telegram topic
- `/compact` requests a Codex checkpoint with Pi as fallback
- `/help`: show command help

## Verification

Run the local checks before deploying:

```bash
bun run typecheck
bun run test
bun run build
```

Use `bun run test` to run the Vitest suite under Bun. `bun test` invokes Bun's separate test runner. The toolbox contract tests also need Node.js 24 to exercise the scripts that run inside the sandbox.

Provider checks require live credentials:

```bash
bun run live:pi-check
bun run live:pi-fallback
```

`bun run live:pi-image-intent-check` checks the model's first action for retrieval, synthesis and animation requests using the current prompts and tool schemas. Animation requests must read the entire FFrames skill before Bash, including any continuation pages. Other requests must skip that skill. The check allows memory startup, skill reads and tool discovery, then intercepts the first action, including research calls inside codemode. It makes live model calls without generating images, creating sandboxes or sending Telegram messages. It does not check later tool choices or finished deliverables.

`bun scripts/live-pi-presentation-check.ts` exercises a plain Russian request for a Tokyo presentation, without adding instructions about imagery or tools. It saves the PPTX, PDF, rendered slides, and trace to a temporary directory (or `PRESENTATION_OUTPUT_DIR`), checks substantial imagery on at least two slides, and verifies delivery approval without a technical caption. This live check uses the configured model, search, and sandbox accounts and sends no Telegram messages. Review its rendered slides separately; image counts do not measure design quality.

Modal and Browser Use each have an opt-in live check. They consume provider resources.

```bash
bun run modal:check --live
bun run live:browser-use-check
```

## Harness benchmark

The CAD benchmark uses real inference and Modal VMs with mocked Telegram delivery.

```bash
bun scripts/benchmark-harness.ts --provider codex --runs 3 --out data/benchmark-codex.jsonl
bun scripts/benchmark-harness.ts --provider openrouter --runs 3 --out data/benchmark-openrouter.jsonl
```

Use `--repo /path/to/checkout` to measure another Modal-compatible checkout with its dependencies installed. The benchmark uses the configured `MODAL_IMAGE_ID` and a temporary SQLite database and Pi directory. Each cold run starts with a new VM and volume. The warm run keeps that VM, clears the workspace and starts with a fresh session, chat history and memory. The driver rejects a pair if the VM, provider, model or reasoning level changes or if a turn fails to deliver the required files. It records reported cache reads and writes separately. It cannot reset provider caches. The benchmark removes its own VMs, volumes and temporary sessions afterward. These live API calls use the configured accounts.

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

Website messages are echoed by the bot in the linked Telegram topic as plain text after a globe icon. Telegram link previews are disabled for these copies. Bot responses reply to that echoed message, including file replies. Every message the bot sends to Telegram is silent, so neither echoes nor replies make a notification sound. Website turns use one static Telegram “Thinking…” message, edited into the final answer, while the website shows each reply's reasoning and tool calls as one chronological, collapsible chain with friendly English, Russian or Ukrainian names. While a reply generates, the collapsed chain shows the current step and elapsed time; finished replies show how long they took (for example, “Worked for 32s”). The website uses the same chain during generation and after completion. Both frontends show the same saved replies. A deleted Telegram topic uses the existing titled-message fallback, and a rejected echo is marked in the web transcript without preventing the assistant from answering there.

To dictate in a new or open chat, select the microphone, allow access, then select the checkmark to transcribe or **×** to discard. A spinner in the message field shows when transcription is in progress. Each transcript goes into the draft at the cursor, replacing any selected text. You can edit it before sending. The recording goes to the same OpenRouter transcription service used for Telegram voice messages. Speech recognition uses automatic language detection independently of the interface language. The website keeps it in memory only and never attaches it to the message or shares it with the chat model. Dictation requires a browser with microphone recording support and accepts up to 20 MiB or the configured website file limit, whichever is smaller.

Drop files anywhere in a new or open chat to add them to the draft. Attachments accept every file format, including archives, videos, legacy Office documents, executables, and files without extensions. Unknown or binary formats are stored unchanged and made available to the sandbox; supported text and media keep their richer handling. Uploads allow at most 10 files per message. `WEB_FILE_MAX_BYTES` sets the per-file website upload and download limit in bytes (50 MiB by default). For 200 MiB per file, set `WEB_FILE_MAX_BYTES=209715200` and restart the application. A full batch then allows 2,000 MiB plus multipart overhead. Files over 50 MiB stay available on the website and in the sandbox and are skipped when mirroring to Telegram. The assistant can resize oversized images in the sandbox for inspection or editing. Each user can have one upload being accepted at a time, and at most three users can upload at once; text-only messages never wait for these upload slots. Multipart uploads stream into private temporary files and are ingested one at a time; temporary files are removed on completion, rejection or cancellation. A reverse proxy may impose a lower total request limit. Telegram videos, round video notes and animations are accepted too. A durable local copy remains available when Telegram mirroring fails, and uploads only become visible to the bot after their message is accepted.

Blue dots indicate unread assistant replies. Read status is shared across website sessions and advances when the latest response is visible in a focused tab or the user interacts with the thread in Telegram. The [Telegram Bot API](https://core.telegram.org/bots/api) does not expose passive read receipts for ordinary bot chats or let bots clear the user's native unread badge.

[OpenUI](https://www.openui.com/) is available when the latest request comes from the website, including in conversations created in Telegram. A correction sent during generation updates the available interface while the existing delivery continues. Switching clients preserves the same conversation history. The assistant uses a trusted Kumo component library through `finish_response.openui`: connected causal flows with emphasized failure points, key-value panels, thumbnail recommendation rows with verified source links, photo galleries, charts and comparison tables. Guidance favors visuals that explain relationships or help a choice, and avoids merely repeating prose as a numbered list. Verified map links are supported; embedded maps are not. Its instructions use the OpenUI SDK prompt generator with the same validated component schemas. Pictures reference authenticated chat files; generated UI cannot fetch arbitrary image URLs. Source links accept HTTPS pages only and open without referrer information. Images actually rendered in a gallery or recommendation row replace their separate attachment rows; the visual keeps its own named download control. Unrepresented files and failed visual renders keep their ordinary attachments. Images load when first visible, share a three-request queue, and retry temporary busy responses automatically. Loaded images are cached in memory for the verified browser session (32 MiB of idle blobs, with displayed blobs retained until released); logout revokes the cache. Buttons submit ordinary chat messages. Website tool details separately show expandable arguments, results, status, and code; Telegram keeps its existing concise tool summaries. Generated UI labels follow the answer language, independently of website settings; new responses save that language and older responses infer it from their prose. For web requests, text supplies the narrative while visuals carry structured detail without a duplicate prose list. Telegram keeps the text and important files with a localized placeholder linking to the website visualization. The UI is rendered after completion, and invalid payloads are suppressed while the accompanying text remains readable. Telegram requests receive text and attachment replies. When someone asks for an interactive message there, the assistant suggests continuing the conversation on the website. It asks before substituting a standalone HTML file.

`BOT_TOKEN` remains the bot's API credential; it is not an OAuth client secret and no secret is derived from it. All three OAuth settings are required together. `WEB_PUBLIC_URL` must be the canonical HTTPS origin, without a path or query (explicit loopback HTTP is supported for local setup). The user must already have started this bot in Telegram. Membership comes from the database allowlist managed on the admin page. Login uses authorization code with S256 PKCE, a browser-bound single-use state, nonce, and verified Telegram signatures, issuer, audience, expiry, and numeric `id` claim. Username and OIDC `sub` never authorize access.

User login creates a persistent HttpOnly, SameSite=Lax cookie, Secure over HTTPS. Sessions are stored as token hashes in the application database without an automatic timeout and survive app restarts. Authenticated requests renew the browser cookie for 400 days. Signing in on another device keeps existing devices signed in. Logout revokes the current session immediately; removing a member's access revokes their sessions. Pending logins expire after ten minutes and are cleared on restart. The same session opens `/admin` only for accounts in `WEB_ADMIN_USER_IDS`; other accounts receive 403 from every admin API. The API always derives identity from the session and checks thread ownership before history, mutations, or downloads.

The first upgrade from in-memory website sessions requires users to sign in once. Later restarts preserve those sessions. Back up the application database to preserve sign-ins alongside conversations.

Behind a reverse proxy, set `WEB_TRUSTED_PROXY_IPS` to the comma-separated exact IP addresses of your trusted proxy hops (for example, `127.0.0.1,::1` for a local proxy). The proxy must overwrite `X-Forwarded-For` with the real client address or append the actual connecting peer. OAuth rate limits then use the first untrusted hop, walking from the socket toward the client. Forwarded headers from other peers are ignored. Without this setting, clients behind a proxy share its OAuth rate limits. CIDRs and hostnames are not accepted.

Every authenticated chat request, including downloads and logout, requires `X-Chat-User` matching the signed-in Telegram ID returned by the public session endpoint. This is an account assertion, never authentication: a tab left open for another account receives 401 before reading or changing the current account's data. Every user API write also requires `X-Chat-Request: 1`. Browser Origin and Sec-Fetch-Site must identify the same origin; CORS is not enabled. Download `GET /api/chat/threads/:threadId/files/:fileId?mode=download` uses the existing bounded resolver. Starting a sandbox for a download requires a POST with `mode=download&sandbox=start` and `X-Conversation-Sandbox-Consent: start`. OAuth starts and API requests are rate-limited; oversized or slow bodies are rejected.

Web uploads have a durable storage budget of 5 GiB per user by default. Existing uploads and concurrent reservations count toward this limit, including after restarts. `WEB_UPLOAD_USER_MAX_BYTES` configures the per-user budget. `WEB_UPLOAD_MIN_FREE_BYTES` keeps 512 MiB free on temporary and persistent upload volumes by default; uploads fail before writing when space is low. These limits do not automatically delete accepted files. A website upload that dies before its message is accepted, for example when the process is killed, is recorded durably (including its private temporary directory) under a five-minute lease that live requests keep renewing. After the lease expires, startup, a periodic task and later uploads reclaim the invisible file, its bytes and its quota, never touching accepted or shared attachments; removals that fail are kept and retried. Only artifacts that were recorded are removed, by file UUID or generated directory name and only on the storage volume that recorded them (`FILE_STORAGE_PATH` holds an `.upload-instance` marker). Private upload spool directories live under the host's temporary root, so their records are owned by that volume plus the host and temporary root: a process with a different temporary root never touches or forgets them, and records left by a host whose temporary storage no longer exists stay in the database until that root is back. Reclamation also fences what it removes, so a request that was merely paused cannot publish afterwards: a reclaimed stored file is replaced by an empty directory at its UUID path (linking, renaming or writing onto it fails) and a reclaimed spool path by a zero-byte file (neither `mkdir` nor creating files under it succeeds). Fences are permanent, tiny and never in the way because names are random; stranded staging copies of fenced files are swept at startup. Leftovers from before this tracking existed are not guessed at and must be cleaned manually. Attachment downloads allow one outstanding request per user, three active users globally, and at most 24 distinct users waiting in FIFO order. Cancellation and timeouts release waiting and active slots.

Run `bun install --frozen-lockfile`, `bun run build`, then `bun run start`. Both modes use Bun 1.4.4, pinned in `package.json`. The website defaults to disabled and opens no listener in that mode.

`bun run dev` watches the backend and enables Bun's HTML development server when `WEB_ENABLED=true`. React and Tailwind edits update the browser through HMR, preserving React state without a separate frontend build. Use this mode for local development: Bun serves source maps and development diagnostics. API responses and attachments retain the production privacy and consent checks.

Open the chat over HTTPS and use the browser’s install or Add to Home Screen action. The installed app launches at `/chat/`. After the first cache fill, its interface opens offline and checks the session again when the connection returns. Sign-in and conversations require a connection. Interrupted text sends can be retried after a reload in the same window once the account is verified. A notice appears when an update is ready. The update takes over once all chat windows using the previous version close.

Ordinary browser tabs at `/` and `/admin` reuse fingerprinted scripts, styles and images through the HTTP cache. On return visits, unchanged pages can revalidate with a small `304` response. Profile photos and attachment downloads use the browser’s private HTTP cache and revalidate access before reuse. The admin viewer stays outside the installed app.

Point a reverse proxy hostname at port `3000`, or your configured `WEB_PORT`, with the website at `/`. Terminate HTTPS at the proxy, preserve the original `Host`, and set `X-Forwarded-Proto: https`. `/admin` signs in with Telegram and returns to the dashboard afterward. Conversation APIs, usage reports, file downloads, and Codex controls all require a Telegram session for an account in `WEB_ADMIN_USER_IDS`. Signing out of the chat ends admin access too; restarting the app preserves signed-in sessions. To revoke an admin, remove their ID and restart the app.

Persist the existing bot data volume as before; there is no separate website database. Allow GET, HEAD, POST, PATCH, and DELETE through the proxy. PATCH updates user settings. Admin mutations keep their separate `X-Admin-Request: 1` contract.

While the admin dashboard is visible, it checks the local Codex status every 15 seconds. A banner links to sign-in when credentials are missing, malformed, or rejected. The bot detects remote revocation when a request or token refresh fails. A successful Codex request or a new login clears the rejection.

Open **Codex connection** to check saved credentials and start or cancel a headless login. The page shows a one-time code and an OpenAI verification link, then confirms when the bot has connected. Existing credentials remain in use until a new login succeeds. Persist the credential directory and keep it writable so login and refresh survive restarts. For Dokploy, set `PI_CODING_AGENT_DIR=/app/data/pi` so website logins are saved on the data volume. No Codex CLI installation is needed for website login.

Users appear by most recent activity. The browser uses saved usernames and names, with Telegram IDs as a fallback. Search accepts names, usernames, and IDs. The bot itself is excluded, including old records accidentally saved for it. Threads include archived conversations and inherited messages up to each fork point. The latest 50 messages open first; use **Load older** for earlier history. Visible lists and messages refresh every 10 seconds while the tab is active.

Open **Usage** for model and conversation totals over 7, 30, 90 days, or all time. Daily graphs use UTC and cover up to 365 days. Reports refresh every 30 seconds while visible. Each model row shows tokens and estimated USD cost. Fast requests appear as a separate variant of the model. Replies with no usage records have no usage line.

The conversation header shows all-time totals. Expand **Details** to see the models used. Each reply includes the tools that helped produce it. Inherited messages keep their usage in the original conversation. The thread list and conversation header show when a response is queued, generating, sending, or stopping. Active conversations refresh every three seconds and inactive conversations every ten seconds.

New replies indicate whether the bot started a Modal VM, reused one, or worked without one. Conversations, profiles and usage reports sum starts and active time. Active time measures sandbox operations during inference, including workspace setup and file sync. It excludes provisioning, queueing, idle time and browser downloads. Chats can use the same VM concurrently, so the sum measures work across chats and can differ from billed uptime. Older replies have no VM data.

**Refresh usage** reloads the selected report. **Refresh prices** downloads the latest LiteLLM rates for all chats, including archived ones. Saved usage and provider-reported costs stay unchanged.

When Codex reports a cost, the bot uses it directly. Otherwise, estimates follow [ccusage's token calculation method](https://ccusage.com/guide/cost-modes), multiplying each token category by its current [LiteLLM rate](https://github.com/BerriAI/litellm/blob/main/model_prices_and_context_window.json). The server downloads the public catalog on demand, caches it for 24 hours, keeps the last successful catalog during outages, and retries failures after five minutes. No conversation data is sent to the pricing source. Each call uses its own model, context size, cache lifetime and delivered service tier. If the provider omits the tier, the bot uses the requested tier. Reasoning tokens count once as output. Saved nonzero model costs provide a fallback when a rate is unavailable, including for unattributed calls. Older saved turn totals use their recorded model and standard rates. Totals include only available data.

Codex sometimes reports zero cache writes even when later requests reuse the prompt. For GPT-5.6 and newer, the bot estimates missing or zero writes using [OpenAI's implicit caching rules](https://developers.openai.com/api/docs/guides/prompt-caching/). It saves a digest of the eligible prefix in the Pi session and compares the next request in the same session before WebSocket shortening. The estimate requires at least 1,024 eligible tokens and uses a 30-minute window that refreshes on reuse. The bot excludes trailing tool declarations after the last eligible result and, starting with GPT-6.2, top-level instructions. It estimates the size of this uncached text at four characters per token.

**Usage** counts the matching prefix as reads and newly cacheable tokens as writes. For older calls without a digest, it uses nearby calls on the same model in the same thread. A later read can indicate a write, and reads on both sides of a gap can suggest missed reuse. The estimate preserves the recorded counters and total token count. A match cannot prove a cache hit. Inferred reads can lower the estimate, while writes can raise it. OpenRouter keeps its reported counts.

The estimates show API-equivalent costs and may differ from subscription charges. They include recorded model tokens for compaction, branch summaries and tools. They exclude separate fees for image generation, transcription, speech synthesis, sandboxes, search and other tools. Historical estimates can change with current rates. Usage is saved after inference even when cancellation or delivery failure follows. Abrupt process loss can still leave a turn untracked.

Use the sun/moon button to switch between light and dark themes. The initial theme follows your system setting; an explicit choice is saved in your browser. Image attachments reserve preview space while loading. Expand **Image details** to see the saved description, filename, size, format, and loaded dimensions.

Attachments up to 5 MiB load into the page automatically with at most three concurrent downloads. In both chat and the admin viewer, multiple images attached to one message share a gallery with thumbnails, arrow keys, and a download for the selected image. Plain text has a preview. Audio and video play inline without autoplay. Saved speech appears under **Transcription**. For larger or unknown-size media, choose **Download** to save the original directly or open the preview separately. The player uses the original aspect ratio. If the browser cannot play the format or decode the video track, only **Download** is available. It always saves the original file. `WEB_AUTOLOAD_MAX_BYTES=0` disables automatic loading. Downloads respect `WEB_FILE_MAX_BYTES`. Telegram cloud sources have a separate 20 MiB download cap. Files whose Telegram or sandbox sources are unavailable show a retry action. The browser tries Telegram and other non-sandbox copies before the workspace. If a workspace file needs a connection, the page asks before starting a VM. A sandbox opened solely for retrieval closes after success, failure or cancellation. An existing VM serving other work stays available. Browsing never starts an AI turn. HTML and SVG attachments are downloads, and external Markdown images are not fetched.

For a local preview with synthetic conversations and files, run `bun test/web/http-smoke.ts --preview --web-dev`, then open `http://127.0.0.1:3005/admin` and sign in with `preview-admin-token`. The preview simulates Codex login with `DEMO-CODE` and completes after 30 seconds; do not enter that code on OpenAI. To preview production assets, run `bun run build:web` and omit `--web-dev`. This uses an in-memory database and does not contact Telegram or the sandbox provider. `bun run test` includes real Bun route and HTTP lifecycle tests.

To preview the user chat with synthetic data, run `bun run build:web`, then `bun test/web/chat-preview.ts`, and open `http://127.0.0.1:3006`. This fixture provides a signed-in demo account, OpenUI replies, uploads, and settings without real Telegram login or model calls.

For browser interaction checks, install Chromium once with `bun node_modules/playwright-core/cli.js install --with-deps chromium`, then run `bun run build:web && bun run test:web:browser`. The admin checks cover rejected-token retry, mobile input sizing, chart label readability, and keyboard day selection. The chat checks use the real application bundle with controlled API responses to cover live drafts, sign-out races, account switching, and delayed send/create/fork callbacks. CI runs both after the production build. Run `bun test/web/chat-browser-smoke.ts` to check Bun's development bundle too.

### Passkeys

After signing in with Telegram, each account is offered a passkey once, on its first visit to the chat's home or a conversation, or to `/admin`, from a browser that supports WebAuthn. Any authenticator can answer: Touch ID, Windows Hello, a phone, a password manager or a security key. The server records the offer as soon as one browser shows it, so ignoring it, reloading, other tabs and other devices do not ask again. **Settings → Sign-in** lists the account's passkeys and adds more, including security keys, renames them, and removes them; on `/admin`, the **Sign-in** section does the same, so configured admins who never used the bot can add passkeys too without gaining chat access. The sign-in page and `/admin` then offer **Sign in with a passkey** next to Telegram, which keeps working.

Passkeys belong to `WEB_PUBLIC_URL`: its hostname is the WebAuthn relying party ID and its origin is the only one accepted, so open the website at that address. They need an HTTPS domain, or `http://localhost` for local setup; with an IP address or other plain-HTTP origin the passkey options are hidden. The server verifies every registration and sign-in with [SimpleWebAuthn](https://simplewebauthn.dev): single-use five-minute challenges, origin, RP ID hash, user presence, signature, and signature counter. Discoverable credentials carry a random user handle instead of the Telegram ID. A passkey sign-in applies the same allowlist and `/start` rules as Telegram and creates the same session. Removing a passkey asks supporting browsers to drop it from the password manager (WebAuthn Signal API). The first start of this version adds the `web_passkey_accounts` and `web_passkeys` tables.

`bun test/web/passkey-browser-smoke.ts` runs enrollment, Settings management, passkey sign-in, removal, and an admin without a bot profile in Chromium against the real website and database, with Chrome's virtual WebAuthn authenticator standing in for the device. Add `--production` to test `dist/web`, and set `PLAYWRIGHT_CHROMIUM_EXECUTABLE` to use an installed Chromium.
