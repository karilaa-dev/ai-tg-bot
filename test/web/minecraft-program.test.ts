import { spawn } from "node:child_process";
import { Readable, Writable } from "node:stream";
import { expect, it, vi } from "vitest";
import { runProgram } from "../../src/minecraft/program.js";
import { RUNNER, type Machine } from "../../src/modal/client.js";

const thread = crypto.randomUUID(), folder = crypto.randomUUID();
const signal = new AbortController().signal;

// Exercise the actual Python protocol with fixed test code. The VM launcher
// and its isolated filesystem are separate from the stdin/stdout protocol.
it("passes observations and inspection IDs to Python and returns only bounded printed evidence", async () => {
  const bridge = `
import sys, runpy
sys.path.insert(0, "modal-template")
exec(runpy.run_path("minecraft/runtime/play.py")["BOOT"])
`;
  const child = spawn("python3", ["-I", "-B", "-u", "-c", bridge], { env: { PATH: "/usr/bin:/bin" } });
  const wait = new Promise<number>(resolve => child.on("exit", code => resolve(code ?? 1)));
  const stream = vi.fn<NonNullable<Machine["stream"]>>(async () => ({
    stdin: Writable.toWeb(child.stdin) as WritableStream<Uint8Array>,
    stdout: Readable.toWeb(child.stdout) as unknown as ReadableStream<Uint8Array>,
    stderr: Readable.toWeb(child.stderr) as unknown as ReadableStream<Uint8Array>,
    wait: () => wait,
  }));
  const code = `print("x" * 8000)
view = play("screen")
if view["results"][0]["count"] == 4:
    print(play("click-slot 9 shift\\nscreen", view["inspection"])["results"][0]["item"])`;
  const inspection = crypto.randomUUID();
  const play = vi.fn().mockResolvedValueOnce({ inspection, results: [{ count: 4 }] })
    .mockResolvedValueOnce({ results: [{ item: "дуб" }] });
  try {
    const result = await runProgram({ stream, run: vi.fn() }, thread, folder, code, play, signal);
    expect(result.exitCode).toBe(0);
    expect(result.output).toHaveLength(4000);
    expect(result.output.endsWith("\nдуб\n")).toBe(true);
    expect(play.mock.calls).toEqual([[{ script: "screen" }], [{ script: "click-slot 9 shift\nscreen", inspection }]]);
    expect(stream.mock.calls[0][0]).toEqual(["/usr/bin/unshare", "--net", "--", "/usr/bin/python3", "-I",
      "/usr/local/libexec/play.py", thread, folder, expect.any(String)]);
  } finally { child.kill(); }
});

function transport() {
  const input = vi.fn();
  let stdout: ReadableStreamDefaultController<Uint8Array>, stderr: ReadableStreamDefaultController<Uint8Array>;
  const stream = vi.fn<NonNullable<Machine["stream"]>>(async () => ({
    stdin: new WritableStream({ write: input }),
    stdout: new ReadableStream({ start(controller) { stdout = controller; } }),
    stderr: new ReadableStream({ start(controller) { stderr = controller; } }),
    wait: async () => 0,
  }));
  const run = vi.fn<Machine["run"]>();
  return { stream, run, input, send: (s: string) => stdout.enqueue(Buffer.from(s)), fail: () => stderr.error(new Error("lost")) };
}

it.each(['{"script":"drop","task":"other"}', '{"op":"chat"}', '{"script":"drop","inspection":"fake"}', 'x'.repeat(32001)]
  .map(frame => [frame.length, frame] as const))("rejects a malformed %i-byte frame before dispatch", async (_, frame) => {
  const machine = transport();
  const play = vi.fn();
  const pending = runProgram(machine, thread, folder, "pass", play, signal);
  machine.send(frame + '\n{"script":"drop"}\n');
  await expect(pending).rejects.toThrow("interrupted");
  expect(play).not.toHaveBeenCalled();
  expect(machine.run).toHaveBeenCalledExactlyOnceWith([...RUNNER, "cancel", machine.stream.mock.calls[0][0].at(-1)], 5000);
});

it("does not dispatch buffered commands after a stream fails during an action", async () => {
  const machine = transport();
  const action = Promise.withResolvers<unknown>();
  const play = vi.fn(() => action.promise);
  const pending = runProgram(machine, thread, folder, "pass", play, signal);
  machine.send('{"scr');
  machine.send('ipt":"state"}\n{"script":"drop"}\n');
  await vi.waitFor(() => expect(play).toHaveBeenCalledOnce());
  machine.fail();
  await vi.waitFor(() => expect(machine.run).toHaveBeenCalledOnce());
  action.resolve({ results: [{}] });
  await expect(pending).rejects.toThrow("interrupted");
  expect(play).toHaveBeenCalledExactlyOnceWith({ script: "state" });
});
