"""Trusted entry point in the toolbox image. The agent only runs inside bwrap."""
import base64
from contextlib import contextmanager
import ctypes
import hashlib
import json
import os
from pathlib import Path
import selectors
import shutil
import signal
import stat
import subprocess
import sys
import tempfile
import time
from uuid import UUID

VOLUME = Path("/workspace")
HOME = Path("/home/user")
WORK = HOME / "workspace"
TELEGRAM = HOME / "telegram-files"
SOURCES = HOME / ".ai-tg-bot/file-sources"
CONTROL = Path("/tmp/ai-tg-bot-control")
JOBS = Path("/run/ai-tg-bot")
PYTHON = "/usr/bin/python3"
SOUND_RECEIVER = [PYTHON, "-I", "/usr/local/libexec/save-sound.py"]
PR_SET_CHILD_SUBREAPER = 36


@contextmanager
def bubblewrap(args, **kwargs):
    # bwrap can exit before its PID namespace init. Modal's PID 1 doesn't
    # reap the orphan, so each launch would permanently consume a namespace.
    # This runner handles one job and launches only one bwrap at a time.
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.prctl(PR_SET_CHILD_SUBREAPER, 1, 0, 0, 0) != 0:
        error = ctypes.get_errno()
        raise OSError(error, os.strerror(error))
    try:
        with subprocess.Popen(args, **kwargs) as proc:
            yield proc
    finally:
        reap_helpers()


def reap_helpers():
    # Popen already waited for bwrap. Allow its namespace init to finish
    # teardown, then kill any survivors, including helpers in new sessions.
    start = time.monotonic()
    while True:
        try:
            pid, _ = os.waitpid(-1, os.WNOHANG)
        except ChildProcessError:
            return
        elapsed = time.monotonic() - start
        if elapsed >= 2:
            raise TimeoutError("Bubblewrap helper cleanup timed out")
        if pid:
            continue
        if elapsed >= 0.1:
            # This single-threaded runner is the only waiter. A child PID
            # cannot be reused until we reap it. Never signal the VM group.
            for child in Path("/proc/thread-self/children").read_text().split():
                try:
                    os.kill(int(child), signal.SIGKILL)
                except ProcessLookupError:
                    pass
        time.sleep(0.01)


def check(value, message):
    if not value:
        raise ValueError(message)


def uuid(value):
    check(str(UUID(value)) == value, "Invalid workspace identifier")
    return value


def directory(path):
    check(stat.S_ISDIR(path.lstat().st_mode), "Invalid workspace directory")


def layout(thread, identity, create=False):
    parent = VOLUME / "chats"
    root = parent / uuid(thread)
    marker = root / ".workspace-id"
    uuid(identity)
    if create:
        parent.mkdir(mode=0o700, exist_ok=True)
        directory(parent)
        if not root.exists():
            staging = Path(tempfile.mkdtemp(dir=parent, prefix=".new-"))
            try:
                (staging / "workspace").mkdir(mode=0o700)
                os.chown(staging / "workspace", 1000, 1000)
                (staging / "telegram-files").mkdir(mode=0o555)
                (staging / "file-sources").mkdir(mode=0o700)
                (staging / ".workspace-id").write_text(identity)
                staging.rename(root)
            finally:
                if staging.exists():
                    shutil.rmtree(staging)
    directory(parent)
    directory(root)
    check(not marker.is_symlink() and marker.read_text() == identity, "Workspace identity mismatch")
    for child in ("workspace", "telegram-files", "file-sources"):
        directory(root / child)
    return root


