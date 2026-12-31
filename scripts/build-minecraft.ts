import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { pipeline } from "node:stream/promises";
import { chmod, copyFile, mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Compile once in the player repository. Packaging and connections have no
// Cargo dependency. Publishing is an explicit, separate operation.
const root = fileURLToPath(new URL("../", import.meta.url));
const release = "https://github.com/karilaa-dev/toybox-azalea/releases/download/v0.1.0";
// Pin the reviewed release manifest here. A replaced GitHub asset must fail verification.
const pinned = `aa45022904f7588a8e332a13ba331720d1f43e0a5bc28458acd5f1ac6670c105  player-778
89855454134dc33720a6f65df005c080c3e5c7ea108c69c14b5156d1fcdcf662  player-779
f1ea597ba13d29a090945429bf2f383f6bce21c86ab25489e3022af39b5c2f57  relay.py
`;
const names = ["player-778", "player-779", "relay.py"];
const base = "python:3.13-slim-trixie";
const install = "cd /usr/local/bin && sha256sum -c SHA256SUMS && chmod 755 player-77? && chmod 644 relay.py && test -s /etc/ssl/certs/ca-certificates.crt && mkdir -p /minecraft";
const dockerfile = ["FROM " + base, "COPY " + names.join(" ") + " SHA256SUMS /usr/local/bin/", "RUN " + install, ""].join("\n");

async function digest(file: string) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

async function download(name: string, file: string) {
  const response = await fetch(release + "/" + name, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok || !response.body) throw new Error(`Cannot download ${name} (HTTP ${response.status})`);
  await pipeline(response.body, createWriteStream(file, { flags: "wx" }));
}

export async function prepare(directory: string, input?: string) {
  const checksums = input ? await readFile(resolve(input, "SHA256SUMS"), "utf8") : pinned;
  const rows = checksums.split("\n");
  const assets = names.map(name => {
    const line = rows.find(row => row.slice(64) === "  " + name);
    if (!line || !/^[0-9a-f]{64}$/.test(line.slice(0, 64))) throw new Error("Missing checksum for " + name);
    return { name, expected: line.slice(0, 64), line };
  });
  const manifest = assets.map(asset => asset.line).join("\n") + "\n";
  const version = createHash("sha256").update(manifest).update(dockerfile).digest("hex").slice(0, 16);
  const output = resolve(directory, version);
  await mkdir(output, { recursive: true });
  const stage = await mkdtemp(resolve(output, ".stage-"));
  try {
    for (const { name, expected } of assets) {
      const dest = resolve(output, name);
      if (input || await digest(dest).catch(() => "") !== expected) {
        const file = resolve(stage, name);
        if (input) await copyFile(resolve(input, name), file);
        else await download(name, file);
        if (await digest(file) !== expected) throw new Error("Invalid player checksum for " + name);
        await rename(file, dest);
      }
      await chmod(dest, name === "relay.py" ? 0o644 : 0o755);
    }
    await writeFile(resolve(output, "SHA256SUMS"), manifest);
    await writeFile(resolve(output, "Dockerfile"), dockerfile);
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
      for (const name of [...names, "SHA256SUMS"])
        await box.filesystem.copyFromLocal(resolve(output, name), "/usr/local/bin/" + name);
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
