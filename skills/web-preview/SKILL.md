---
name: web-preview
description: Run a local website or repository demo, check its UI and capture real screenshots for a user or a video.
---

# Capture the actual interface

Look in the requested revision for a preview, storybook, test fixture or sample data. Read the startup scripts first. Use an isolated project directory, its lockfile and the matching package manager. Bun and Node are installed. Prefer `bun install --frozen-lockfile --ignore-scripts` or `npm ci --ignore-scripts` for project dependencies. Never start a real bot, use production credentials or publish a preview.

Keep the disposable project copy, package cache and temporary build files together in the workspace. Large installs can exhaust the smaller temporary filesystem. Inside the copy, run `export BUN_INSTALL_CACHE_DIR="$PWD/.bun-cache" TMPDIR="$PWD/.tmp"; mkdir -p "$BUN_INSTALL_CACHE_DIR" "$TMPDIR"` before installation. If the project's Bun shim requires postinstall, run the build entry point directly with the installed Bun. Keep the captures outside the copy and clean up your temporary project afterwards.

Run the project's demo on loopback with sample data. Choose a free port. Keep the process alive during capture and stop it afterwards. The local browser has no cloud cookies. Use the preinstalled `chromium-headless-shell` for local previews. It runs inside the workspace isolation. Reserve the following command for trusted local content.

```bash
chromium-headless-shell --no-sandbox --disable-dev-shm-usage \
  --window-size=390,844 --force-device-scale-factor=2 --virtual-time-budget=5000 \
  --screenshot="$PWD/preview.png" http://127.0.0.1:PORT/
```

Replace the port and path with the demo URL. For an interactive state use a fixture route or Chromium's DevTools protocol over a private pipe. Inspect the PNG with `view_image`. Check for clipped UI, private data and loading placeholders. Use only verified captures in the deliverable. Label demo data honestly. Distinguish the real web client from the native app. If a private or device-only view is still missing, finish the accessible work and ask only for that view.
