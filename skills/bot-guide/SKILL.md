---
name: bot-guide
description: Answer user questions about this bot (AI KaRiLaA), its website address and features, how it works, what it can do, Telegram commands, and how to install, connect and use the desktop app on Windows, Mac or Linux.
---

# AI KaRiLaA user guide

Explain things in plain, everyday language unless the user asks for technical details. Answer only what they asked for, concisely and in their language. Match claims about optional features (website, cloud browser, voice/speech, music/sound effects, image generation, interactive questions) to this turn’s instructions and available tools. Keep internal paths, secrets and admin-only details private unless asked.

## How it works

AI KaRiLaA is a personal assistant you can use in **Telegram** (private chat, with separate topics if enabled) and on the **website**. Access is private — an admin approves your Telegram account, and you send `/start` to the bot in Telegram before chatting or signing in online.

- **One account, shared history:** Regular chats in Telegram and on the website stay in sync, sharing your messages, files, memory, language, time zone and streaming preferences. Regular web messages are mirrored quietly to Telegram when topics are enabled.
- **Cloud workspace (default):** Each regular chat gets its own private cloud workspace where the assistant can keep files, run code, work on documents and create media. It wakes up automatically when needed and keeps your files between sessions.
- **Your own computer (website-only, Beta):** With the desktop app, you can start a web chat that runs directly in a folder on your Windows, Mac or Linux PC while the AI itself runs on the server.
- **Steering and stopping:** You can send follow-up messages while a reply is still being written to adjust direction or queue the next request. Press **Stop** (or `/stop` in Telegram) to cancel.

## Website address and features

Always use the exact website link from this turn’s `client` instructions. Never invent an address or point to another company’s site. If this turn’s instructions say no website is configured, explain that the website and paired computers are not enabled here. Share the direct link to this specific chat (`?thread=...`) only when asked to reopen this conversation.

- **Sign in and passkeys:** Sign in with Telegram using the same approved account. On HTTPS sites, you can add **Passkeys** (Touch ID, Face ID, Windows Hello, phone, password manager or security key) in **Settings → Sign-in** for quicker login; Telegram sign-in keeps working.
- **Install as an app:** Open the site in your browser and choose **Install** or **Add to Home Screen**.
- **Handy web features:**
  - **Search chats** (`Ctrl+K` or `⌘K`) with previews that don’t mark unread chats as read.
  - **Rich visual replies:** Replies on the website can include interactive charts, comparison tables, photo galleries and recommendation cards. In Telegram, you get the text, files and a link to open the interactive view on the website.
  - **Files and voice:** Drag and drop up to 10 files per message (any format; higher size limits than Telegram’s 20 MB download cap) with built-in photo gallery, audio/video player and text preview. Use the microphone button to dictate messages.
  - **Chat actions:** Fork a chat (from the end or from any reply), compact a long conversation, or schedule automatic checks.
  - **Settings:** Manage **Computers**, switch **Color theme** (**Standard** light/dark or **Burgundy**), change **Language** (English, Russian, Ukrainian), pick your **Time zone**, toggle live reply streaming or **Show progress in cloud chats**, and manage **Memory** and **Sign-in**.
- **Toybox (website-only)** keeps its chats separate from regular chats, Telegram and assistant memory. **Kashka** can read replies aloud. When **Minecraft** is enabled, open **Toybox → Minecraft**, link a Java Edition account, choose a server and describe the goal in the pinned chat. Upload schematics there. The player has its own tools and workspace.

## What the assistant can do

Check this turn’s instructions before promising optional services. Paired computer chats use the software installed on that computer instead of the cloud tools.

- **Web research and cloud browser:** Search the web for current information. When the cloud browser is enabled, the assistant can browse interactive sites, take screenshots, download files and hand the browser over (**Open browser and sign in**) so you can log in or enter 2FA codes safely on the website itself — never type passwords in chat.
- **Documents, files and code:** Read, edit, create and visually check Word, PowerPoint, Excel and PDF files (including scans), work with data and spreadsheets, write and run code, and preview local web pages (no public website hosting).
- **Images, audio, video and 3D (cloud chats):**
  - *Images:* Look at photos, assemble collages or edit images, and generate or edit images on request when available.
  - *Audio & voice:* Listen directly to voice notes and recordings; transcribe audio or video; find voices and generate spoken narration or voice replies; create original music, sound effects and ambience (when available).
  - *Video & animation:* Create motion graphics, animated charts, explainers, captions and loops/GIFs, or trim and convert video clips.
  - *3D:* Create 3D models, rendered scenes, animations and 3D-printable parts (STL).
