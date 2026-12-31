import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { prepare } from "../../scripts/build-minecraft.js";

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "player-")); });
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
});

it("rejects a substituted release binary before packaging it", async () => {
  const download = vi.fn(async () => new Response("wrong binary"));
  vi.stubGlobal("fetch", download);
  await expect(prepare(root)).rejects.toThrow("Invalid player checksum for player-778");
  expect(download).toHaveBeenCalledWith(
    expect.stringMatching(/^https:\/\/github\.com\/karilaa-dev\/toybox-azalea\/releases\/download\/v[^/]+\/player-778$/),
    expect.anything(),
  );
  const [version] = await readdir(root);
  expect(await readdir(join(root, version))).toEqual([]);
});

it("verifies local builds offline and preserves valid cached files after a source mismatch", async () => {
  const download = vi.fn();
  vi.stubGlobal("fetch", download);
  const names = ["player-778", "player-779", "relay.py"];
  const hashes = names.map(name => createHash("sha256").update(name).digest("hex") + "  " + name + "\n");
  for (const name of names) await writeFile(join(root, name), name);
  await writeFile(join(root, "SHA256SUMS"), hashes.join(""));
  const dir = await prepare(join(root, "out"), root);
  expect(await readFile(join(dir, "SHA256SUMS"), "utf8")).toBe(hashes.join(""));
  expect((await stat(join(dir, "player-779"))).mode & 0o111).toBe(0o111);
  await writeFile(join(root, "player-779"), "changed");
  await expect(prepare(join(root, "out"), root)).rejects.toThrow("Invalid player checksum for player-779");
  expect(await readFile(join(dir, "player-779"), "utf8")).toBe("player-779");
  expect(download).not.toHaveBeenCalled();
});
