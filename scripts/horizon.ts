import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { copyFile, mkdir, readFile, readdir, rename, rm, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";

export const root = fileURLToPath(new URL("../", import.meta.url));
const game = "26.4.1";
const nightly = "nightly-2026-12-30-66610a2";
const horizon = "66610a21ef0f07dd79a9c333f58d96a10c3b4186";
const hooks = ["Cargo.toml", "Cargo.lock", "horizon-mod.toml", "src/lib.rs", "src/navigation.rs", "src/handshake.rs"];
const launcher = {
  url: "https://github.com/horizon-rust/horizon/releases/download/launcher%400.2.175/horizon-launcher-linux-x86_64.tar.gz",
  sha256: "f07586582dbe1ce350b6e87f5c67ba6b2aeed2cc4b5d64ee18f376f4835d6c37",
};
// https://github.com/luhnox/horizon-baritone/pull/4. The PR uses game internals.
// Change the commit, archive digest, native SDK and manifest pins together.
export const baritone = {
  url: "https://codeload.github.com/luhnox/horizon-baritone/tar.gz/51ab69cc0e29c92fbface69886d141c45dee0cf4",
  sha256: "f33d91aa9aaf090123e15e44ab8cfe047e560cb11989570e2f219594006895df",
  mod: "b24e7d838b4c716b9c322c1a1b6b100a354f0d455bd78ad0dbef5527e3441afb",
};

export async function digest(file: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

export async function download(asset: typeof launcher, cache: string) {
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
    throw new Error("Expected the pinned Horizon client, Baritone PR #4 and Toybox hooks.");
  for (const file of hooks) {
    if (await digest(join(path, "horizon-native-mods/toybox_identity", file)) !== await digest(join(root, "minecraft/identity", file)))
      throw new Error("The cached player uses different Toybox hooks. Rebuild with MINECRAFT_HORIZON_RESOURCES.");
  }
  for (const name of ["libhorizon_baritone.so", "libtoybox_identity.so", "libhorizon_patch.so"]) {
    const row = record.libraries.find((lib: { file: string }) => lib.file === name);
    if (!row || await digest(join(path, name)) !== row.sha256) throw new Error("Invalid native library " + name);
  }
}

export async function buildNative(stage: string, resources: string) {
  if (process.platform !== "linux" || process.arch !== "x64") throw new Error("Build the Horizon player on Linux x86-64.");
  const manifest = JSON.parse(await readFile(resolve(resources, "horizon-resources.json"), "utf8"));
  if (manifest.minecraft !== game || manifest.client_sha256 !== "32a48281531d930e37901a7dda4bfa945f4ad92cbd3bd00308bfcc63a52809a1")
    throw new Error("Prepare your Minecraft Java 26.4.1 resources with Horizon first.");

  const cache = resolve(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "toybox-horizon", nightly);
  const home = join(cache, "launcher");
  const versions = join(home, "versions");
  await mkdir(home, { recursive: true, mode: 0o700 });
  const group = join(stage, "mods");
  await mkdir(join(group, "baritone"), { recursive: true });
  execFileSync("tar", ["-xzf", await download(baritone, cache), "--strip-components=1", "-C", join(group, "baritone")]);
  execFileSync("tar", ["-xzf", await download(launcher, cache), "-C", stage, "horizon-launcher"]);
  // Trust only the checked PR tree and these project files, never other mods
  // installed in a developer's personal launcher or a local build directory.
  for (const file of hooks) {
    const target = join(group, "identity", file);
    await mkdir(dirname(target), { recursive: true });
    await copyFile(join(root, "minecraft/identity", file), target);
  }
  const launch = (...args: string[]) => execFileSync(join(stage, "horizon-launcher"), args, {
    encoding: "utf8", cwd: stage, timeout: 1_800_000, stdio: ["ignore", "pipe", "inherit"],
    env: { PATH: process.env.PATH, HOME: cache, HORIZON_LAUNCHER_HOME: home, HORIZON_HOME: join(cache, "game"),
      TMPDIR: stage, CARGO_BUILD_JOBS: "2", RAYON_NUM_THREADS: "2" },
  });
  const base = join(versions, nightly);
  if (!await stat(join(base, ".installed")).catch(() => false)) launch("install", nightly, "--download-only");
  const client = join(base, ".local/horizon-client");
  await mkdir(client, { recursive: true });
  const prepared = join(client, game);
  // Only Horizon's generated resources. Exclude logs, audio and user data.
  const names = `assets data worldgen biome-parameters pack.png asset-index.json attributes.json
    block-behaviours.json block-tags.json cached-collision.nbt command-registries.json commands.json
    creative-inventory.json damage-catalog.json damage-tags.json damage-types.json datafix-tables.json
    entity-models.json entity-types.json facts.json gameplay-facts.json horizon-prepare.json horizon-resources.json
    items.json landing-definitions.json mob-data.json model-states.json movement-properties.nbt occlusion.nbt
    player-float-ids.json registries.json render-definitions.json`.split(/\s+/);
  const staged = join(stage, "resources");
  await mkdir(staged);
  execFileSync("cp", ["-a", "--reflink=auto", ...names.map(n => resolve(resources, n)), staged]);
  execFileSync("find", [staged, "(", "-type", "l", "-o", "-iname", "*.ogg", "-o", "-iname", "*.wav", "-o", "-iname", "*.mp3", ")", "-delete"]);
  if (!await stat(prepared).catch(() => false)) execFileSync("cp", ["-a", "--reflink=auto", staged, prepared]);
  const build = launch("native-build", group, "--version", nightly, "--trust-native-code", "--json");
  const id = build.match(/\bnative-66610a2-[0-9a-f]+\b/)?.[0];
  if (!id) throw new Error("Horizon did not select a native build.");
  const native = join(versions, id);
  await verifyRuntime(native);
  const libs = (await readdir(native)).filter(name => /^lib[\w-]+\.so$/.test(name));
  execFileSync("tar", ["-czf", join(stage, "horizon.tar.gz"), "-C", native, "horizon-client", "horizon-ctl", ...libs,
    "horizon-wasm-std.wasm", "native-mods.json", "horizon-native-mods", "LICENSE", "LICENSES", "-C", stage, "resources"]);
}
