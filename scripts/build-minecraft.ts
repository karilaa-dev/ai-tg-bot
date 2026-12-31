import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { buildNative, digest, root, verifyRuntime } from "./horizon.js";

const files = ["horizon.tar.gz", "relay.mjs", "SHA256SUMS"];
const base = "node:24-trixie-slim";
const destination = "/opt/horizon";
const install = [
  "cd " + destination,
  "sha256sum -c SHA256SUMS",
  "apt-get update",
  "apt-get install -y --no-install-recommends libasound2t64 libudev1 ca-certificates",
  "rm -rf /var/lib/apt/lists/*",
  "tar -xzf horizon.tar.gz",
  "rm horizon.tar.gz",
  "node --check relay.mjs",
  "./horizon-client --launch-api >/dev/null",
  "mkdir -p /minecraft",
].join(" && ");
const dockerfile = ["FROM " + base, "WORKDIR " + destination, "COPY " + files.join(" ") + " ./", "RUN " + install, ""].join("\n");

// The result can be reused offline, including after a nightly leaves GitHub.
// Always rebundle the relay with the worker's exact gameplay grammar.
export async function prepare(directory: string, input?: string, resources = process.env.MINECRAFT_HORIZON_RESOURCES) {
  if (!input && !resources) throw new Error("Set MINECRAFT_HORIZON_RESOURCES to prepared Java 26.4.1 resources, or MINECRAFT_PLAYER_DIR to a previous build.");
  await mkdir(directory, { recursive: true });
  const stage = await mkdtemp(resolve(directory, ".stage-"));
  try {
    const archive = join(stage, files[0]);
    if (input) {
      const manifest = await readFile(resolve(input, "SHA256SUMS"), "utf8");
      const expected = manifest.match(/^([0-9a-f]{64})  horizon\.tar\.gz$/m)?.[1];
      if (!expected) throw new Error("Missing checksum for horizon.tar.gz");
      await copyFile(resolve(input, files[0]), archive);
      if (await digest(archive) !== expected) throw new Error("Invalid player checksum for horizon.tar.gz");
    } else await buildNative(stage, resources!);
    const bundle = await Bun.build({ entrypoints: [join(root, "minecraft/runtime/relay.ts")], target: "node", format: "esm" });
    if (!bundle.success) throw new AggregateError(bundle.logs, "Cannot bundle Horizon relay.");
    await writeFile(join(stage, "relay.mjs"), new Uint8Array(await bundle.outputs[0].arrayBuffer()));
    const manifest = (await Promise.all(files.slice(0, 2).map(async name => (await digest(join(stage, name))) + "  " + name + "\n"))).join("");
    const output = resolve(directory, createHash("sha256").update(manifest).update(dockerfile).digest("hex").slice(0, 16));
    const build = join(stage, "build");
    const player = join(build, "player");
    await mkdir(player, { recursive: true });
    execFileSync("tar", ["-xzf", archive, "-C", player]);
    await verifyRuntime(player);
    await copyFile(join(stage, "relay.mjs"), join(player, "relay.mjs"));
    for (const name of files.slice(0, 2)) await rename(join(stage, name), join(build, name));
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
      command: ["sleep", "600"], timeoutMs: 600_000, includeOidcIdentityToken: false,
    });
    try {
      const make = await box.exec(["mkdir", "-p", destination]);
      if (await make.wait() !== 0) throw new Error("Cannot prepare Horizon directory");
      for (const name of files) await box.filesystem.copyFromLocal(join(output, name), destination + "/" + name);
      const check = await box.exec(["sh", "-ec", install]);
      if (await check.wait() !== 0) throw new Error("Runtime verification failed");
      const image = await box.snapshotFilesystem();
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
