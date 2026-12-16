import { readFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Readable, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { checked, type Machine, type Provider } from "../../src/modal/client.js";

async function docker(args: string[], timeout = 60_000, input?: Uint8Array) {
  const child = spawn("docker", args, { timeout });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout.on("data", data => stdout.push(data));
  child.stderr.on("data", data => stderr.push(data));
  const [exitCode] = await Promise.all([
    new Promise<number>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", code => resolve(code ?? -1));
    }),
    pipeline(Readable.from(input ? [input] : []), child.stdin),
  ]);
  return { exitCode, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr).toString() };
}

// Only used with a locally built, trusted image and synthetic inputs. No host
// mounts, inherited credentials or network. The real provider uses Modal VMs.
export async function dockerFixture(image: string, simulateResponses = false) {
  if (!/^[a-z0-9][a-z0-9._/:-]+$/.test(image)) throw new Error("Expected a local image tag.");
  const command = simulateResponses
    ? ["node", "--input-type=module-typescript", "-e", await readFile(new URL("./responses.ts", import.meta.url), "utf8"), "docker-fixture"]
    : ["sleep", "1800"];
  const volume = "bot-test-" + randomUUID();
  checked(await docker(["volume", "create", volume]));
  let current: Machine | undefined;
  let owner: number | undefined;
  const provider: Provider = {
    async connect(userId, allowStart) {
      owner ??= userId;
      if (owner !== userId) throw new Error("Fixture only supports one test user.");
      if (current) return { machine: current, created: false };
      if (!allowStart) throw new Error("Attempted to start a denied VM.");
      const id = checked(await docker(["run", "-d", "--rm", "--pull=never", "--network=none",
        "--cap-add=SYS_ADMIN", "--security-opt=seccomp=unconfined", "-v", volume + ":/workspace",
        image, ...command])).toString().trim();
      current = {
        id, startedAt: Date.now(),
        run: (argv, timeoutMs, input) => docker(["exec", "-i", id, ...argv], timeoutMs + 5000, input),
        stream: async (argv, timeoutMs) => {
          const child = spawn("docker", ["exec", "-i", id, ...argv], { timeout: timeoutMs });
          const exited = new Promise<number>((resolve, reject) => {
            child.once("error", reject);
            child.once("close", code => resolve(code ?? -1));
          });
          return {
            stdin: Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
            stdout: Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>,
            stderr: Readable.toWeb(child.stderr) as unknown as ReadableStream<Uint8Array>,
            wait: () => exited,
          };
        },
        running: async () => current?.id === id,
        stop: async () => {
          if (current?.id !== id) return;
          const result = await docker(["rm", "-f", id]);
          if (!/No such container|removal of container .* already in progress/.test(result.stderr)) checked(result);
          current = undefined;
        },
        detach() {},
      };
      if (simulateResponses) checked(await docker(["exec", id, "bash", "-ec", `
        for i in {1..100}; do
          grep -q '^openai_base_url=' /usr/local/share/ai-tg-bot/codex.toml && exit 0
          sleep 0.05
        done
        exit 1`]));
      return { machine: current, created: true };
    },
    close() {},
  };
  return {
    provider,
    async cleanup() {
      await current?.stop();
      checked(await docker(["volume", "rm", volume]));
    },
  };
}
