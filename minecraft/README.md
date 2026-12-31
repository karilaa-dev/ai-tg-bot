# Minecraft in Toybox

Each website user can link one Java Edition account and confirm one server running 26.4 or 26.4.1. The pinned thread stays with the website user across play sessions. Open **Toybox → Minecraft**, sign in on Microsoft's site, check the profile, and review the address, icon and server description before adding the bot.

## Managing a player

**Chat** is one ongoing management conversation. The bot maintains the task list and can ask questions here. Send a correction, file or photo while a reply is still streaming. Ask for a report and download the attachment from the answer or **Files**. Attach a `.litematic` file and give a build origin, orientation and source of materials. Terra can read relative coordinates and place simple blocks one at a time in survival.

- **Bot settings** lets you replace the Java account or the server. Disconnect and let the active turn finish first. Confirm the new profile or server preview before switching. Messages and private files stay in the thread. The game state and model context reset. Recheck owner access after switching servers.
- **Notebook** shows the server's saved locations, notes and journal. Ask the bot to remember a place with a name, dimension, coordinates and note, or to record a longer observation. Search the locations, copy a position or download the journal as Markdown. You can read them offline.
- **Connect** joins the game. The bot stays online between tasks until you disconnect or stop it, or the session ends.
- **Disconnect** interrupts the bot, logs the owner's decision and preserves open work. The bot waits for a new request. **Resume** continues paused tasks. A new message can also ask it to rejoin. Asking an offline question does not force a connection.
- **Stop** asks for confirmation, interrupts work, closes tasks and questions, and disconnects. History and files stay in the same thread.
- **Game chat** records public and private messages and shows the delivery status of replies. The default policy answers direct mentions and private messages. Filter private messages by player to see both sides. Older replies without a saved recipient stay under all private messages. Ask the bot to mute social replies, restore replies to mentions and whispers, or answer a particular Java username. These preferences are independent of owner access.
- **Inventory** shows the last reported armor, offhand, main slots and hotbar. Select a stack for totals and wear. The last update time appears when disconnected. Item management runs through Terra.
- **Route** records observed positions and deaths. Click the coordinates to copy them. Ask the bot to compare recovered gear with the last inventory it saw before a death. A snapshot can miss very recent changes.
- **Agent** shows the gameplay agent's assignments, actions and answers. It is read-only. Send corrections through **Chat**.
- **Console** lists timestamped events, task changes, actions and results. Filter by task and export the selected history as JSON Lines.

## Playing from Minecraft chat

Optionally enter the **Owner nickname** of your other Minecraft Java account during setup. Toybox checks the name with Minecraft, shows the matched Java username, and saves its UUID when you confirm. The bot cannot be its own owner. You can change or clear the owner in **Bot settings** on the website. Leave it blank for website-only control.

Use public chat or whisper to the bot in ordinary language, for example “Check the downstairs chests and tell me how many planks we have.” The bot receives it in the same management thread and can delegate work to Terra, ask a follow-up and send a private reply. You can answer in the game or on the website. There are no bot commands or required prefixes.

Only use this on a trusted online-mode server. The player requires a fresh player chat packet matching the configured UUID and a unique entry in the server's player list. It trusts the server's identity mapping and does not independently verify the sender's signature. Offline servers, plugin messages formatted as whispers and matching display names alone cannot grant control. Server operators can see whispers. Private replies never fall back to public chat.

Only the linked owner’s authenticated messages reach the management chat. Other players can get isolated social replies without access to management history, game actions or private files. The owner can approve a particular request. The controller can send a public line or private message while the agent plays. Owner replies default to private, and the bot avoids emojis unless asked.

## What the player can do

- **Building** reads non-air blocks in pages, including region offsets, negative dimensions and block properties. For a simple build, provide supplies, a safe working position and access to support faces. Terra checks the held stack and waits for the new block to appear. Check orientation and properties separately. Overlapping regions, multi-block structures, redstone, entity data, rotations and scaffolding may need manual planning.
  Terra can survey or verify a section of up to 64 blocks in one read, including air. If any block is unloaded, move closer before checking again.