def isolated(root, cwd, argv, env=None, control=False, codex=None):
    # Build a new mount tree. No bind of /, /workspace, host /proc, /run, or
    # another chat's temporary directories. Keep the VM's outbound network.
    args = [
        "/usr/bin/bwrap", "--die-with-parent", "--new-session", "--unshare-pid",
        "--unshare-ipc", "--unshare-uts", "--hostname", "workspace", "--clearenv",
        "--dev", "/dev", "--proc", "/proc", "--perms", "01777", "--tmpfs", "/tmp",
        "--tmpfs", "/run", "--dir", "/var", "--dir", "/var/lib", "--dir", "/var/cache",
        "--perms", "01777", "--tmpfs", HOME,
    ]
    for path in ("/bin", "/sbin", "/lib", "/lib64", "/usr", "/etc", "/opt",
                 "/var/lib/dpkg", "/var/cache/fontconfig"):
        if os.path.exists(path):
            args.extend(["--ro-bind", path, path])
    args.extend(["--symlink", "/tmp", "/var/tmp"])
    if control:
        scratch = JOBS / root.name
        scratch.mkdir(mode=0o700, exist_ok=True)
        args.extend(["--bind", scratch, CONTROL, "--bind", root / "file-sources", SOURCES,
                     "--bind", root / "telegram-files", TELEGRAM])
    else:
        args.extend(["--bind", root / "workspace", WORK, "--ro-bind", root / "telegram-files", TELEGRAM])
    receiver = argv == SOUND_RECEIVER
    if codex or receiver:
        sound = root / "sound"
        sound.mkdir(mode=0o700, exist_ok=True)
        directory(sound)
        os.chown(sound, 1000, 1000)
        args.extend(["--bind" if receiver else "--ro-bind", sound, HOME / "sound"])
    if codex:
        home, sessions, images = codex
        dest = HOME / ".codex"
        args.extend(["--bind", home, dest, "--bind", sessions, dest / "sessions",
                     "--bind", images, dest / "generated_images",
                     "--ro-bind", Path(home) / "config.toml", dest / "config.toml"])
    # root operations only handle the sealed attachment area. User-supplied
    # environment and arguments reach env(1) after irrevocably dropping privileges.
    settings = {
        "HOME": str(HOME), "USER": "root" if control else "user",
        "LANG": "C.UTF-8", "TZ": "UTC",
        "PATH": "/opt/toolbox/bin:/usr/local/bin:/usr/bin:/bin:/usr/local/sbin:/usr/sbin:/sbin",
        "AGENT_WORKSPACE": str(WORK), "TELEGRAM_FILES_DIR": str(TELEGRAM),
    }
    args.extend(["--", "/usr/bin/setpriv", "--no-new-privs"])
    if not control:
        args.extend(["--reuid=1000", "--regid=1000", "--clear-groups", "--bounding-set=-all"])
    args.extend(["/usr/bin/env", "-i", "--"])
    for name, value in {**settings, **(env or {})}.items():
        check(name.isidentifier(), "Invalid environment name")
        args.append(f"{name}={value}")
    # Resolve cwd after entering the view and dropping privileges.
    args.extend(["/bin/sh", "-c", 'cd -- "$1" || exit 1; shift; exec "$@"', "sh", cwd, *argv])
    return args


def command(root, token, timeout_ms, limit, cwd, env, argv, has_stdin):
    cancel = JOBS / ("cancel-" + uuid(token))
    timeout = int(timeout_ms) / 1000
    maximum = 4 * int(limit) + 4
    out = [bytearray(), bytearray()]
    data = sys.stdin.buffer.read() if has_stdin else b""
    timed_out = False
    staging = None
    try:
        check(not cancel.exists(), "Cancelled")
        with tempfile.TemporaryFile() as stdin, selectors.DefaultSelector() as streams:
            stdin.write(data)
            stdin.seek(0)
            args = isolated(root, cwd, argv, env)
            if argv == SOUND_RECEIVER:
                staging = root / "sound" / (".partial-" + token)
                args.append(staging.name)
            with bubblewrap(args, stdin=stdin, stdout=subprocess.PIPE, stderr=subprocess.PIPE) as proc:
                try:
                    streams.register(proc.stdout, selectors.EVENT_READ, 0)
                    streams.register(proc.stderr, selectors.EVENT_READ, 1)
                    deadline = time.monotonic() + timeout
                    while streams.get_map() or proc.poll() is None:
                        check(not cancel.exists(), "Cancelled")
                        if time.monotonic() >= deadline:
                            timed_out = True
                            break
                        for key, _ in streams.select(0.1):
                            chunk = os.read(key.fd, 65536)
                            if not chunk:
                                streams.unregister(key.fd)
                                continue
                            target = out[key.data]
                            target.extend(chunk[:maximum - len(target)])
                finally:
                    if proc.poll() is None:
                        # Bubblewrap kills all descendants in this PID namespace.
                        proc.kill()
    finally:
        cancel.unlink(missing_ok=True)
        # The receiver cannot run its own cleanup after a namespace kill.
        if staging is not None:
            staging.unlink(missing_ok=True)
    print(json.dumps({
        "exitCode": None if timed_out else proc.returncode, "timedOut": timed_out,
        "stdout": base64.b64encode(out[0]).decode(), "stderr": base64.b64encode(out[1]).decode(),
    }))


def read_file(path, base, maximum):
    canonical = path.resolve(strict=True)
    check(canonical.is_relative_to(base), "File escapes the allowed directory")
    before = canonical.stat()
    check(stat.S_ISREG(before.st_mode), "Path is not a regular file")
    check(before.st_size <= int(maximum), "File is larger than the allowed limit")
    with canonical.open("rb") as handle:
        data = handle.read(before.st_size + 1)
        after = os.fstat(handle.fileno())
    check(len(data) == before.st_size and before.st_mtime_ns == after.st_mtime_ns
          and before.st_ino == after.st_ino, "File changed during read")
    print(json.dumps(str(canonical)), file=sys.stderr)
    sys.stdout.buffer.write(data)


