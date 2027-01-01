import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { baritone, cache, digest, download, game, hooks, nativeAsset, nightly, root, verifyRuntime } from "./horizon.js";

const launcher = {
  url: "https://github.com/horizon-rust/horizon/releases/download/launcher%400.2.175/horizon-launcher-linux-x86_64.tar.gz",
  sha256: "f07586582dbe1ce350b6e87f5c67ba6b2aeed2cc4b5d64ee18f376f4835d6c37",
};

// Release builder only. Never import this into the worker or the image builder.
async function compile(stage: string) {
  if (process.platform !== "linux" || process.arch !== "x64") throw new Error("Build Horizon on Linux x86-64.");
  const home = join(cache, "compiler");
  const versions = join(home, "versions");
  await mkdir(home, { recursive: true, mode: 0o700 });
  const group = join(stage, "mods");
  await mkdir(join(group, "baritone"), { recursive: true });
  execFileSync("tar", ["-xzf", await download(baritone, cache), "--strip-components=1", "-C", join(group, "baritone")]);
  // The pinned Baritone revision needs its ledge search to advance while paused and its launch
  // movement to use the same fall limits as that search.
  // Named following needs the remote profile, since players normally have no custom name.
  // Farm pickups must stay inside the field. Additive builds must
  // consider reachable overhead faces from a step.
  for (const patch of ["baritone-elytra.patch", "baritone-follow.patch", "baritone-mud.patch", "baritone-builder.patch", "baritone-farm.patch"]) {
    execFileSync("patch", ["-p1", "--fuzz=0", "--batch", "-i", join(root, "minecraft", patch)], {
      cwd: join(group, "baritone"),
    });
  }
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
      HORIZON_LAUNCHER_NO_SELF_UPDATE: "1", HORIZON_NO_AUDIO: "1", TMPDIR: stage, CARGO_BUILD_JOBS: "2", RAYON_NUM_THREADS: "2" },
  });
  const base = join(versions, nightly);
  if (!await stat(join(base, ".installed")).catch(() => false)) launch("install", nightly, "--download-only");
  // Horizon's own compile-only fixture (tools/ci/nightly_mod_compat.py).
  // The launcher checks these two files even though native builds never
  // start the game. Neither the fixture nor any game resources ship here.
  const fixture = join(base, ".local/horizon-client", game);
  await mkdir(fixture, { recursive: true });
  for (const name of ["horizon-resources.json", "registries.json"])
    await writeFile(join(fixture, name), "{}");
  const build = launch("native-build", group, "--version", nightly, "--trust-native-code", "--json");
  const id = build.match(/\bnative-66610a2-[0-9a-f]+\b/)?.[0];
  if (!id) throw new Error("Horizon did not select a native build.");
  const native = join(versions, id);
  await verifyRuntime(native);
  return native;
}

export async function packNative(native: string, archive: string) {
  const libs = (await readdir(native)).filter(name => /^lib[\w-]+\.so$/.test(name));
  execFileSync("tar", ["--sort=name", "--owner=0", "--group=0", "--mtime=@0", "-czf", archive,
    "-C", native, "horizon-client", "horizon-ctl", ...libs, "horizon-wasm-std.wasm",
    "native-mods.json", "horizon-native-mods", "LICENSE", "LICENSES"]);
  await writeFile(archive + ".sha256", await digest(archive) + "  " + nativeAsset + "\n");
}

if (import.meta.main) {
  const out = resolve(root, "dist/minecraft");
  await mkdir(out, { recursive: true });
  const stage = await mkdtemp(join(out, ".native-"));
  try {
    await packNative(await compile(stage), join(stage, nativeAsset));
    for (const name of [nativeAsset, nativeAsset + ".sha256"])
      await rename(join(stage, name), join(out, name));
    console.log(join(out, nativeAsset));
  } finally { await rm(stage, { recursive: true, force: true }); }
}
