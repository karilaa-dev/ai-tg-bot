// Explicit local integration. Start a private offline Calcite 26.4.1 on
// loopback with astra whitelisted and a populated chest near spawn.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CodexCredentials } from "../../src/codex/credentials.js";
import { loadTestConfig } from "../../src/config.js";
import type { Frame } from "../../src/minecraft/modal.js";
import { readNotebook } from "../../src/minecraft/notebook.js";

import { agents } from "../../src/minecraft/agents.js";
import { MinecraftService } from "../../src/minecraft/service.js";
import { MinecraftStore, required } from "../../src/minecraft/store.js";
import { calciteProvider, testSetup, calciteAddress } from "../helpers/minecraft.js";

if (!process.argv.includes("--live")) throw new Error("Pass --live to use your existing Codex login and the local test world.");
const root = await mkdtemp(join(tmpdir(), "mc-live-"));
const config = loadTestConfig({ CODEX_AUTH_FILE: undefined, CODEX_AUTH_DIR: root, FILE_STORAGE_PATH: root, OPENAI_API_KEY: undefined });
const credentials = new CodexCredentials(config);
const store = new MinecraftStore(root, 64 * 1024 ** 2);
const setup = testSetup(store);
const local = calciteProvider(root);
// Offline Calcite cannot verify another Java account. Only the test provider
// simulates the authenticated sender packet and the destination of a whisper.
const ownerTest = process.argv.includes("--owner");
const owner = { name: "Builder", uuid: "a".repeat(32) };
const privateReplies: string[] = [];
let batched = false;
let receive!: (frame: Frame) => Promise<void>;
function create() {
  return new MinecraftService(store, setup, {
    ...local,
    async open(bot, token, event, lost) {
      receive = event;
      const player = await local.open(bot, token, event, lost);
      return { ...player, async run(command, id) {
        if (ownerTest && command.op === "whisper") {
          assert.equal(command.player, owner.uuid);
          privateReplies.push(String(command.text));
          return true;
        }
        const result = await player.run(command, id);
        if (command.op === "script" && (result as { completed: number }).completed > 1) batched = true;
        return result;
      } };
    },
  }, (id, host, saved) => agents(config, credentials, id, host, saved), async user => user === 42);
}
async function waitForTask(condition: () => Promise<boolean>, seconds: number) {
  for (let i = 0; i < seconds * 5; i++) {
    if (await condition()) return;
    await delay(200);
  }
  throw new Error("Timed out waiting for the in-game test task.");
}
const service = create();
try {
  await setup.start(42);
  await delay(1400);
  const preview = await setup.preview(42, calciteAddress, ownerTest ? owner.name : "");
  console.log(preview.server.version, preview.server.motd);
  await setup.confirm(42, preview.key);
  const bot = (await store.load(42))!;
  await service.action(42, { action: "connect" });
  console.log("Joined with headless Horizon");
  // The world has only one whitelisted player. Inject the sender event at the
  // provider boundary and exercise real Codex generation and Horizon delivery.
  await receive({ event: "chat", name: "Visitor", uuid: "b".repeat(32), eventId: crypto.randomUUID(),
    at: Date.now(), text: "Hello astra! How are you?" });
  for (let n = 0; n < 30; n++) {
    await delay(1000);
    if ((await store.activity(42, bot.thread!, "chat")).some(e => e.kind === "reply")) break;
  }
  const replies = await store.activity(42, bot.thread!, "chat");
  assert(replies.some(e => e.kind === "reply"), "Expected a public reply");
  assert.equal((await service.snapshot(42)).messages.length, 0);
  console.log("Isolated public reply generated");
  const text = "Check the chest at -346,70,-30 using Terra in one script. Read only, leave everything in place. Save the confirmed counts to a CSV and tell me what you found. Mark the task done.";
  if (ownerTest) await receive({ event: "chat", ...owner, eventId: crypto.randomUUID(), at: Date.now(),
    authenticated: true, whisper: true, text });
  else await service.send(42, { text, requestId: crypto.randomUUID() });
  let last = 0;
  for (let n = 0; n < 180; n++) {
    await delay(1000);
    const snap = await service.snapshot(42);
    const history = await store.activity(42, bot.thread!, "all");
    for (const event of history.filter(e => e.id > last)) {
      console.log(event.kind, event.text.slice(0, 310));
      last = event.id;
    }
    if (snap.messages.some(m => m.kind === "bot") && !snap.busy) break;
    if (snap.messages.some(m => m.kind === "bot" && /couldn’t start|couldn’t finish|disconnected/i.test(m.text))) break;
  }
  const snap = await service.snapshot(42);
  assert(batched, "Expected Terra to run related steps in one Horizon script");
  assert(snap.files.length, "No report");
  assert(snap.terra?.some(m => m.role === "system" && m.text.trim()), "Missing readable Terra assignment");
  assert(!snap.terra?.some(m => m.role === "system" && /[A-Za-z0-9_+/=-]{96}/.test(m.text)), "Opaque agent assignment");
  assert.equal(snap.board?.player, "online");
  if (ownerTest) {
    assert(privateReplies.some(text => text.includes("16") && text.includes("48")), "Missing owner-only summary");
    console.log("Verified a private owner response with counts.");
  }
  const file = await store.file(42, bot.thread!, snap.files[0].id);
  console.log("Saved report", file.name, file.data.toString().slice(0, 380));
  assert.match(file.data.toString(), /oak[_ ]planks/i);
  assert.match(file.data.toString(), /stone[_ ]bricks/i);
  assert.match(file.data.toString(), /16/);
  assert.match(file.data.toString(), /48/);
  if (process.argv.includes("--rejoin")) {
    await service.action(42, { action: "disconnect" });
    const signal = new AbortController().signal;
    assert.equal((await service.snapshot(42)).board?.player, "offline");
    const before = await service.handle(42, { tool: "mc_status", args: {} }, signal) as { ownerDisconnectedAt: number; waitForOwner: boolean };
    assert(before.ownerDisconnectedAt && before.waitForOwner);
    await assert.rejects(service.handle(42, { tool: "mc_control", args: { action: "connect" } }, signal), /owner/);
    const since = snap.messages.at(-1)!.id;
    await service.send(42, { text: "Please join again for a new task. Have Terra inspect the chest at -346 70 -30 without moving anything. Save its position with the name and note in my next message. Write the verified counts in the journal and send the report here as a CSV. Stay connected.", requestId: crypto.randomUUID() });
    await waitForTask(async () => !!(await service.snapshot(42)).live, 15);
    await service.send(42, { text: "Use the exact location name and note from the attached file.", requestId: crypto.randomUUID(),
      files: [new File(["Name: Oak warehouse\nNote: West entrance"], "location.txt", { type: "text/plain" })] });
    await waitForTask(async () => {
      const current = await service.snapshot(42);
      return !current.busy && current.messages.some(m => m.id > since && m.kind === "bot");
    }, 120);
    const after = await store.load(42);
    required(after);
    const book = await readNotebook(await store.database(42), after);
    assert.equal(after.state.player, "online");
    assert(book.locations.some(place => place.name === "Oak warehouse" && place.note.includes("West entrance") && place.position.join(",") === "-346,70,-30"));
    assert.match(book.journal.text, /16/);
    assert.match(book.journal.text, /48/);
    const report = (await service.snapshot(42)).messages.find(m => m.kind === "bot" && m.id > since && m.files?.length);
    assert(report?.files?.some(file => file.name.endsWith(".csv")));
    console.log("PASS owner disconnect, blocked delayed join, task-driven rejoin, attachment while busy, notebook, journal and CSV");
  }
} finally {
  await service.action(42, { action: "disconnect" }).catch(() => {});
  await service.close();
  await rm(root, { recursive: true, force: true });
}