- **Storage** uses fresh inspections to move stacks. Terra can carry items across a warehouse, merge stacks, reopen both chests and record the counts.
- **Crafting** uses a 2×2 inventory grid or a nearby 3×3 crafting table. Terra supplies one recipe at a time with plain ingredients. The player checks the server's result before taking it and verifies the inventory gain. Leave a slot free for the result.
- **Farming** checks maturity before breaking wheat, carrots, potatoes or beetroots. The bot needs planting supplies in its inventory. It checks the replanted block, then can scan for loose items and verify pickups against inventory.
- **Mobs** can be selected by UUID from a nearby scan. A short melee action checks reach, line of sight, cooldown and nearby bystanders. A lost target requires another look. Ask for a loot count or a deposit in a specific chest.
- **Travel** includes short unpowered glides with an equipped Elytra. A boat crossing requires one nearby empty boat already facing the destination, a straight unobstructed lane, and still water or level ice. The driver handles one segment of 2–64 blocks. Turns, powered flight and automatic long-distance route planning are outside this version.

## Storage reports

Terra records confirmed container contents by dimension and position. The storage index combines both halves of a double chest and excludes uncertain transfers from totals until a fresh inspection. Ask the bot for a saved CSV or a comparison with a Litematica upload even when offline. These are last-seen counts. Other players may have changed the contents. Schematic counts describe blocks and can differ from the items needed to build them.

## Configuration

Enable web chat and the existing Codex and Modal credentials. Set these values on the worker.

| Setting | Purpose |
| --- | --- |
| `MINECRAFT_CLIENT_ID` | Your approved Microsoft public client for consumer device-code login with access to Minecraft Java services. |
| `MINECRAFT_AUTH_FLOW` | Defaults to `microsoft` for a registered consumer application. Use `afkfleet` for the Live device flow with the corresponding public client. The login screen tells users when Microsoft may show Nintendo Switch. |
| `MINECRAFT_TOKEN_KEY` | Stable, private 32-byte key encoded as 64 hexadecimal characters. Back it up securely. Losing it requires relinking accounts. |
| `MINECRAFT_IMAGE_ID` | Prebuilt runtime image ID from an explicit `bun run minecraft:build --publish` for the configured Modal app. |
| `MINECRAFT_IMAGE_ID_FILE` | Optional alternative to a fixed image. Each new connection reads the ID from this local file. A fixed ID takes precedence. |
| `MINECRAFT_CLIENT_JAR` | Optional local path to Mojang's unmodified Java 26.4.1 client. Otherwise the worker retrieves it once when the player status or inventory is first shown from Mojang's pinned download URL. |

The inventory reader verifies the client digest and reads only vanilla texture and model resources in memory. It never runs the client. The authenticated API returns the vanilla heart and hunger icons, current inventory and equipment hints. Block icons use a compact isometric projection. Some special models, tints and animated states are approximate. Unavailable icons fall back to initials and the full item ID in the detail panel. No resource pack is required.