def write_file(path, size, digest):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as target:
        staging = Path(target.name)
        try:
            hasher = hashlib.sha256()
            for chunk in iter(lambda: sys.stdin.buffer.read(1024 * 1024), b""):
                hasher.update(chunk)
                target.write(chunk)
            check(target.tell() == int(size) and hasher.hexdigest() == digest, "Incomplete file transfer")
            target.flush()
            staging.replace(path)
        finally:
            staging.unlink(missing_ok=True)


def codex_config(root):
    config = Path("/usr/local/share/ai-tg-bot/codex.toml").read_text()
    # Test the nested proc mount as the sandbox user. Codex 0.180 rejects
    # outer PID rules on a fresh procfs, but needs them on its fallback path.
    probe = isolated(root, WORK, [
        "/usr/bin/bwrap", "--unshare-user", "--unshare-pid", "--ro-bind", "/", "/",
        "--proc", "/proc", "--", "/usr/bin/true",
    ])
    with bubblewrap(probe, stdin=subprocess.DEVNULL, stderr=subprocess.DEVNULL) as proc:
        fallback = proc.wait() != 0
    if fallback:
        section = "[permissions.chat.filesystem]"
        check(config.count(section) == 1, "Missing chat filesystem policy")
        config = config.replace(section, section + '\n"/proc/1" = "deny"\n"/proc/2" = "deny"')
    return config


def codex_server(root, family, token):
    # Only Codex sees rollout storage. Paginated forks reference the parent
    # rollout. The native chat permission profile denies tools this directory.
    parent = VOLUME / "codex"
    parent.mkdir(mode=0o700, exist_ok=True)
    directory(parent)
    sessions = parent / uuid(family)
    images = root / "generated-images"
    for path in (sessions, images):
        path.mkdir(mode=0o700, exist_ok=True)
        directory(path)
        os.chown(path, 1000, 1000)
    cancel = JOBS / ("cancel-" + uuid(token))
    try:
        # SQLite indexes, configuration, locks and transient state are local.
        # Never share them across processes or put SQLite WAL on a Volume.
        with tempfile.TemporaryDirectory(dir=JOBS) as home:
            (Path(home) / "config.toml").write_text(codex_config(root))
            os.chown(home, 1000, 1000)
            args = isolated(root, WORK, ["/usr/local/bin/codex", "app-server", "--strict-config", "--stdio"],
                            {"CODEX_HOME": str(HOME / ".codex"), "XDG_CACHE_HOME": "/tmp/.cache",
                             "XDG_CONFIG_HOME": "/tmp/.config", "XDG_DATA_HOME": "/tmp/.local/share"},
                            codex=(home, sessions, images))
            check(not cancel.exists(), "Cancelled")
            with bubblewrap(args) as proc:
                while proc.poll() is None:
                    if cancel.exists():
                        proc.kill()
                        break
                    try:
                        proc.wait(timeout=0.25)
                    except subprocess.TimeoutExpired:
                        pass
                sys.exit(proc.wait())
    finally:
        cancel.unlink(missing_ok=True)


def main():
    mode, *args = sys.argv[1:]
    # These two modes execute as the unprivileged user in the restricted mount tree.
    if mode == "read":
        read_file(Path(args[0]), WORK, args[1])
        return
    if mode == "write":
        path = Path(args[0])
        parent = path.parent.resolve()
        check(parent.is_relative_to(WORK), "Write escapes the workspace")
        parent.mkdir(parents=True, exist_ok=True)
        write_file(parent / path.name, *args[1:])
        return

    JOBS.mkdir(mode=0o700, exist_ok=True)
    if mode == "cancel":
        (JOBS / ("cancel-" + uuid(args[0]))).touch()
        return
    thread, identity, *args = args
    root = layout(thread, identity, mode == "initialize")
    if mode == "initialize":
        return
    if mode == "codex":
        codex_server(root, *args)
    elif mode == "command":
        token, timeout, limit, cwd, env, has_stdin, *argv = args
        command(root, token, timeout, limit, cwd, json.loads(env), argv, has_stdin == "1")
    elif mode == "snapshot":
        size, digest = args
        check(len(digest) == 64 and len(bytes.fromhex(digest)) == 32, "Invalid snapshot ID")
        write_file(root / "file-sources" / digest, size, digest)
    elif mode == "source":
        digest, maximum = args
        check(len(digest) == 64 and len(bytes.fromhex(digest)) == 32, "Invalid snapshot ID")
        base = root / "file-sources"
        read_file(base / digest, base, maximum)
    elif mode in ("read-workspace", "write-workspace"):
        operation = mode.split("-")[0]
        argv = [PYTHON, "-I", __file__, operation, *args]
        with bubblewrap(isolated(root, WORK, argv)) as proc:
            sys.exit(proc.wait())
    elif mode == "control":
        with bubblewrap(isolated(root, "/", args, control=True)) as proc:
            sys.exit(proc.wait())
    else:
        raise ValueError("Unknown operation")


if __name__ == "__main__":
    main()
