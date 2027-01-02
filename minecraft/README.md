# Minecraft in Toybox

Each website user can link one Java Edition account and confirm one server running 26.4 or 26.4.1. The pinned thread stays with the website user across play sessions. Open **Toybox → Minecraft**, sign in on Microsoft's site, check the profile, and review the address, icon and server description before adding the bot.

## Managing a player

**Chat** is one ongoing management conversation. The bot maintains the task list and can ask questions here. Send a correction, file or photo while a reply is still streaming. Ask for a report and download the attachment from the answer or **Files**. Attach a schematic and give a build origin, orientation and source of materials. Terra can use Baritone to build a room or layer at a time in survival and check the result against the upload.

- **Bot settings** lets you replace the Java account or the server. Disconnect and let the active turn finish first. Confirm the new profile or server preview before switching. Messages and private files stay in the thread. The game state and model context reset. Recheck owner access after switching servers.
- **Notebook** shows the server's saved locations, notes and journal. Ask the bot to remember a place with a name, dimension, coordinates and note, or to record a longer observation. Search the locations, copy a position or download the journal as Markdown. You can read them offline.
- **Connect** joins the game. The player disconnects and stops its Modal VM after 30 minutes with no tasks left except unanswered questions. Questions stay available on the website. Queued, running, paused and other waiting tasks keep the player online. The controller can close a superseded task by identifying its pending question.
- **Disconnect** interrupts the bot, pauses the schedule and preserves open work. The bot waits for a new request. **Resume** continues paused tasks. A new message can also ask it to rejoin. Asking an offline question does not force a connection.
- **Stop** asks for confirmation, closes tasks and questions, removes the schedule and disconnects. History and files stay in the same thread.
- **Game chat** records public and private messages and shows the delivery status of replies. The default policy answers direct mentions and private messages. Filter private messages by player to see both sides. Older replies without a saved recipient stay under all private messages. Ask the bot to mute social replies, restore replies to mentions and whispers, or answer a particular Java username. These preferences are independent of owner access.
- **Inventory** shows the last reported armor, offhand, main slots and hotbar. Select a stack for totals and wear. The last update time appears when disconnected. Terra normally manages items.
- **Route** records observed positions and deaths. Click the coordinates to copy them. Ask the bot to compare recovered gear with the last inventory it saw before a death. A snapshot can miss very recent changes.
- **Agent** shows the gameplay agent's assignments, actions and answers. It is read-only. Send corrections through **Chat**.
- **Console** lists timestamped events, task changes, actions and results. Filter by task and export the selected history as JSON Lines.

## Playing from Minecraft chat

Optionally enter the **Owner nickname** of your other Minecraft Java account during setup. Toybox checks the name with Minecraft, shows the matched Java username, and saves its UUID when you confirm. The bot cannot be its own owner. You can change or clear the owner in **Bot settings** on the website. Leave it blank for website-only control.

Use public chat or whisper to the bot in ordinary language, for example “Check the downstairs chests and tell me how many planks we have.” The bot receives it in the same management thread and can delegate work to Terra, ask a follow-up and send a private reply. You can answer in the game or on the website. There are no bot commands or required prefixes.

By default Horizon must verify the signed message and the player’s UUID must match the linked owner and the live player list. Server operators can see whispers. Private replies never fall back to public chat.

Some servers convert whispers into unsigned system messages. To give commands on a server you trust, save the owner first. Then open **Bot settings** and enable **Allow unsigned owner whispers on this server**. This gives the server and its plugins the power to impersonate you. The bot accepts only recent incoming whispers in the standard translated format for a unique, online profile matching the linked owner. Changing the owner or server clears the setting. Unsigned public messages and plain text that looks like a whisper never authorize tasks. With the setting off, the bot can privately explain why a converted owner whisper could not start work.

Other players can get isolated social replies without access to management history, game actions or private files. The owner can approve a particular request. The controller can send a public line or private message while the agent plays. Owner replies default to private, and the bot avoids emojis unless asked.

## How the player works

