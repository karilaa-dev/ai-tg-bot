import { execFileSync } from "node:child_process";
import { expect, it } from "vitest";

it.runIf(process.platform === "linux")("reaps orphaned namespace helpers after exit and cancellation", () => {
  // Model bwrap's process tree without requiring user namespaces on the CI host.
  const test = `
from runpy import run_path
import os, subprocess, sys

bubblewrap = run_path("modal-template/workspace.py")["bubblewrap"]
launcher = """
import os, sys, time
child = os.fork()
if not child:
    os.setsid()
    time.sleep(30 if sys.argv[1] == "survivor" else 0.02)
    os._exit(0)
print(child, flush=True)
if sys.argv[1] == "cancel":
    time.sleep(30)
sys.exit(7)
"""
for mode in ("exit", "cancel", "survivor"):
    with bubblewrap([sys.executable, "-I", "-c", launcher, mode], stdout=subprocess.PIPE) as proc:
        helper = int(proc.stdout.readline())
        if mode == "cancel":
            proc.kill()
        assert proc.wait() == (-9 if mode == "cancel" else 7)
    assert not os.path.exists(f"/proc/{helper}")
    try:
        os.waitpid(-1, os.WNOHANG)
    except ChildProcessError:
        pass
    else:
        raise AssertionError("runner left a child behind")
`;
  expect(execFileSync("python3", ["-I", "-c", test], { encoding: "utf8", timeout: 5000 })).toBe("");
});
