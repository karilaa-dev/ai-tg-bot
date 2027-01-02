import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { digest, game, releaseArchive, root, verifyRuntime } from "./horizon.js";

const files = ["horizon.tar.gz", "relay.mjs", "workspace.py", "play.py", "SHA256SUMS"];
const base = "node:24-trixie-slim";
const destination = "/opt/horizon";
const install = [
  "sha256sum -c SHA256SUMS",
  "apt-get update",
  "apt-get install -y --no-install-recommends libasound2t64 libudev1 ca-certificates python3 bubblewrap util-linux",
  "install -D -m 644 -t /usr/local/libexec workspace.py play.py",
  "python3 -I -m py_compile /usr/local/libexec/workspace.py /usr/local/libexec/play.py",
  "rm -rf /var/lib/apt/lists/*",
  "tar -xzf horizon.tar.gz",
  "rm horizon.tar.gz",
  "node --check relay.mjs",
  "./horizon-client --launch-api >/dev/null",
];
const dockerfile = ["FROM " + base, "WORKDIR " + destination, "COPY " + files.join(" ") + " ./", "RUN " + install.join(" && "), ""].join("\n");

async function addResources(resources: string, player: string) {
  const manifest = JSON.parse(await readFile(resolve(resources, "horizon-resources.json"), "utf8"));
  if (manifest.minecraft !== game || manifest.client_sha256 !== "32a48281531d930e37901a7dda4bfa945f4ad92cbd3bd00308bfcc63a52809a1")
    throw new Error("Prepare your Minecraft Java 26.4.1 resources with Horizon first.");

  // Only Horizon's generated resources. Exclude logs, audio and user data.
  const names = `assets data worldgen biome-parameters pack.png asset-index.json attributes.json
    block-behaviours.json block-tags.json cached-collision.nbt command-registries.json commands.json
    creative-inventory.json damage-catalog.json damage-tags.json damage-types.json datafix-tables.json
    entity-models.json entity-types.json facts.json gameplay-facts.json horizon-prepare.json horizon-resources.json
    items.json landing-definitions.json mob-data.json model-states.json movement-properties.nbt occlusion.nbt
    player-float-ids.json registries.json render-definitions.json`.split(/\s+/);
  const staged = join(player, "resources");
  await mkdir(staged);
  execFileSync("cp", ["-a", "--reflink=auto", ...names.map(n => resolve(resources, n)), staged]);
  execFileSync("find", [staged, "(", "-type", "l", "-o", "-iname", "*.ogg", "-o", "-iname", "*.wav", "-o", "-iname", "*.mp3", ")", "-delete"]);
}

// The result can be reused offline, including after a nightly leaves GitHub.
// Always rebundle the relay with the worker's gameplay controls.
export async function prepare(directory: string, input?: string, resources = process.env.MINECRAFT_HORIZON_RESOURCES,
  native = process.env.MINECRAFT_HORIZON_NATIVE) {
  if (!input && !resources) throw new Error("Set MINECRAFT_HORIZON_RESOURCES to prepared Java 26.4.1 resources, or MINECRAFT_PLAYER_DIR to a previous build.");
  await mkdir(directory, { recursive: true });
  const stage = await mkdtemp(resolve(directory, ".stage-"));
  try {
    const archive = join(stage, files[0]);
    const build = join(stage, "build");
    const player = join(build, "player");
    await mkdir(player, { recursive: true });
    if (input) {
      const manifest = await readFile(resolve(input, "SHA256SUMS"), "utf8");
      const expected = manifest.match(/^([0-9a-f]{64})  horizon\.tar\.gz$/m)?.[1];
      if (!expected) throw new Error("Missing checksum for horizon.tar.gz");
      await copyFile(resolve(input, files[0]), archive);
      if (await digest(archive) !== expected) throw new Error("Invalid player checksum for horizon.tar.gz");
      execFileSync("tar", ["-xzf", archive, "-C", player]);
    } else {
      await addResources(resources!, player);
      execFileSync("tar", ["-xzf", await releaseArchive(native), "-C", player]);
      execFileSync("tar", ["-czf", archive, "-C", player, "."]);
    }
    await verifyRuntime(player);
    const bundle = await Bun.build({ entrypoints: [join(root, "minecraft/runtime/relay.ts")], target: "node", format: "esm" });
    if (!bundle.success) throw new AggregateError(bundle.logs, "Cannot bundle Horizon relay.");
    await writeFile(join(stage, "relay.mjs"), new Uint8Array(await bundle.outputs[0].arrayBuffer()));
    await copyFile(join(root, "modal-template/workspace.py"), join(stage, "workspace.py"));
    await copyFile(join(root, "minecraft/runtime/play.py"), join(stage, "play.py"));
    const manifest = (await Promise.all(files.slice(0, -1).map(async name => (await digest(join(stage, name))) + "  " + name + "\n"))).join("");
    const output = resolve(directory, createHash("sha256").update(manifest).update(dockerfile).digest("hex").slice(0, 16));
    await copyFile(join(stage, "relay.mjs"), join(player, "relay.mjs"));
    for (const name of files.slice(0, -1)) await rename(join(stage, name), join(build, name));
    await writeFile(join(build, "SHA256SUMS"), manifest);
    await writeFile(join(build, "Dockerfile"), dockerfile);
    await writeFile(join(build, ".dockerignore"), "player/\n");
    try { await rename(build, output); }
    catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOTEMPTY") throw e;
      execFileSync("sha256sum", ["-c", "--status"], { cwd: output, input: manifest });
    }
    return output;
  } finally { await rm(stage, { recursive: true, force: true }); }
}

async function publish(output: string) {
  const { ModalClient } = await import("modal");
  const modal = new ModalClient();
  try {
    const app = await modal.apps.fromName(process.env.MODAL_APP_NAME ?? "ai-tg-bot");
    const box = await modal.sandboxes.create(app, modal.images.fromRegistry(base), {
      runtime: "vm", command: ["sleep", "600"], timeoutMs: 600_000, includeOidcIdentityToken: false,
    });
    try {
      const make = await box.exec(["mkdir", "-p", destination]);
      if (await make.wait() !== 0) throw new Error("Cannot prepare Horizon directory");
      for (const name of files) await box.filesystem.copyFromLocal(join(output, name), destination + "/" + name);
      for (const step of install) {
        const check = await box.exec(["sh", "-ec", "cd " + destination + " && " + step]);
        const [code] = await Promise.all([check.wait(), check.stdout.readText(), check.stderr.readText()]);
        if (code !== 0) throw new Error("Horizon image step failed (" + code + "): " + step);
      }
      // This is a release image. It must stay usable between app releases.
      const image = await box.snapshotFilesystem({ ttlMs: null, timeoutMs: 180_000 });
      console.log("MINECRAFT_IMAGE_ID=" + image.imageId);
    } finally { await box.terminate({ wait: true }); }
  } finally { modal.close(); }
}

if (import.meta.main) {
  if (process.argv.includes("--dockerfile")) process.stdout.write(dockerfile);
  else {
    const output = await prepare(resolve(root, "dist/minecraft"), process.env.MINECRAFT_PLAYER_DIR);
    if (process.argv.includes("--publish")) await publish(output);
    else console.log(output);
  }
}
