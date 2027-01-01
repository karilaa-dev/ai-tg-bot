import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, readFile, rename, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

export const root = fileURLToPath(new URL("../", import.meta.url));
export const game = "26.4.1";
export const nightly = "nightly-2026-12-30-66610a2";
const horizon = "66610a21ef0f07dd79a9c333f58d96a10c3b4186";
export const hooks = ["Cargo.toml", "Cargo.lock", "horizon-mod.toml", "src/lib.rs", "src/navigation.rs", "src/builder_use.rs", "src/edit_guard.rs", "src/sneak_guard.rs", "src/boat.rs", "src/handshake.rs"];
export const cache = resolve(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "toybox-horizon", nightly);
export const nativeAsset = "toybox-horizon-linux-x86_64.tar.gz";
// Keep reusing this exact release across app updates until the native code changes.
export const runtime = {
  url: "https://github.com/karilaa-dev/ai-tg-bot/releases/download/v3.3.4/" + nativeAsset,
  sha256: "580557cd7427e31b40dfc5c32d6c7be26884b0d8592fcae16babbee00d808a95",
};

// https://github.com/luhnox/horizon-baritone/pull/4 plus f528305 and 1727b6e
// from the author's fork. Apply aim before clicks and restore it after movement.
// Change the commit, archive digest, native SDK and manifest pins together.
export const baritone = {
  url: "https://codeload.github.com/albertovillaosorno/horizon-baritone/tar.gz/1727b6e0117d0b5746b3276a8aaca4539846b4c9",
  sha256: "5c4612a1d8d4b83660206edebf2f7e9f15f41de30bfee7998be1ff0ab9641cb4",
  mod: "7488d35f5e7c32fe74c227c957b34fc1bf3a045d01c98550cd4cbb5ea77a40c7",
};

export async function digest(file: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

export async function download(asset: { url: string; sha256: string }, cache: string) {
  const file = join(cache, asset.sha256 + ".tar.gz");
  if (await digest(file).catch(() => "") === asset.sha256) return file;
  const response = await fetch(asset.url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok || !response.body) throw new Error(`Cannot download ${asset.url} (HTTP ${response.status})`);
  const tmp = file + "." + crypto.randomUUID();
  try {
    await pipeline(response.body, createWriteStream(tmp, { flags: "wx" }));
    if (await digest(tmp) !== asset.sha256) throw new Error("Checksum mismatch for " + asset.url);
    await rename(tmp, file);
    return file;
  } finally { await rm(tmp, { force: true }); }
}

export async function verifyRuntime(path: string) {
  const record = JSON.parse(await readFile(join(path, "native-mods.json"), "utf8"));
  const mods = new Map<string, string>(record.mods.map((m: { id: string; sha256: string }) => [m.id, m.sha256]));
  if (record.horizon !== horizon || record.base !== nightly || record.mods.length !== 2 ||
    mods.get("baritone") !== baritone.mod || !mods.has("toybox_identity") || record.left_out.length ||
    await digest(join(path, "horizon-ctl")) !== "eec42409b662dc9091273835758c14aa3e77c2fed25c2c4ed11fee64b550ddf5")
    throw new Error("Expected the pinned Horizon client, Baritone with the aim fixes and Toybox hooks.");
  for (const file of hooks) {
    if (await digest(join(path, "horizon-native-mods/toybox_identity", file)) !== await digest(join(root, "minecraft/identity", file)))
      throw new Error("The cached player uses different Toybox hooks. Use a matching Horizon release.");
  }
  for (const name of ["libhorizon_baritone.so", "libtoybox_identity.so", "libhorizon_patch.so"]) {
    const row = record.libraries.find((lib: { file: string }) => lib.file === name);
    if (!row || await digest(join(path, name)) !== row.sha256) throw new Error("Invalid native library " + name);
  }
}

// The prerelease file and public download must contain exactly the same bytes.
export async function releaseArchive(local?: string, directory = cache) {
  if (local) {
    if (await digest(local) !== runtime.sha256) throw new Error("Invalid Horizon native archive checksum.");
    return resolve(local);
  }
  await mkdir(directory, { recursive: true, mode: 0o700 });
  return download(runtime, directory);
}
