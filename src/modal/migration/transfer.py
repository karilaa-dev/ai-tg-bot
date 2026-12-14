"""Offline workspace transport. Run from trusted code on both VMs, never via an agent."""
import gzip
import hashlib
import json
import os
from pathlib import Path, PurePosixPath
import shutil
import stat
import sys
import tarfile
import tempfile
from uuid import UUID

ROOTS = ("workspace", "telegram-files", "file-sources")
CHUNK = 1024 * 1024


def require(condition, message):
    if not condition:
        raise ValueError(message)


def uuid(value):
    require(str(UUID(value)) == value, "Invalid transfer identifier")
    return value


def safe_link(name, target):
    # Preserve links to this chat's own work, never dereference them during export.
    base = "/home/user/workspace"
    require(name.parts[0] == "workspace", "Link in an attachment directory")
    resolved = os.path.normpath(os.path.join("/home/user", str(name.parent), target))
    require(resolved == base or resolved.startswith(base + "/"), "Link outside workspace needs manual review")


class HashReader:
    def __init__(self, stream):
        self.stream = stream
        self.hash = hashlib.sha256()

    def read(self, count):
        chunk = self.stream.read(count)
        self.hash.update(chunk)
        return chunk


def manifest(roots, archive=None):
    digest = hashlib.sha256()
    count = total = 0
    snapshots = {}

    def record(*items):
        digest.update(json.dumps(items, separators=(",", ":"), ensure_ascii=True).encode() + b"\n")

    def visit(fd, name):
        nonlocal count, total
        for leaf in sorted(os.listdir(fd)):
            path = name / leaf
            info = os.stat(leaf, dir_fd=fd, follow_symlinks=False)
            header = tarfile.TarInfo(str(path))
            header.mtime = int(info.st_mtime)
            if stat.S_ISDIR(info.st_mode):
                header.type = tarfile.DIRTYPE
                record(str(path), "directory")
                if archive:
                    archive.addfile(header)
                child = os.open(leaf, os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=fd)
                try:
                    visit(child, path)
                finally:
                    os.close(child)
            elif stat.S_ISLNK(info.st_mode):
                header.type = tarfile.SYMTYPE
                header.linkname = os.readlink(leaf, dir_fd=fd)
                safe_link(path, header.linkname)
                record(str(path), "link", header.linkname)
                if archive:
                    archive.addfile(header)
            else:
                require(stat.S_ISREG(info.st_mode), "Special file needs manual review")
                header.size = info.st_size
                header.mode = 0o700 if name.parts[0] == "workspace" and info.st_mode & 0o111 else 0o600
                file = os.open(leaf, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=fd)
                with os.fdopen(file, "rb") as f:
                    reader = HashReader(f)
                    if archive:
                        archive.addfile(header, reader)
                    else:
                        while reader.read(CHUNK):
                            pass
                    after = os.fstat(file)
                    require(after.st_ino == info.st_ino and after.st_mtime_ns == info.st_mtime_ns
                            and after.st_size == info.st_size, "Source changed during transfer")
                    sha = reader.hash.hexdigest()
                if name == PurePosixPath("file-sources") and len(leaf) == 64:
                    require(leaf == sha, "Corrupt immutable file snapshot")
                    snapshots[sha] = info.st_size
                else:
                    record(str(path), "file", header.mode, info.st_size, sha)
                count += 1
                total += info.st_size

    for label, path in zip(ROOTS, roots):
        if label != "workspace" and not os.path.lexists(path):
            continue
        fd = os.open(path, os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            visit(fd, PurePosixPath(label))
        finally:
            os.close(fd)
    return {"sha256": digest.hexdigest(), "files": count, "bytes": total, "snapshots": snapshots}


def export(home, output):
    require(home.resolve(strict=True) == home, "Unexpected home directory")
    protected = home / ".ai-tg-bot"
    require(not protected.is_symlink(), "Unexpected file source parent")
    with output.open("xb") as stream, gzip.GzipFile(fileobj=stream, mode="wb", compresslevel=1) as compressed:
        with tarfile.open(fileobj=compressed, mode="w|") as archive:
            return manifest([home / "workspace", home / "telegram-files", protected / "file-sources"], archive)


def unpack(stage, stream):
    for label in ROOTS:
        (stage / label).mkdir(mode=0o700)
    # Parents must have been declared as directories. Symlinks are created
    # last, so even a hostile archive cannot redirect a write through a link.
    directories = {PurePosixPath(label) for label in ROOTS}
    links = []
    with tarfile.open(fileobj=stream, mode="r|gz") as archive:
        for item in archive:
            path = PurePosixPath(item.name)
            require(not path.is_absolute() and ".." not in path.parts and len(path.parts) >= 2
                    and path.parent in directories, "Unsafe archive path")
            dest = stage / path
            if item.isdir():
                dest.mkdir(mode=0o700)
                directories.add(path)
            elif item.issym():
                safe_link(path, item.linkname)
                links.append((dest, item.linkname))
            else:
                require(item.isfile() and not item.issparse(), "Unsupported archive entry")
                with archive.extractfile(item) as source, dest.open("xb") as target:
                    shutil.copyfileobj(source, target, CHUNK)
                require(dest.stat().st_size == item.size, "Truncated file")
                dest.chmod(0o700 if item.mode & 0o111 else 0o600)
                os.utime(dest, (item.mtime, item.mtime))
    # Consume the gzip footer / tar padding so the producer can close stdin.
    while stream.read(CHUNK):
        pass
    for dest, target in links:
        dest.symlink_to(target)


def seal(stage):
    for label in ROOTS:
        for root, dirs, files in os.walk(stage / label, topdown=False):
            for path in [*(Path(root) / name for name in dirs + files), Path(root)]:
                if path.is_symlink():
                    continue
                if label == "workspace":
                    os.chown(path, 1000, 1000)
                elif label == "telegram-files":
                    path.chmod(0o555 if path.is_dir() else 0o444)
                else:
                    path.chmod(0o700 if path.is_dir() else 0o400)


def verify(root, identity, expected):
    marker = root / ".workspace-id"
    require(not root.is_symlink() and not marker.is_symlink() and marker.read_text() == identity,
            "Workspace identity mismatch")
    roots = [root / name for name in ROOTS]
    require(all(p.is_dir() and not p.is_symlink() for p in roots), "Missing workspace directory")
    result = manifest(roots)
    require(not expected or result["sha256"] == expected, "Workspace manifest mismatch")
    return result


def restore(volume, thread, identity, expected, stream):
    parent = volume / "chats"
    parent.mkdir(mode=0o700, exist_ok=True)
    require(not parent.is_symlink(), "Invalid target parent")
    root = parent / uuid(thread)
    if os.path.lexists(root):
        # A crash may have happened after rename but before recording the
        # checksum. Never replace the previous copy or overwrite newer work.
        while stream.read(CHUNK):
            pass
        return verify(root, identity, expected)
    stage = Path(tempfile.mkdtemp(dir=parent, prefix=".import-" + uuid(identity) + "-"))
    try:
        unpack(stage, stream)
        (stage / ".workspace-id").write_text(identity)
        result = verify(stage, identity, expected)
        seal(stage)
        stage.rename(root)
        return result
    finally:
        if stage.exists():
            shutil.rmtree(stage)


def main():
    os.umask(0o077)
    mode, *args = sys.argv[1:]
    if mode == "export":
        result = export(Path("/home/user"), Path("/tmp") / ("chat-" + uuid(args[0]) + ".tgz"))
    else:
        thread, identity, expected = args
        volume = Path("/workspace")
        if mode == "import":
            result = restore(volume, thread, identity, expected, sys.stdin.buffer)
        elif mode == "verify":
            result = verify(volume / "chats" / uuid(thread), uuid(identity), expected)
        else:
            raise ValueError("Invalid operation")
    print(json.dumps(result, separators=(",", ":")))


if __name__ == "__main__":
    main()