Use a public server where automation is permitted. The worker checks the destination during setup and again on connect. The Microsoft device flow follows [afkfleet's authentication adapter](https://github.com/noah-gabel/afkfleet/tree/bcf56398750129ecc426eade5547526b367578c2/crates/fleet-server/src/infra/msauth) with the configured public client. The worker encrypts refresh tokens and sends a short-lived game session to the player over the control stream.

## Runtime and storage

The controller uses the main chat's Codex session, turn, steering, streaming and compaction code. It shares the configured model, reasoning effort, turn timeout, cache lifetime and idle compaction threshold. The worker releases an unused App Server independently of the player's connection. A later message resumes the saved thread. A tool schema change can start a fresh native context with a bounded recap. Management history remains in SQLite.

The Minecraft tool set runs in a dedicated Codex home with local execution and connectors disabled. Web search uses Codex cached mode only. The bot may delegate gameplay to one regular Terra subagent. Only that subagent can call `mc_play`. The player runs one cancellable game action at a time. [Azalea](https://github.com/azalea-rs/azalea) supplies headless movement and pathfinding with automatic mining disabled. No Fabric client or Baritone JAR is needed.

The bot uses `mc_locations` and `mc_journal` to remember places and longer notes. Recent entries appear in its status. It can read uploads by ID, page through schematics and binary data, save private drafts and attach selected files to a response. Other players' social messages have no tool access.

Admin usage estimates include the bot, Terra, in-game replies and connected time. Minecraft uses a dedicated billing tag. The estimate falls back to the base cost for connected time when daily charges are unavailable. Earlier logs can establish time but cannot reconstruct token use.

Each bot has its own volume for the event journal. The current hosting provider limits a session to 24 hours. A reconnecting worker can attach to the same player. Review uncertain actions before resuming.

The worker stores profiles, encrypted credentials, confirmed servers, threads, tasks, inventory, logs, per-server notebooks and file contents in `FILE_STORAGE_PATH/.minecraft/<user-id>.sqlite`. Back up the database using SQLite-aware tooling. Codex maintains its native rollout files under `FILE_STORAGE_PATH/.minecraft-codex/<thread-id>/`. Keep both directories private. Authentication and temporary upload reservations use the existing website services.

## Prepare the player for a release

Run these commands in the bot repository. The first downloads the two Linux x86-64 players and Python relay from [Toybox Azalea v0.1.0](https://github.com/karilaa-dev/toybox-azalea/releases/tag/v0.1.0). It checks the SHA-256 pins in `scripts/build-minecraft.ts` and writes a reusable directory under `dist/minecraft`. Run it after `bun run build`, which clears `dist`.

```sh
bun run minecraft:build
bun run minecraft:build --publish
```

Only the second command creates an image in the configured Modal application. Set the worker's `MINECRAFT_IMAGE_ID` to the printed value and configure the sign-in and token settings above before enabling Minecraft. Reuse that image until the player or runtime changes. A website build, worker start or player connection never needs Cargo or a GitHub download.

For custom builds, run `./scripts/build.sh` in the [player repository](https://github.com/karilaa-dev/toybox-azalea). Set `MINECRAFT_PLAYER_DIR` to its absolute `dist` path to use that trusted build and its own `SHA256SUMS` instead of the public release. For local live tests you can also export `MINECRAFT_PLAYER_DIR` with the directory printed by `bun run minecraft:build`.

To upgrade the default player, update the release URL and all three pinned checksums together. Verify both protocols with the release's runtime tests before publishing a new image.

## Checks

Run from the project root. The native repository has its own Rust and relay checks.

```sh
bun run typecheck
bun run test test/web/minecraft*.test.ts test/web/chat-routes.test.ts
bun run build:web
bun --no-env-file test/web/chat-minecraft-browser-smoke.ts
```

The default browser test uses fixtures. Set `MINECRAFT_CLIENT_JAR` to exercise real icons offline. The opt-in `--live` browser test uses a local Java 26.4.1 test world on loopback port 25565 (override with `CALCITE_TEST_PORT`), test identity `astra`, a chest at `-346 70 -30` with 16 oak planks in slot 0 and 48 stone bricks, and real Codex credentials. It temporarily moves the planks and returns them before asking for a report. It simulates Microsoft and website login. The test-only Rust flag requires a loopback destination and an empty token.

Run `bun --no-env-file test/web/minecraft-live.ts --live --owner --rejoin` against the same fixture to check conversational control and the connection after a task finishes, manual disconnect, rejoining on request, and notebook updates. It simulates the guest and owner packets and captures the private reply at the player interface. The agents, game connection, chest inspection and file creation are real. Testing authenticated whispers on the wire requires two Java accounts and an online-mode server.

### Survival workshop

Use an otherwise empty, disposable local Calcite 26.4.1 world. Set `CALCITE_TEST_ROOT` to its directory containing the `console` FIFO and `logs/latest.log`. The harness requires the Toybox Calcite MOTD, the offline test player in creative mode near the test spawn, an empty inventory and a clear test volume at Y 139–146. Prepare the local protocol 779 player first.

```sh
bun --no-env-file test/web/minecraft-workshop-live.ts --live
bun --no-env-file test/web/minecraft-workshop-live.ts --live --only=storage
bun --no-env-file test/web/minecraft-workshop-live.ts --live --only=craft
bun --no-env-file test/web/minecraft-workshop-live.ts --live --agents --only=craft
bun --no-env-file test/web/minecraft-workshop-live.ts --live --agents --only=arch
bun --no-env-file test/web/minecraft-workshop-live.ts --live --agents --only=farm
bun --no-env-file test/web/minecraft-workshop-live.ts --live --agents --only=delivery
bun --no-env-file test/web/minecraft-workshop-live.ts --live --agents --only=water
bun --no-env-file test/web/minecraft-workshop-live.ts --live --agents --only=glide
bun --no-env-file test/web/minecraft-workshop-live.ts --live --agents --only=recovery
```

The first run drives Terra's game tools directly. To isolate a scenario, add `--only=arch`, `--only=farm`, `--only=mob`, `--only=glide`, `--only=water` or `--only=ice`. Two additional direct checks run separately. The storage check covers a blocked lid, a changed source stack, both halves of a double chest, partial merges and a full destination. The crafting check verifies that missing materials and a mismatched result leave supplies intact, then checks ingredient and output counts on the server.

The agent runs use existing Codex credentials and wait for the bot and Terra to finish a natural-language request. The arch run checks a two-chest transfer and a build from a real schematic. It compares an area read with individual reads of all nine positions, including two air spaces. The farm run checks the replanted row and pantry. The delivery run uses separate outbound and return boats and checks both docks and both chests against server data.

Boat travel currently needs an empty aligned boat and a straight, unobstructed stretch of still water or ice. Each call travels up to 64 blocks. The test tunnel has a walkway across the two lanes to change boats. The livestock test uses moving cows in a pen on peaceful difficulty. The flight check covers an unpowered Elytra launch and landing.

The opt-in recovery run kills the test player once and returns it to the far end of the platform after respawning. Use a disposable, non-hardcore world with `keep_inventory` disabled. The test verifies the recorded gear, then asks the bot to retrieve three bread, an enchanted sword and a plain helmet. The final check reads the equipment and looks for remaining drops on the server. Add `--missing-food` to remove the bread drop before recovery and check how the bot reports the loss.

Hostile combat is a separate opt-in test. It requires an empty disposable Peaceful world. The test temporarily switches the world to Normal, builds a covered arena, equips an iron sword and full iron armor, and starts each opponent ten blocks away. It replenishes health and food between rounds. The direct run checks three zombies and three bow skeletons individually. The chat run asks the bot and Terra to handle one of each. The harness checks each target's server UUID, confirms the kill and player survival, then restores Peaceful. If interrupted outside normal cleanup, verify the difficulty before reusing the world.

```sh
bun --no-env-file test/web/minecraft-workshop-live.ts --live --only=hostile
bun --no-env-file test/web/minecraft-workshop-live.ts --live --agents --only=hostile
```

An attack holds position by default. Terra can set `approach` to follow the selected target into melee range. Each such action lasts at most 240 game ticks and stops if either combatant leaves a 16-block radius around the starting position. Terra can then scan again before deciding whether to continue against the same target.

The console supplies a temporary platform, materials, crops, test mobs, equipped wings and boats, positions the player for each scenario and checks travel. All work under test uses player actions in survival. Cleanup removes the test area, restores creative mode and returns the player to its start. Normal game records such as advancements, statistics and experience can remain. If a process is forcibly interrupted, inspect the world before running again.