Astra manages the conversation, goals and difficult decisions. Terra gets a whole job, including the constraints and how to verify it. It can gather supplies, execute, check progress and adapt without asking Astra to approve each step. Astra can use the same `mc_play` tool for a quick action or recovery when Terra is idle. Only one agent can drive the player at a time.

Use one Baritone process for a route or a multi-step job. Add a Horizon observation to the same call to verify the result. For precise interactions or work Baritone cannot safely scope, use Horizon directly. When observations determine the next action, either agent can run a short Python program on the shared computer.

The player runs [Horizon](https://github.com/horizon-rust/horizon) headlessly with [Horizon Baritone PR #4](https://github.com/luhnox/horizon-baritone/pull/4) and two additional camera fixes from its author. Terra prefers Baritone for movement and supported work. It uses Horizon for observations, precise interactions and fallback. Both agents can load the [Baritone skill](skills/baritone/SKILL.md) through `mc_skill` with just the topic needed for the current job. `entities 64 minecraft:player` identifies nearby players by entity ID, profile name and UUID. For a matched player, `front` estimates a free-standing cell ahead of their body and `aim` estimates the block and face in their line of sight up to five blocks away. Check support and occupancy before placing. Use `baritone follow player Alice --for 30` to follow the named player and recheck the distance before continuing. Each leg waits for arrival before the next command. Add `--timeout S` (1–60 seconds) to any travel command. The whole script still has a 75-second limit.

- `goto X Y Z [--near R]` walks to a foot block or a radius of 0–9 blocks. Baritone cannot dig or place blocks to clear a route. Use `horizon goto X Y Z [--direct]` for Horizon’s own pathfinder. With `--direct`, it can walk straight toward the target if it cannot find a route. Horizon also handles short moves and local movement inside `collect` and `hunt`.
- `baritone ACTION --for SECONDS` runs a registered gameplay action for up to 60 seconds. Use `help baritone` for the syntax of build, pickup, follow, farm, explore, mine, tunnel and navigation goals. For `mine`, the requested count includes items already held. For example, `baritone pickup stone_bricks --for 5` targets only dropped stone bricks. `elapsed` and `inactive` mean the process stopped. Verify the result with a world or inventory check. Only request digging for tasks that require it.
- `elytra X Y Z` asks Baritone to take off, steer, use rockets and land near the target. Equip usable wings and carry at least six plain rockets. Choose a high, clear ledge and open landing area. Budget up to 60 seconds per flight. A successful flight ends on the ground within 16 blocks horizontally and four vertically. Check the landing position before walking the last stretch. An interrupted flight may leave the player airborne. The error reports an observed glide. Check current flight and ground status before continuing.
- `boats` lists the nearest 16 boats within 32 blocks, their entity IDs, positions and occupancy. Walk within reach of an empty boat. Use `boat ID X Z [X Z ...]` for one to eight waypoints. Horizon boards, steers between them and dismounts at the last one. Use open water and choose waypoints around obstacles. A blocked route stops the script.

### Building from a schematic

Upload a Litematica `.litematic`, Sponge `.schem`, vanilla structure `.nbt` or MCEdit `.schematic` file. Sponge offsets are applied to the paste origin. Vanilla structures with alternative palettes use the first variant. MCEdit support uses the legacy numeric IDs and omits data variants. Check special blocks before building. Define the world position of schematic coordinate [0,0,0] and keep the original orientation. To build one room or layer at a time, specify an inclusive box of relative coordinates. Negative coordinates are allowed. Check the [building guide](skills/baritone/references/building.md) for a complete tool call.

Terra passes the private upload ID, origin and optional box with `baritone build --for 50` in `mc_play`. The worker sends just the selected positions and block states to the native builder. Each run supports 4,096 non-air blocks in a region of up to 65,536 cells with a maximum of 128 blocks on each axis. Stock the hotbar first. Wide builds use Baritone’s bottom-up layers. Short spans keep the flexible order so a lintel can support a pillar. Baritone fills gaps, preserves other blocks and ignores schematic air. It does not import entities, container contents or sign text. The blocks view in `mc_read` includes plain sign lines for separate work.

Compare `matched` with `total`. The report also counts `missing`, `occupied` and `unloaded` cells with examples. A paused builder may need supplies. The builder yields with `stalled` after six seconds without a change in remaining work or movement of at least two blocks on any axis. Inspect the missing section and adjust the approach before continuing. The samples include requested properties for modern blocks. An occupied cell can have the correct block with the wrong orientation. Scan openings and the perimeter separately.

### Gameplay commands

One `mc_play` call supplies the running task ID, the current generation from `mc_status`, and a multiline `script`. After scanning the dock, Terra can use the observed boat ID and coordinates to combine a crossing with a walk and a status check.

```text
goto 8 64 12 --near 1 --timeout 10
boat 42 18 12 30 16 --timeout 30
goto 33 64 16 --timeout 10
state
```

Baritone can harvest, replant and pick up drops in one run. Survey the area first. Use a radius entirely within the requested field and keep the right seeds in the hotbar. All supported crops and bare farmland in the radius are eligible. For a uniform field, a single script can do the work and check it.

```text
baritone farm 8 --for 45
inventory
blocks 3 119 4 12 120 10
entities 12 minecraft:item
```

Batch independent changes with `break-visible X Y Z BLOCK [property=value]` and `place-visible X Y Z ITEM [--sneak]`. They skip known mismatches or inaccessible faces and report positions to inspect from a different stand. Ordinary `break` and `place` suit steps that depend on one another. Horizon waits briefly for distant drops after a confirmed break. Check for leftovers and use targeted pickup.

The worker and player validate the entire batch before gameplay. Errors identify the failing line. Keep inspected slot transfers together at the start of a batch. Use Python for loops and decisions.

Use `help` inside a script to list available controls or `help drop` to look up one command. Check the item’s components in `inventory` first, especially the map ID for a filled map. If it is in slot 0 and the recipient is nearby, face them and run the following script.

```text
select 1
drop
wait 5
inventory
entities 5 minecraft:item
```

`drop` throws one item. `drop all` throws the selected stack. An inventory change confirms the throw. Check for the intended player picking it up before claiming delivery.

Terra can also walk to a chest, open it and inspect its slots in one request.

```text
goto -352 140 -31 --timeout 15
interact -352 140 -33
wait 4
screen
```

After choosing the stacks, pass the returned `inspection` alongside the next script. Use consecutive shift-clicks for the stacks that fit, then check both inventories. For example, these lines withdraw four stacks.

```text
click-slot 300 shift
click-slot 301 shift
click-slot 302 shift
click-slot 303 shift
wait 5
screen
```

For a partial transfer, click the source, right-click the destination once per item and return the remainder to the source. Keep the clicks together at the start of the script. Check `screen` for the contents and any stack held on the cursor.

Use the slot numbers from the latest `screen`. Hotbar slots are 0–8, main inventory slots 9–35 and chest slots 300–353. Deposits use player-side slots. A trip can fill all 36 available inventory slots. Check the resulting counts because a click can partially merge stacks or leave them in place when the destination is full. Reopen for a fresh server check when counts matter.

A script can contain up to 64 lines and 4,096 characters and run for 75 seconds. Both the worker and player require a [reviewed gameplay command](../src/minecraft/horizon.ts). The player looks up native command usage in the pinned [Horizon client](https://github.com/horizon-rust/horizon/blob/66610a21ef0f07dd79a9c333f58d96a10c3b4186/docs/horizon-ctl-commands.md). Upgrading the client cannot grant new commands. Horizon parses ordinary arguments as it runs each batch. Gameplay includes keyboard and mouse input, station menus, book controls, and typing in open sign, book or station editors. The player releases held inputs at the end of the script, including after a failed step. If release fails, the result preserves completed steps and reports a separate cleanup error. The player retries a full stop and disconnects if it cannot confirm the stop.

Gameplay commands control the linked player only. They cannot start clients, switch worlds or servers, access files, run console commands, change settings or use cheats. Astra handles conversation and connection changes. Headless mode has no rendered widgets or pixel controls.

A failure reports the line and completed prefix. Earlier world changes remain. Pause, Stop and controller loss cancel movement and pending commands. Inspect the world before retrying an interrupted action.

### Adaptive work in one model call

Pass `script: {python: code}` to `mc_play` for a job that needs feedback between commands. For example, in an approved logging area with the axe selected, this program asks for four more logs. Baritone counts the logs already held toward its target.

```python
item = "minecraft:mangrove_log"
before = play("inventory")["results"][0]["counts"].get(item, 0)
target = before + 4
rows = play(f"baritone mine {target} mangrove_log --for 30\ninventory")["results"]
after = rows[-1]["counts"].get(item, 0)
print("collected", after - before, "held", after, "target", target)
```

Each `play(commands, inspection=None)` returns the command batch result to Python. Intermediate observations stay out of the model context. The reply includes the batch count, number of completed commands, exit code and the last 4,000 characters of output. Save large results in the shared folder. A program can run up to 64 batches in five minutes. Every batch uses the current task, permissions and inventory checks. A failed action stops the program and reports partial progress. Pause, death and loss of control interrupt it. Verify the state before continuing.

For loops and decisions, use Python. To reuse a program, review the source and use `script: {python: {path, sha256}}`. A changed file requires a fresh review. See the [automation guide](skills/baritone/references/automation.md) for a bounded loop.

## Scheduled checks

Ask Astra in the website chat to “check the wheat field every 15 minutes and have Terra harvest ripe crops” or open the calendar in the Minecraft chat header. Each Minecraft chat has one schedule. Astra can use `schedule_chat` to list, create, update, pause or delete it. The calendar edits the same schedule. Game messages, file-only uploads, internal checks and Terra reports cannot start or change schedules. A scheduled turn can pause or delete its own schedule. It cannot start a new one or extend it.

Use a future Unix time in milliseconds for `nextRunAt`. List first for the current time, the owner’s saved time zone when available and the schedule ID. Set `intervalMinutes` to `null` for one run or 1–525600 for repeats. Intervals measure elapsed time, so local time can shift across daylight saving changes. To resume an overdue schedule, enable it with a new future time.

Each wake resumes Astra in this conversation. It can delegate gameplay to Terra. Offline checks can use saved information without launching the player. A busy or paused thread waits, including after a restart. Missed intervals produce one check, and the next interval starts from that check. **Disconnect** pauses the schedule. The schedule is removed when you confirm **Stop**, unlink the account, switch characters or change servers.

A 15-minute interval gives 96 checks a day. Each may reuse the previous prompt prefix within the 30-minute Codex cache window. An hourly interval gives 24 checks a day, usually with a cold cache. Cost depends on the size of the reusable prefix and the work done on each wake. Choose the interval for the job. The worker sends no keepalives and skips idle compaction when the next check is due before cache expiry.

## Storage reports

Terra records confirmed container contents by dimension and position. The storage index combines both halves of a double chest and excludes uncertain transfers from totals until a fresh inspection. Ask the bot for a saved CSV or a comparison with a schematic upload even when offline. These are last-seen counts. Other players may have changed the contents. Schematic counts describe blocks and can differ from the items needed to build them.

## Configuration

Enable web chat and the existing Codex and Modal credentials. Set these values on the worker.

| Setting | Purpose |
| --- | --- |
| `MINECRAFT_TOKEN_KEY` | Stable, private 32-byte key encoded as 64 hexadecimal characters. Back it up securely. Losing it requires relinking accounts. |
| `MINECRAFT_IMAGE_ID` | Prebuilt runtime image ID from an explicit `bun run minecraft:build --publish` for the configured Modal app. |
| `MINECRAFT_IMAGE_ID_FILE` | Optional alternative to a fixed image. Each new connection reads the ID from this local file. A fixed ID takes precedence. |
| `MINECRAFT_AUTO_COMPACT_TOKENS` | Context threshold during active play for both Astra and Terra. Defaults to 96,000 tokens. Accepts 64,000 through 256,000. Regular chat settings stay unchanged. |
| `MINECRAFT_CLIENT_JAR` | Optional local path to Mojang's unmodified Java 26.4.1 client. Otherwise the worker retrieves it once when the player status or inventory is first shown from Mojang's pinned download URL. |

The inventory reader verifies the client digest and reads only vanilla texture and model resources in memory. It never runs the client. The authenticated API returns the vanilla heart and hunger icons, current inventory and equipment hints. Block icons use a compact isometric projection. Some special models, tints and animated states are approximate. Unavailable icons fall back to initials and the full item ID in the detail panel. No resource pack is required.

Use a public server where automation is permitted. The worker checks the destination during setup and again on connect. The Microsoft device flow follows [afkfleet's authentication adapter](https://github.com/noah-gabel/afkfleet/tree/bcf56398750129ecc426eade5547526b367578c2/crates/fleet-server/src/infra/msauth) with its built-in public client ID. Microsoft may show Nintendo Switch during login. The worker encrypts refresh tokens and sends a short-lived game session to the player over the control stream.

## Runtime and storage

Minecraft uses Astra for orchestration and Terra for gameplay, independently of the main chat model. It reuses the Codex session, steering, streaming and compaction code in a dedicated Codex home with local execution and connectors disabled. Web search uses cached mode. A tool schema change starts a fresh native context with a bounded recap. Management history remains in SQLite.

Astra keeps the conversation and the task board. It reuses Terra while work remains open. Opening a task on an empty board supplies a new `executorName` so Astra can start Terra with a fresh context and a short handoff. Both models can compact during a single long turn. The existing idle compaction timer runs separately. If there is no enabled schedule and an accepted owner request leaves the player online with a running task and both agents idle for at least 20 seconds, the worker can ask Astra to reconcile progress once. It never automatically repeats an action. The player disconnects after 30 idle minutes. Pending questions survive disconnection.

The player receives a short-lived session on stdin. A native hook provides the current UUID list and player chat identity, blocks server transfers and connects the local controller to Baritone. The game and its control socket stay inside the sandbox.

The bot uses `mc_locations` and `mc_journal` to remember places and longer notes. Recent entries appear in its status. It can read uploads by ID, page through schematics and binary data, save private drafts and attach selected files to a response. Other players' social messages have no tool access.

### Shared Minecraft workspace

While connected, the same Modal VM hosts Horizon, Baritone and both agents’ `mc_workspace` commands. Offline file work starts a temporary VM using the same image and persistent folder, with no game login. The isolated runner exposes Bash, Python and the Minecraft folder. It hides regular chats, player credentials and the game socket and has no network access. Only `mc_play` programs get the validated gameplay channel.

The folder binding lives in the Minecraft thread’s SQLite state. New folders use a dedicated Modal volume named `mc-<workspace UUID>`. Existing folders keep their original volume and mount only the bound Minecraft thread subdirectory. Back up the database and volume together.

Use task folders for plans, progress, Python analysis and generated scripts. `importFile` copies a private Minecraft upload into the workspace. `exportPath` saves a private copy in Minecraft Files. Commands run with a 30-second default and a 120-second maximum. Large block lists can go directly to JSON with `mc_read`, `view: "blocks"` and `saveTo`. Terra can run a reviewed script by relative path and SHA-256 digest. The player still applies the same limits to file and inline scripts. Use `saveResultsTo` for large surveys. The reply retains build coverage, skipped edits and errors. See the [automation guide](skills/baritone/references/automation.md).

Admin usage estimates include the bot, Terra, in-game replies and connected time. Minecraft uses a dedicated billing tag. The estimate falls back to the base cost for connected time when daily charges are unavailable. Earlier logs can establish time but cannot reconstruct token use.

Each player sandbox can use up to two CPU cores and 1 GiB of memory. The relay buffers unacknowledged events in memory for reattachment. It closes the player if the queue exceeds 8 MiB or 8,192 frames. Acknowledged events are saved in SQLite. The idle timer survives worker restarts. The current hosting provider limits a session to 24 hours. A reconnecting worker can attach to the same player. Review uncertain actions before resuming.

The worker stores profiles, encrypted credentials, confirmed servers, threads, tasks, inventory, logs, per-server notebooks and file contents in `FILE_STORAGE_PATH/.minecraft/<user-id>.sqlite`. Back up the database using SQLite-aware tooling. Codex maintains its native rollout files under `FILE_STORAGE_PATH/.minecraft-codex/<thread-id>/`. Keep both directories private. Authentication and temporary upload reservations use the existing website services.

## Existing conversations after an upgrade

When the Minecraft tools change, keep using the same chat. On the next turn Astra gets the current tools, open tasks, notebook recall and up to 14 recent messages. The first accepted turn saves the new context and a fresh Terra name together. A cancelled submission leaves the recap available for the next attempt. Astra starts Terra with the updated tools when gameplay is needed. The website history, attachments, account, workspace and schedule stay in place. Upgrading alone triggers no model calls or replay of game commands.

## Prepare the player image

Bot setup only saves the account and server. Each new player VM runs the Node relay from `MINECRAFT_IMAGE_ID`. The worker requires a matching player image with the isolated workspace and Python runners. No user request, application build, image preparation or VM startup compiles Rust.

Use Linux x86-64, Bun, GNU tar and coreutils. Prepare Minecraft Java 26.4.1 with [Horizon](https://github.com/horizon-rust/horizon/tree/66610a21ef0f07dd79a9c333f58d96a10c3b4186/launcher) using your own installation. Set `MINECRAFT_HORIZON_RESOURCES` to the directory containing `horizon-resources.json` and `registries.json`. The optional inventory texture JAR is separate.

```sh
export MINECRAFT_HORIZON_RESOURCES=/path/to/prepared/26.4.1
bun run minecraft:build
```

The builder downloads the compiled Linux runtime from the [pinned release URL](../scripts/horizon.ts) and verifies its SHA-256 before extraction. For an offline or prerelease build set `MINECRAFT_HORIZON_NATIVE` to the same archive. Missing or mismatched binaries stop the build.

Keep the printed build directory private. It includes game resources. Retain a copy outside `dist` before a full app build. To reuse it offline set `MINECRAFT_PLAYER_DIR` to that directory. The build verifies the private archive and rebundles the current relay. The live tests use the same variable to locate `player/relay.mjs`.

`bun run minecraft:build --publish` creates the private image in the configured Modal application and prints the new `MINECRAFT_IMAGE_ID`. Use that image with the updated worker. During an upgrade, the worker stops any incompatible player VM that matches both the saved thread and session. The owner can reconnect with the linked account.

### Updating the native release

Only run `bun run minecraft:native` when updating the native code. The [release builder](../scripts/build-horizon.ts) uses a separate launcher cache under `$XDG_CACHE_HOME/toybox-horizon` or `~/.cache/toybox-horizon`. It verifies the launcher and the Baritone source archive at [1727b6e](https://github.com/albertovillaosorno/horizon-baritone/commit/1727b6e0117d0b5746b3276a8aaca4539846b4c9). This revision contains [PR #4 at 51ab69c](https://github.com/luhnox/horizon-baritone/commit/51ab69cc0e29c92fbface69886d141c45dee0cf4), a [fix to aim before clicking](https://github.com/albertovillaosorno/horizon-baritone/commit/f528305b2fb9b0bd52616ba300a783fe27db3e2a) and a fix to restore the view after sending movement. The builder compiles the mods against [Horizon at 66610a2](https://github.com/horizon-rust/horizon/tree/66610a21ef0f07dd79a9c333f58d96a10c3b4186). Use a clean Linux x86-64 build environment with a C linker. GNU patch applies the [takeoff fixes](baritone-elytra.patch) to PR #4. These let the paused search run, preserve its fall limits for launch and avoid lava. The [follow patch](baritone-follow.patch) looks up the current player profile for each entity. The [mud patch](baritone-mud.patch) handles fractional walking height. The [farm patch](baritone-farm.patch) restricts pickup goals to the requested radius and handles floating crops. The [builder patch](baritone-builder.patch) keeps route planning from placing scaffolding, checks the actual face before using a block and lets the builder step onto completed courses. The archive includes the modified source. This step needs no Minecraft resources or account.

Pin the next release URL and checksum in [horizon.ts](../scripts/horizon.ts), test the archive with `MINECRAFT_HORIZON_NATIVE`, then attach only `dist/minecraft/toybox-horizon-linux-x86_64.tar.gz` and its `.sha256` to the release. The archive includes the compiled client, native libraries, mod sources and licenses. Never upload the private `horizon.tar.gz` or the prepared player directory.

## Checks

Run from the project root.

```sh
bun run typecheck
bun run test test/web/minecraft*.test.ts test/web/chat-routes.test.ts
bun run build:web
bun --no-env-file test/web/chat-minecraft-browser-smoke.ts
```

The default browser test uses fixtures. Set `MINECRAFT_CLIENT_JAR` to exercise real icons offline. The opt-in `--live` browser test uses a local Java 26.4.1 test world on loopback port 25565 (override with `CALCITE_TEST_PORT`), test identity `astra`, a chest at `-346 70 -30` with 16 oak planks in slot 0 and 48 stone bricks, and real Codex credentials. It temporarily moves the planks and returns them before asking for a report. It simulates Microsoft and website login. The test relay accepts only the fixed loopback identity and an empty token.

Run `bun --no-env-file test/web/minecraft-live.ts --live --owner --rejoin` against the same fixture to check conversational control and the connection after a task finishes, manual disconnect, rejoining on request, and notebook updates. It simulates the guest and owner packets and captures the private reply at the player interface. The agents, game connection, chest inspection and file creation are real. Testing authenticated whispers on the wire requires two Java accounts and an online-mode server.

### Survival workshop

Use an otherwise empty, disposable local Calcite 26.4.1 world. Set `MINECRAFT_PLAYER_DIR` to the printed build directory, `CALCITE_TEST_ROOT` to the directory containing the `console` FIFO and `logs/latest.log`, and `CALCITE_TEST_PORT` to its loopback port. The harness requires the Toybox Calcite MOTD, creative player `astra` near `-347.5 70 -29.5` with an empty inventory and a clear test volume at Y 139–146. The fixture prepares a temporary platform and checks cleanup afterward.

```sh
bun --no-env-file test/web/minecraft-workshop-live.ts --live
bun --no-env-file test/web/minecraft-workshop-live.ts --live --only=boat
bun --no-env-file test/web/minecraft-workshop-live.ts --live --only=elytra
bun --no-env-file test/web/minecraft-workshop-live.ts --live --only=drop
bun --no-env-file test/web/minecraft-workshop-live.ts --live --only=baritone
bun --no-env-file test/web/minecraft-workshop-live.ts --live --only=builder
bun --no-env-file test/web/minecraft-workshop-live.ts --live --only=room
bun --no-env-file test/web/minecraft-workshop-live.ts --live --only=automation
bun --no-env-file test/web/minecraft-workshop-live.ts --live --only=storage
bun --no-env-file test/web/minecraft-workshop-live.ts --live --only=craft
bun --no-env-file test/web/minecraft-workshop-live.ts --live --only=recovery
bun --no-env-file test/web/minecraft-workshop-live.ts --live --only=hostile
```

The default run exercises a blocked goal, warehouse transfer, seven-block schematic, crops and livestock. Isolate a scenario with `--only=arch`, `--only=farm` or `--only=mob`. The storage test checks stale inspections, blocked access, partial merges, a full chest and moving 35 and 36 full stacks in a single script each way.

The room scenario builds a small house in four layers and scans the doorway, interior and perimeter for misplaced blocks. The automation scenario checks native mining targets and guarded edits. It also verifies that Baritone harvests and replants wheat, collects a drop floating in the irrigation channel and leaves a drop outside the field alone. The builder scenario runs the native Baritone process on the seven-block upload, checks coverage on a second pass and verifies the arch and both openings in the world. The boat scenario verifies a two-waypoint crossing and dismount. The Elytra scenario uses a temporary ledge and landing pad. Keep X −354 through −271 and Z −47 through −13 clear above Y 138. The test checks the landing and wing durability against the actual game.

Recovery kills and respawns the test player. It requires a non-hardcore world with `keep_inventory` disabled. Add `--missing-food` to take away the bread drop. Hostile combat temporarily changes the world from Peaceful to Normal. The fixture restores Peaceful afterward.

Add `--agents` to the arch, craft, farm, recovery or hostile scenarios to exercise the natural-language handoff using real Codex credentials. Direct scenarios exercise the same game tools without a model session.
