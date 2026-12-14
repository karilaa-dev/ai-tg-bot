import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { FileNotFoundError, Sandbox } from "e2b";
import { z } from "zod";
import type { AppConfig } from "../../config.js";
import type { ChatWorkspace } from "../../db/repos/modalWorkspaces.js";
import { sha256Hex } from "../../files/hash.js";
import { maxStoredFileBytes } from "../../files/limits.js";
import { LocalFileStore } from "../../files/localStore.js";
import { shellJoin } from "../../util/shell.js";
import { checked, RUNNER, type Machine } from "../client.js";
import { checkLegacyOwner, type LegacyChat } from "./plan.js";

const SHA = z.string().regex(/^[a-f0-9]{64}$/);
const Manifest = z.object({
  sha256: SHA,
  files: z.number().int().nonnegative(),
  bytes: z.number().int().nonnegative(),
  snapshots: z.record(SHA, z.number().int().nonnegative()),
  quarantinedLinks: z.number().int().nonnegative().optional(),
});
type Manifest = z.infer<typeof Manifest>;
export interface Proof { digest: string; files: number; bytes: number; quarantinedLinks?: number }

function proof(manifest: Manifest): Proof {
  const { sha256, files, bytes, snapshots } = manifest;
  // The helper covers the metadata file in sha256. Keep the original receipt
  // format so that a transfer interrupted on a later chat can resume.
  return { digest: sha256Hex(JSON.stringify([sha256, files, bytes, Object.entries(snapshots).sort()])),
    files, bytes, quarantinedLinks: manifest.quarantinedLinks };
}

const TRANSFER_MS = 45 * 60_000;
const program = () => readFile(new URL("transfer.py", import.meta.url), "utf8");
const linkArgs = (quarantine: boolean) => quarantine ? ["--quarantine-external-links"] : [];

export interface LegacyReader {
  check(chat: LegacyChat): Promise<void>;
  copy(chat: LegacyChat, row: ChatWorkspace, machine: Machine): Promise<Proof>;
}

export class E2BReader implements LegacyReader {
  private readonly options;
  constructor(private readonly config: AppConfig, private readonly quarantineExternalLinks = false) {
    if (!config.E2B_API_KEY) throw new Error("Offline imports require E2B_API_KEY.");
    this.options = { apiKey: config.E2B_API_KEY, requestTimeoutMs: config.E2B_REQUEST_TIMEOUT_MS };
  }

  async check(chat: LegacyChat) {
    if (!chat.sandbox_id) throw new Error("No E2B source.");
    const info = await Sandbox.getInfo(chat.sandbox_id, this.options);
    checkLegacyOwner(this.config.SANDBOX_DEPLOYMENT_ID, chat, info);
  }

  async copy(chat: LegacyChat, row: ChatWorkspace, machine: Machine) {
    const sourceId = chat.sandbox_id;
    if (!sourceId) throw new Error("Missing source.");
    const token = randomUUID();
    const archive = `/tmp/chat-${token}.tgz`;
    const helper = await program();
    await this.check(chat);
    let source: Sandbox;
    try {
      source = await Sandbox.connect(sourceId, { ...this.options, timeoutMs: TRANSFER_MS + 5 * 60_000 });
      const live = await source.getInfo({ requestTimeoutMs: this.options.requestTimeoutMs });
      checkLegacyOwner(this.config.SANDBOX_DEPLOYMENT_ID, chat, live, "running");
    } catch (error) {
      // A connection error may arrive after E2B has resumed the VM. Recheck
      // ownership and state before touching a source without a live handle.
      const info = await Sandbox.getInfo(sourceId, this.options);
      if (info.state === "running") {
        checkLegacyOwner(this.config.SANDBOX_DEPLOYMENT_ID, chat, info, "running");
        await Sandbox.pause(sourceId, { ...this.options, mode: "full" });
        await this.check(chat);
      }
      throw error;
    }
    try {
      const command = ["python3", "-I", "-c", helper, "export", token, ...linkArgs(this.quarantineExternalLinks)];
      const result = await source.commands.run(shellJoin(command), {
        cwd: "/", user: "root", timeoutMs: TRANSFER_MS, requestTimeoutMs: TRANSFER_MS,
      });
      if (result.exitCode !== 0) throw new Error("E2B workspace export failed.");
      const manifest = Manifest.parse(JSON.parse(result.stdout));
      const stream = await source.files.read(archive, { format: "stream", user: "root", streamIdleTimeoutMs: 120_000 });
      try {
        return await importArchive(this.config, chat, row, machine, manifest, stream, this.quarantineExternalLinks);
      } finally {
        await stream.cancel().catch(() => undefined);
      }
    } finally {
      // Never kill or delete an old sandbox. A failed import must leave its
      // source paused, even if cleanup of the disposable archive fails.
      try { await source.files.remove(archive, { user: "root" }); }
      catch (error) {
        // If export failed before creating the archive, preserve the original
        // error. Other cleanup errors still need operator attention.
        if (!(error instanceof FileNotFoundError)) throw error;
      }
      finally {
        await source.pause({ mode: "full" });
        await this.check(chat);
      }
    }
  }
}

export async function importArchive(
  config: AppConfig, chat: LegacyChat, row: ChatWorkspace, machine: Machine,
  exported: Manifest, stream: ReadableStream<Uint8Array>, quarantineExternalLinks = false,
): Promise<Proof> {
  const expected = Manifest.parse(exported);
  if (expected.quarantinedLinks && !quarantineExternalLinks) throw new Error("Unexpected external link metadata.");
  const result = await machine.run(["/usr/bin/python3", "-I", "-c", await program(), "import",
    row.thread_id, row.workspace_id, expected.sha256, ...linkArgs(quarantineExternalLinks)], TRANSFER_MS, stream);
  const received = Manifest.parse(JSON.parse(checked(result).toString()));
  if ((expected.quarantinedLinks ?? 0) !== (received.quarantinedLinks ?? 0)) throw new Error("External link count mismatch.");
  // Older E2B file locators can reference mutable workspace paths or snapshots
  // that were pruned. Rebuild only from a byte-exact host copy, never by name.
  const store = new LocalFileStore(config.FILE_STORAGE_PATH, maxStoredFileBytes(config));
  for (const source of chat.sources) {
    const digest = source.content_sha256;
    if (expected.snapshots[digest] !== undefined) {
      if (expected.snapshots[digest] !== source.size) throw new Error("Snapshot size mismatch.");
      continue;
    }
    const local = await store.read(source.file_id, undefined, maxStoredFileBytes(config));
    if (sha256Hex(local) !== digest || local.length !== source.size) throw new Error("Missing or corrupt local fallback.");
    if (received.snapshots[digest] === undefined) {
      checked(await machine.run([...RUNNER, "snapshot", row.thread_id, row.workspace_id,
        String(local.length), digest], config.TELEGRAM_FILE_RESTORE_TIMEOUT_MS, local));
      received.snapshots[digest] = local.length;
      received.files++;
      received.bytes += local.length;
    }
    expected.snapshots[digest] = source.size;
    expected.files++;
    expected.bytes += source.size;
  }
  if (proof(received).digest !== proof(expected).digest) throw new Error("Archive contents failed verification.");
  return proof(expected);
}

export async function verifyCopy(machine: Machine, row: ChatWorkspace): Promise<Proof> {
  const result = await machine.run(["/usr/bin/python3", "-I", "-c", await program(), "verify",
    row.thread_id, row.workspace_id, ""], TRANSFER_MS);
  return proof(Manifest.parse(JSON.parse(checked(result).toString())));
}
