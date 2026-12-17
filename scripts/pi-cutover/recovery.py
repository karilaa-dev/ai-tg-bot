"""Offline Swarm recovery set. Run on the Docker host. Never changes the service."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import uuid

DB = "bot-modal-v231.db"
MOUNTS = {"data": "/app/data", "files": "/app/data/files"}


def require(condition, reason):
    if not condition:
        raise ValueError(reason)


def docker(*args):
    return subprocess.check_output(["docker", *args], text=True).strip()


def mountpoint(volume):
    info, = json.loads(docker("volume", "inspect", volume))
    require(info["Driver"] == "local" and not info.get("Options"), "Expected a local Docker volume")
    return Path(info["Mountpoint"]).resolve(strict=True)


def state(service, expected):
    record, = json.loads(docker("service", "inspect", service))
    spec = record["Spec"]
    require(spec["Mode"]["Replicated"]["Replicas"] == 0, "Stop the worker and wait for zero replicas first")
    container = spec["TaskTemplate"]["ContainerSpec"]
    image = docker("image", "inspect", "--format", "{{.Id}}", container["Image"])
    require(image == expected, "The service image has changed")
    mounts = {m["Target"]: m["Source"] for m in container["Mounts"] if m["Type"] == "volume"}
    roots = {}
    for name, target in MOUNTS.items():
        volume = mounts[target]
        require(not docker("ps", "-q", "--filter", "volume=" + volume), "A volume is still in use")
        roots[name] = mountpoint(volume)
    require(len(set(roots.values())) == 2, "Expected two separate mounts")
    env = dict(v.split("=", 1) for v in container["Env"] if "=" in v)
    db = env["DB_URL"].removeprefix("sqlite:")
    require(os.path.normpath(os.path.join("/app", db)) == "/app/data/" + DB, "Unexpected SQLite path")
    require(env["FILE_STORAGE_PATH"] == MOUNTS["files"], "Unexpected attachment path")
    return record, roots


def digest(file):
    h = hashlib.sha256()
    with file.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            h.update(block)
    return h.hexdigest()


def inventory(root):
    result = {}
    for file in root.rglob("*"):
        key = str(file.relative_to(root))
        if file.is_symlink():
            result[key] = ["link", os.readlink(file)]
        elif file.is_file():
            result[key] = ["file", digest(file)]
        elif file.is_dir():
            result[key] = ["dir"]
        else:
            raise ValueError("Unexpected special file in backup")
    return result


def clone(source, dest):
    subprocess.run(["cp", "-a", "--", str(source) + "/.", str(dest)], check=True)
    require(inventory(source) == inventory(dest), "Copied volume differs from source")


def check_database(db, root):
    require(db.execute("pragma quick_check").fetchall() == [("ok",)], "SQLite quick check failed")
    require(not db.execute("pragma foreign_key_check").fetchone(), "SQLite foreign key check failed")
    require(not db.execute("select 1 from turn_runs where status in ('queued','running','awaiting_delivery') limit 1").fetchone(),
            "Unfinished turns in stopped database")
    missing = db.execute("select count(*) from files f where not exists (select 1 from file_sources s where s.file_id=f.id)").fetchone()[0]
    print("Files with no recorded source (review separately):", missing)
    for key, locator in db.execute("select remote_key, locator_json from file_sources where transport='local'"):
        require(str(uuid.UUID(key)) == key, "Invalid attachment key")
        file = root / "files" / key
        meta = json.loads(locator)
        require(not file.is_symlink() and file.is_file() and file.stat().st_size == meta["size"]
                and digest(file) == meta["sha256"], "Missing or corrupt local attachment")
    for ref, in db.execute("select pi_session_file from threads where pi_session_file is not null"):
        session = (root / "data" / Path(ref).relative_to("/app/data")).resolve()
        require((root / "data").resolve() in session.parents and session.is_file(), "Missing Pi session")


def standalone(root):
    # Recover any committed WAL pages on a disposable copy. Preserve the raw archive byte for byte.
    with tempfile.TemporaryDirectory(dir=root) as work:
        tmp = Path(work) / DB
        for suffix in ("", "-wal", "-journal"):
            file = root / "data" / (DB + suffix)
            require(not file.is_symlink(), "Unexpected database link")
            if not suffix or file.exists():
                shutil.copyfile(file, str(tmp) + suffix)
        source = sqlite3.connect(tmp)
        backup = sqlite3.connect(root / "rehearsal.db")
        try:
            source.backup(backup)
            backup.execute("pragma journal_mode=delete")
            check_database(backup, root)
        finally:
            backup.close()
            source.close()


def capture(root, service, image):
    record, roots = state(service, image)
    require(all(p != root and p not in root.parents for p in roots.values()), "Use a separate backup location")
    root.mkdir(mode=0o700)
    (root / "service.json").write_text(json.dumps(record))
    docker("image", "save", "--output", str(root / "worker.tar"), image)
    for name, source in roots.items():
        clone(source, root / name)
    require(state(service, image) == (record, roots), "Service or mounts changed during capture")
    standalone(root)
    (root / "manifest.json").write_text(json.dumps(inventory(root), sort_keys=True))


def verify(root):
    manifest = json.loads((root / "manifest.json").read_text())
    actual = inventory(root)
    del actual["manifest.json"]
    require(manifest == actual, "Backup checksum mismatch")
    require(all((root / name).is_file() for name in ("rehearsal.db", "worker.tar", "service.json")), "Incomplete backup")
    print("Backup checksums verified")


def stage(root):
    verify(root)
    for name in MOUNTS:
        # Ask Docker for a fresh anonymous volume. Never overwrite an existing deployment.
        volume = docker("volume", "create")
        target = mountpoint(volume)
        require(not any(target.iterdir()), "Recovery target must be empty")
        print("Recovery volume for", MOUNTS[name], volume, flush=True)
        clone(root / name, target)
    print("Recovery volumes staged. No service mounts were changed.")


if __name__ == "__main__":
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("action", choices=["capture", "verify", "stage"])
    parser.add_argument("directory", type=Path)
    parser.add_argument("--service")
    parser.add_argument("--image")
    args = parser.parse_args()
    root = args.directory.resolve()
    try:
        if args.action == "capture":
            require(args.service and args.image, "Supply --service and --image sha256:...")
            capture(root, args.service, args.image)
            verify(root)
        elif args.action == "verify":
            verify(root)
        else:
            stage(root)
    except (ValueError, KeyError, OSError, sqlite3.Error, subprocess.CalledProcessError) as error:
        sys.exit(str(error) if type(error) is ValueError else "Recovery check failed: " + type(error).__name__)
