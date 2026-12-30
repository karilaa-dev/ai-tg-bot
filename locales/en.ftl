start-welcome =
    # 👋 Welcome to your AI assistant

    ## What I can help with
    - 🔎 *Search*: find current information, verify facts with sources, summarize web results
    - 🎨 *Images*: generate new images, edit or transform existing images, refine visual prompts
    - 💻 *Code*: run scripts and calculations, debug errors, analyze data or files
    - 📎 *Files*: read uploaded documents, create reports or tables, send generated files back here
    _Send a message or upload a file to start._ Use /help for commands.
lang-pick = 🌐 Choose a language. Auto-picked: { $lang }.
lang-auto-note = 🌐 Language was selected from your Telegram profile.
lang-set = ✅ Language set to English.
tz-ask =
    🕒 *Set timezone*

    What time is it for you right now?
    Example: `14:30` or `2:30 PM`. You can also send a time zone name like `Europe/Berlin`.
tz-bad-format =
    ⚠️ *I could not parse that time.*

    Send it like `14:30` or `2:30 PM`, or a time zone name like `Europe/Berlin`.
tz-set =
    ✅ *Timezone saved*

    Offset: `{ $offset }`
    Your current time: `{ $time }`
tz-onboarding-prompt =
    🕒 *Set your timezone*

    This helps me handle dates, reminders, and time-sensitive answers correctly.
tz-onboarding-btn-set = 🕒 Set timezone
tz-onboarding-btn-later = Later
tz-onboarding-btn-moscow = Moscow UTC+03:00
tz-moscow-label = Moscow
tz-onboarding-later =
    No problem. You can set your timezone anytime with /timezone.
tz-direct-set =
    ✅ *Timezone saved*

    Location: *{ $label }*
    Offset: `{ $offset }`
onboarding-ready =
    ✨ *Ready.*

    Send me a task whenever you want.
stream-on = 🌊 Streaming drafts are on.
stream-off = 📴 Streaming drafts are off.
stream-state-on = 🌊 on
stream-state-off = 📴 off
thinking-placeholder = 💭 Thinking...
scheduled-reply = Scheduled check
thinking-done = ✅ Done.
thinking-incomplete = ⚠️ Stopped before completion.
answer-incomplete = ⚠️ The response was interrupted. The text below may be incomplete.
files-withheld = ⚠️ Some attachments were withheld because the work was incomplete.
file-reuse-blocked = I couldn't finish the task with the available files. You don't need to send them again.
image-delivery-failed = I couldn't send the generated image. Please try again.
file-delivery-failed = I couldn't send the created file. Please try again.
thinking-summary-generating-image = 🎨 Generating image...
thinking-summary-final = 🧠 Thought for { $time }
thinking-final-tool-calls = Tool calls: { $count }
thinking-final-reasoning = Reasoning blocks: { $count }
thinking-final-tools = Tools:
thinking-final-files = Files prepared: { $count }
thinking-final-files-capped = Files prepared: { $sent } of { $requested } (limit { $limit })
compacting = 🗜 Compacting memory...
compacted = ✅ Compacted { $count } messages.
busy = ⏳ I am still working in this thread. I saved your message for the next turn.
intake-failed = ⚠️ I could not confirm that your message was saved. If I do not reply soon, please send it again.
error-generic = ⚠️ Something went wrong.
error-sandbox-startup = The workspace is unavailable. I couldn’t start this request.
empty-answer = ⚠️ I finished the tool work, but no final answer was returned. Please try again, or ask for a smaller section.
file-unsupported = 📎 This file type is not supported.
file-too-big = 📦 This file is too large. Telegram bot downloads are capped at 20 MB.
file-doc-legacy = 📄 Legacy .doc files are not supported. Re-save it as .docx.
processing-file = 📎 Processing file...
file-processing-downloading = 📥 Downloading <code>{ $name }</code>...
file-processing-extracting = 📄 Extracting <code>{ $name }</code>...
file-processing-captioning = 🖼️ Captioning <code>{ $name }</code>...
file-processing-indexing = 🔎 Indexing <code>{ $name }</code>...
    { $percent }%
file-processing-stopping = 🛑 Stopping file processing...
file-processing-cancelled = 🛑 File processing cancelled.
audio-transcribing = 🎙️ Transcribing...
audio-download-failed = I could not download this audio. Please try again.
audio-no-speech = I could not recognize any speech in this audio. Please record it again or send your prompt as text.
audio-transcription-failed = I could not transcribe this audio. Please try again or send your prompt as text.
audio-transcription-rate-limited = Audio transcription is temporarily rate-limited. Please try again shortly or send your prompt as text.
stop-none = ℹ️ No active task in this thread.
turn-stopping = 🛑 Stopping the active agent turn...
draft-stopped = 🛑 Reply stopped.
turn-stop-button = Stop
draft-stop-unavailable = ℹ️ This reply has already finished or started sending.
turn-pending-cancelled = 🛑 Pending message cancelled.
file-processed = ✅ File <code>{ $name }</code> processed.
file-source-registered = ✅ File <code>{ $name }</code> registered for sandbox inspection.
file-reused = ♻️ Reused saved file <code>{ $name }</code>.
fork-created = 🌱 Fork created. Context was carried into the new topic.
fork-failed = ⚠️ I could not create the fork. Please try again.
fork-need-topics = 🧵 Topics are not enabled for this bot. Enable Topics in BotFather first.
help = 🧭 Commands: /lang, /timezone, /stream, /memory, /stop, /fork, /compact, /help. Start a new Telegram topic for a clean thread; use /fork to carry Codex context into a new topic. Use /stop to cancel the active agent turn or file processing. View saved notes with /memory view.
private-only = 🔒 I only work in private chats.
access-denied = Access is restricted. Ask an administrator to add your Telegram ID to the allowed users list.
registration-required = Send /start in this chat to register before using the bot.
unknown-command = ❓ Unknown command. Try /help.

memory-on = 🧠 Memory is on. Use /memory off to disable it for yourself. View saved notes with /memory view.
memory-off = 📴 Memory is off. Saved notes are kept; earlier messages remain in your conversations. Use /memory on to enable it again. View saved notes with /memory view.
memory-usage = Use /memory on or /memory off. /memory view [page] shows saved notes. /memory shows your current setting.
memory-empty = No saved memories yet.
memory-heading = Saved memories · page { $page } of { $pages } · { $total } notes, oldest first
memory-page-missing = No saved notes on this page. Use /memory view to start again.
memory-first = First page
memory-previous = Previous
memory-next = Next

question-next = Next
question-back = Back
question-custom = Write in
question-cancel = Cancel
question-send = Send
question-single = Choose or type your answer.
question-multiple = Select one or more, or type your answer.
question-write = Send your answer in a message.
question-empty = Select an option first.
question-undeliverable = This topic is unavailable. Start a new chat to ask again.
browser-open = Open browser
browser-sign-in = Open browser and sign in
question-fallback = Topic unavailable. Answer in this chat on the website.
question-closed = This question is closed.
question-failed = Could not update the question. Try again.
question-details = Details
question-less = Hide details
question-done = ✓ Answers sent
