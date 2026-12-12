import { createHash, type Hash } from "node:crypto";
import type { BigIntStats } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { SessionManager } from "@earendil-works/pi-coding-agent";

interface VerifiedTranscript {
  revision: string;
  leaf: string | null;
  count: number;
  hash?: Hash;
}

/** Only trust revisions checked against this manager. A lease can end after
 * ownership changes, so its release must never mark a file as verified. */
export class TranscriptCache {
  private verified?: VerifiedTranscript;

  constructor(private readonly local: SessionManager) {}

  hasConversation(): boolean {
    return !!this.verified || this.local.getBranch().some(entry => entry.type === "message"
      && (entry.message.role === "user" || entry.message.role === "assistant"));
  }

  async revalidate(file: string, stat: BigIntStats): Promise<SessionManager> {
    const revision = fileRevision(stat);
    const prior = this.verified;
    const leaf = this.local.getLeafId(), count = this.local.getEntryCount();
    if (prior?.revision === revision && prior.leaf === leaf && prior.count === count) return this.local;

    // Small files are cheaper to parse directly. For large files, verify
    // appends without parsing every historical attachment on the main thread.
    const hash = stat.size >= 1024n * 1024n ? await hashTranscript(file) : undefined;
    if (hash && fileRevision(await fs.stat(file, { bigint: true })) !== revision) {
      throw new Error("Pi session changed while being read.");
    }
    if (!hash || !prior?.hash || count <= prior.count || !matchesAppend(this.local, prior.count, prior.hash, hash)) {
      const saved = SessionManager.open(file, path.dirname(file), process.cwd());
      if (!sameTranscript(this.local, saved)) return saved;
    }
    this.verified = { revision, leaf, count, hash };
    return this.local;
  }
}

// Pi entries are append-only. The bytes on disk must match the last verified
// prefix plus every new local entry. A matching tail alone is insufficient.
function matchesAppend(local: SessionManager, count: number, prefix: Hash, actual: Hash): boolean {
  const suffix = local.getEntries().slice(count);
  if (suffix.at(-1)?.id !== local.getLeafId()) return false;
  const expected = prefix.copy();
  for (const entry of suffix) expected.update(JSON.stringify(entry) + "\n");
  return expected.digest().equals(actual.copy().digest());
}

function fileRevision(stat: BigIntStats): string {
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(":");
}

// Keep large image-heavy sessions off Pi's synchronous JSONL parser on normal
// follow-ups. Bound temporary memory and yield between chunks for other chats.
async function hashTranscript(file: string): Promise<Hash> {
  const handle = await fs.open(file, "r");
  try {
    const hash = createHash("sha256");
    const buffer = Buffer.allocUnsafe(512 * 1024);
    for (;;) {
      const { bytesRead } = await handle.read(buffer);
      if (!bytesRead) return hash;
      hash.update(buffer.subarray(0, bytesRead));
    }
  } finally {
    await handle.close();
  }
}

function sameTranscript(local: SessionManager, saved: SessionManager): boolean {
  if (local.getSessionId() !== saved.getSessionId()) return false;
  if (local.getLeafId() !== saved.getLeafId() || local.getEntryCount() !== saved.getEntryCount()) return false;
  // A replacement can retain entry IDs while changing content. Pi's JSONL
  // serialization also drops optional undefined properties on a round trip.
  const onDisk = saved.getEntries();
  return local.getEntries().every((entry, index) => isDeepStrictEqual(entry, onDisk[index])
    || JSON.stringify(entry) === JSON.stringify(onDisk[index]));
}
