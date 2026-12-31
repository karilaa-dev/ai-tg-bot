import { createHash } from "node:crypto";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { prepare } from "../../scripts/build-minecraft.js";
import { baritone, download, verifyRuntime } from "../../scripts/horizon.js";

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "player-")); });
afterEach(async () => {
  vi.unstubAllGlobals();
  await rm(root, { recursive: true, force: true });
});

it("rejects a substituted Baritone PR before any source is extracted or trusted", async () => {
  const fetch = vi.fn(async () => new Response("wrong source"));
  vi.stubGlobal("fetch", fetch);
  await expect(download(baritone, root)).rejects.toThrow("Checksum mismatch");
  expect(fetch).toHaveBeenCalledWith(
    expect.stringMatching(/^https:\/\/codeload\.github\.com\/luhnox\/horizon-baritone\/tar\.gz\/[a-f0-9]{40}$/),
    expect.anything(),
  );
  expect(await readdir(root)).toEqual([]);
});

it("checks cached inputs and replaces a damaged download only after verification", async () => {
  const contents = "pinned launcher";
  const asset = { url: "https://example.org/test", sha256: createHash("sha256").update(contents).digest("hex") };
  const fetch = vi.fn(async () => new Response(contents));
  vi.stubGlobal("fetch", fetch);
  const file = await download(asset, root);
  expect(await download(asset, root)).toBe(file);
  expect(fetch).toHaveBeenCalledTimes(1);
  await writeFile(file, "changed");
  await download(asset, root);
  expect(fetch).toHaveBeenCalledTimes(2);
  expect(await readFile(file, "utf8")).toBe(contents);
});

it("does not fall back to a plain Horizon build when the launcher leaves out a mod", async () => {
  await writeFile(join(root, "native-mods.json"), JSON.stringify({
    base: "nightly-2026-12-30-66610a2", horizon: "66610a21ef0f07dd79a9c333f58d96a10c3b4186",
    mods: [{ id: "toybox_identity" }], left_out: ["baritone"],
  }));
  await expect(verifyRuntime(root)).rejects.toThrow("Baritone PR #4");
});

it("refuses missing resources, mismatched Minecraft versions and tampered offline builds before compilation", async () => {
  const fetch = vi.fn();
  vi.stubGlobal("fetch", fetch);
  const out = join(root, "out");
  await expect(prepare(out, undefined, "")).rejects.toThrow("MINECRAFT_HORIZON_RESOURCES");
  await writeFile(join(root, "horizon-resources.json"), JSON.stringify({ minecraft: "26.3" }));
  await expect(prepare(out, undefined, root)).rejects.toThrow("26.4.1");
  await writeFile(join(root, "SHA256SUMS"), "0".repeat(64) + "  horizon.tar.gz\n");
  await writeFile(join(root, "horizon.tar.gz"), "changed");
  await expect(prepare(out, root)).rejects.toThrow("Invalid player checksum");
  expect(await readdir(out)).toEqual([]);
  expect(fetch).not.toHaveBeenCalled();
});