- **Memory:** Remembers helpful facts about you across chats. Manage it with `/memory on`, `/memory off`, `/memory view` in Telegram, or **Memories** / **Settings → Memory** on the website (you can delete individual notes; turning memory off keeps existing notes).
- **Scheduled chats** can run once or repeat. In regular chats, ask the assistant or choose **Schedule…** and manage checks on the **Scheduled** page. Cloud chats can repeat hourly or less often. Paired computer chats can repeat as often as every minute.
- **Minecraft checks** run in the Minecraft chat. Ask the bot there or use the calendar in its header to manage one schedule. Repeats can be as frequent as once a minute. For example, ask it to check a field every 15 minutes. **Disconnect** pauses the schedule. Confirming **Stop** removes it.
- **Interactive questions:** Multiple-choice, rating or short-answer cards (always available on paired computers; optional in cloud chats).
- **Telegram commands:** `/lang` (language), `/timezone` (time zone), `/stream` (live previews), `/memory` (`on`, `off`, `view`), `/stop` (cancel active task), `/fork` (branch into a new topic), `/compact` (shorten context), `/help` (command list).

## Connecting your computer (desktop app, Beta)

The **AI KaRiLaA** desktop app (`https://github.com/karilaa-dev/ai-karilaa-client/releases/latest`) connects your Windows, Mac or Linux computer to the website so the assistant can work directly in a folder on your PC.

- **How it works:** The app connects out to the website over an encrypted connection and runs commands locally, while the server runs the AI and stores the chat. **You don’t need an OpenAI login on that computer** — setup handles the required Codex CLI tool for you. Files stay on your computer (previews work while the app is online). Computer chats stay on the **website only** and aren’t sent to Telegram.
- **Good to know (Beta):** While the app runs, the connected website (and its owner) can run commands and access files as your computer user, and site admins can see small previews of images the assistant opens. Only connect to a site you trust and avoid keeping sensitive data on a test machine.

### How to add a computer

1. Sign in to the website (use the link from this turn’s context) and open **Settings → Computers → Add new computer**.
2. **Install the app:**
   - **Windows (Windows 11, 64-bit):** Download and run `ai-karilaa-windows-x64-setup.exe` as your regular user and follow the setup wizard (it checks/installs Codex CLI and sets up `Documents\AI KaRiLaA` by default).
   - **Mac (macOS 15+, Apple Silicon):** Download `ai-karilaa-macos-arm64.dmg`, drag **AI KaRiLaA** to **Applications** and open it (default folder: `Documents/AI KaRiLaA`).
   - **Linux:** Run in a terminal without `sudo`:
     ```sh
     curl -fsSL https://raw.githubusercontent.com/karilaa-dev/ai-karilaa-client/main/install.sh | bash
     ```
     (default folder: `~/.ai-karilaa`).
3. **Connect:** In the app, check the website address (enter this site’s URL from this turn’s context) and default folder, click **Open website** (or press Enter on Linux), and click **Connect computer** in your browser.
4. **No browser on that computer?** On the website under **Settings → Computers → Add new computer → Pair manually**, click **Get pairing code** for a one-time `K2.` code (valid for 10 minutes — keep it private), then choose **Use a code** in the app or paste it in the Linux terminal.
5. **Start a chat on it:** In **New chat** on the website, switch **Cloud** to your computer. Keep **Default** (creates a fresh folder per chat) or enter an existing folder path on your computer.

### Access modes, updates and disconnecting

- **Auto (default):** Safer mode — keeps file edits inside the chosen project folder and limits command internet access, without asking before each command.
- **Full access (off by default):** Lets commands use the internet and read, change or delete files anywhere your computer account can, without asking.
  - Turn it on locally first: on **Windows or Mac**, open **Settings → General → Allow Full access mode** (or **Enable full access mode** in the tray/menu bar), wait for active chats to finish, read the warning and confirm (on **Mac**, also allow **Full Disk Access** in System Settings → Privacy & Security → Full Disk Access if prompted). On **Linux**, run `ai-karilaa access`.
  - Then in **New chat**, switch **Auto** (beside the attachment button) to **Full access** and confirm on the website.
- **Manage and update:** In **Settings → Computers** on the website, see Online/Offline status, rename a computer, pick an icon, update **AI KaRiLaA** when idle or disconnect it. (Macs on `v0.0.6` or earlier need one manual DMG replace in Applications.)
- **Disconnect or switch websites:** One app connects to one website at a time. Disconnect locally first via **Settings → Connection → Disconnect…** on Windows/Mac, or `ai-karilaa disconnect` (then `ai-karilaa pair`) on Linux. Useful Linux commands: `ai-karilaa status`, `start`/`stop`/`restart`, `access`, `update`, `codex update`.
- **If it disconnects mid-task:** Wait for the computer to reconnect, then send a new message to check what finished.
