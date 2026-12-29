# AI KaRiLaA desktop client

The website keeps the conversation, Codex App Server and provider sign-in on the server. The client opens an outbound connection and runs commands on your computer using the bundled Codex executor. Command output, files the AI reads and attachments can reach the server. Use a website and account you trust.

## Connect a computer

1. Sign in to the website. In **New chat**, open the workspace picker and choose **Connect a computer**.
2. Install the client for your operating system. In setup enter the HTTPS origin shown by the website, the one-time code, a computer name and a default folder. Use the origin without a page path or query. Only use a code from your own account. The code expires after ten minutes.
3. In the website picker select your online computer. Leave the folder empty for a new subfolder under your default, or enter an existing absolute project path on that computer.
4. Choose **Auto** for commands without individual prompts under the native Codex sandbox. **Full access** lets commands modify files outside the project with your user permissions. Review the warning and wait five seconds before accepting.

The conversation stays attached to that computer and folder. Disconnecting interrupts its work. To remove access, revoke the computer in the website picker. Revoke a device before uninstalling or pairing a replacement.

### Windows and macOS

On Windows, run the per-user installer and leave **Connect this computer** selected. Setup checks the native Windows sandbox. Where Microsoft Execution Containers are unavailable, it can request administrator approval to provision the [legacy Codex sandbox](https://learn.chatgpt.com/docs/windows/windows-sandbox). This creates restricted users and firewall rules. Only setup requests elevation. If the sandbox fails its check, setup stops.

On macOS, drag the app from the disk image into Applications before opening it. Choose a writable folder. macOS may request access again when you select a different protected location later. Login items may need approval in System Settings.

The tray or menu bar icon offers **Auto start**, **Disable Auto mode** and **Close**. Changing Auto availability reconnects the client and interrupts active work. Disabling Auto blocks Auto chats. Full access still requires explicit selection on the website. Use **Close** to disconnect both modes.

### Linux

Extract the Linux package. Open a terminal in its directory and run `./install.sh` as your regular user. It installs into `~/.local/lib/ai-karilaa` and starts a systemd user service at login. No sudo or inbound network port is needed.

```sh
systemctl --user status ai-karilaa.service
systemctl --user stop ai-karilaa.service
systemctl --user start ai-karilaa.service
systemctl --user disable --now ai-karilaa.service
```

To disable Auto, use `systemctl --user edit ai-karilaa.service` to add this override, then restart the user service.

```ini
[Service]
Environment=AI_KARILAA_OPTIONS=--disable-auto
```

If the website revokes pairing, the service stops with exit code 42. Run the installer again to pair with another code.

## Development

The Blood program handles setup, workspace selection, session permissions and reconnection. The Go adapter manages TLS, WebSocket and process I/O. The tray launchers use AppKit on macOS and WinForms on Windows. Each platform invokes the same `ka-client` executable. The one-time code travels over stdin during setup.

Build on the target operating system using [Blood 0.0.26](https://github.com/anomalyco/blood/releases/tag/v0.0.26), its matching standard library and native compiler, and Go 1.26 or later. Blood is pre-alpha and its Windows toolchain is experimental. Run `bun install --frozen-lockfile` at the project root to get the pinned Codex executables for that host. Run the packaging scripts from this directory.

| Target | Additional tools | Command |
| --- | --- | --- |
| Linux x86-64 or ARM64 | Clang and GNU tar | `./scripts/package-linux.sh` |
| macOS 15+ Apple Silicon | Xcode Command Line Tools | `./scripts/package-macos.sh` |
| Windows x64 | PowerShell 7, .NET 10 SDK and Inno Setup 6 with ISCC.exe in PATH | `.\scripts\package-windows.ps1` |

Local packages go into `dist/`. The Windows and macOS packaging scripts read the client version from `VERSION`. The local macOS build uses an ad-hoc signature. On Windows, `-StageOnly <dir>` prepares `app/` and `logo.ico` for signing. After signing binaries in place, `-PackOnly <dir>` creates the installer from that same tree without rebuilding it. Both switches preserve the supplied directory. The default local build produces an unsigned installer.

Run `./scripts/test-platform.sh` on a Linux development account to exercise installation against a temporary home and a simulated service manager, and verify the POSIX launcher. Cross-check the Windows UI from Linux with `dotnet build platform/windows/Tray.csproj -c Release`.

On a disposable GitHub Windows runner, `./scripts/test-windows.ps1` silently installs the package for the current user, checks the setup form, tray actions and login registration, launches the installed client against a loopback listener, verifies process cleanup and uninstalls it. This uses synthetic pairing data. Test administrator prompts on Windows and folder prompts and login approval on macOS separately.

## Local testing

From the repository root, build the site with `bun run build:web`. Set the application's `OPENAI_API_KEY` in your private development environment. Run `bun --no-env-file scripts/dev-client.ts` in a private terminal, then open its one-use sign-in link within ten minutes. The pairing address is `http://127.0.0.1:3005` on the same machine. Pass `--port 3006` to use another port. This launcher uses a private local SQLite database, supports only computer chats, and leaves Telegram and Modal offline. Sending a real message can incur API charges.

To run the Linux integration tests with simulated model responses, set `KARILAA_TEST_CLIENT` to the absolute path of the extracted `core/ka-client` executable and run `bun run test test/web/device-client.test.ts test/codex/device.test.ts`. The fixture pairs the actual client, creates default and custom workspaces, checks file transfers, tests sandbox enforcement, and revokes the connection.

## Releases

Desktop client CI builds and tests Windows x64, macOS arm64 and both Linux architectures. The test jobs have read-only repository access and no signing credentials. The separate **Release desktop clients** workflow runs manually from `main` with the exact version in `client/VERSION`. It advances `client-releases` to that same commit without force, checks all four targets, signs and timestamps the Windows client binaries and installer, and signs, notarizes and staples the Mac app and DMG. Signing jobs use the `windows` and `macos-signing` GitHub environments.

Download individual installers and SHA256SUMS from the release run, or use `oras pull ghcr.io/karilaa-dev/ai-karilaa-client:VERSION` with the matching version and package read access. Run `sha256sum -c SHA256SUMS` in the download directory. Publication verifies the uploaded files by pulling them back. The workflow creates no Git tag and does not change the bot's version.
