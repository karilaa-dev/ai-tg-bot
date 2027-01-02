"""Run a gameplay program inside the same isolated view as workspace commands."""
from pathlib import Path
import sys
import time

# Only the parent imports the trusted workspace runner. The child gets a
# private stdin/stdout pipe to the worker, with ordinary prints on stderr.
sys.path.insert(0, str(Path(__file__).parent))
from workspace import JOBS, PYTHON, WORK, bubblewrap, isolated, layout, uuid

BOOT = """
import json, sys
channel, sys.stdout = sys.stdout, sys.stderr

def play(script, inspection=None):
    request = {"script": script}
    if inspection is not None:
        request["inspection"] = inspection
    print(json.dumps(request), file=channel, flush=True)
    return json.loads(input())

exec(compile(json.loads(input()), "<gameplay>", "exec"), {"play": play, "__name__": "__main__"})
"""


def main(thread, identity, token):
    root = layout(thread, identity)
    cancel = JOBS / ("cancel-" + uuid(token))
    args = isolated(root, WORK, [PYTHON, "-I", "-u", "-c", BOOT])
    try:
        if cancel.exists():
            return 1
        with bubblewrap(args) as proc:
            deadline = time.monotonic() + 300
            while proc.poll() is None:
                if time.monotonic() >= deadline or cancel.exists():
                    proc.kill()
                    return 1
                time.sleep(0.05)
            return proc.returncode
    finally:
        cancel.unlink(missing_ok=True)


if __name__ == "__main__":
    sys.exit(main(*sys.argv[1:]))
