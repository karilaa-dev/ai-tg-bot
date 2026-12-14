import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { checked, type Machine, type MachineInput, type Provider } from "../../src/modal/client.js";

async function docker(args: string[], timeout = 60_000, input?: MachineInput) {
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
    pipeline(Readable.from(input instanceof Uint8Array ? [input] : input ?? []), child.stdin),
  ]);
  return { exitCode, stdout: Buffer.concat(stdout), stderr: Buffer.concat(stderr).toString() };
}

// Only used with a locally built, trusted image and synthetic inputs. No host
// mounts, inherited credentials or network. The real provider uses Modal VMs.
export async function dockerFixture(image: string) {
  if (!/^[a-z0-9][a-z0-9._/:-]+$/.test(image)) throw new Error("Expected a local image tag.");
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
        image, "sleep", "1800"])).toString().trim();
      current = {
        id, startedAt: Date.now(),
        run: (argv, timeoutMs, input) => docker(["exec", "-i", id, ...argv], timeoutMs + 5000, input),
        running: async () => current?.id === id,
        stop: async () => {
          if (current?.id !== id) return;
          checked(await docker(["rm", "-f", id]));
          current = undefined;
        },
        detach() {},
      };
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
