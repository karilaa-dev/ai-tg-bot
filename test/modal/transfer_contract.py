import hashlib, io, os, runpy, tarfile, tempfile, uuid
from pathlib import Path
from unittest.mock import patch

helper = runpy.run_path("src/modal/migration/transfer.py")
def rejected(function):
    try:
        function()
    except ValueError:
        return
    raise AssertionError("accepted an unsafe transfer")

with tempfile.TemporaryDirectory() as tmp, patch("os.chown"):
    root = Path(tmp)
    home, volume = root / "user", root / "volume"
    volume.mkdir()
    work = home / "workspace"
    (work / ".empty").mkdir(parents=True)
    (work / ".draft").write_bytes(b"\0\x04")
    (work / "script").write_text("echo done")
    (work / "script").chmod(0o700)
    (work / "файл").symlink_to(".draft")
    (home / "telegram-files").mkdir()
    (home / "telegram-files/INDEX.json").write_text("{}")
    sources = home / ".ai-tg-bot" / "file-sources"
    sources.mkdir(parents=True)
    sha = hashlib.sha256(b"saved").hexdigest()
    (sources / sha).write_bytes(b"saved")
    archive = root / "chat.tgz"
    summary = helper["export"](home, archive)
    assert summary["files"] == 4 and summary["snapshots"] == {sha: 5}
    thread, workspace = str(uuid.uuid4()), str(uuid.uuid4())
    target = volume / "chats" / thread
    def restore(digest=summary["sha256"], identity=workspace):
        with archive.open("rb") as data:
            return helper["restore"](volume, thread, identity, digest, data)
    rejected(lambda: restore("0" * 64))
    assert not target.exists()
    assert restore() == restore() == summary
    assert (target / "workspace/.empty").is_dir()
    assert (target / "workspace/файл").read_bytes() == b"\0\x04"
    assert os.access(target / "workspace/script", os.X_OK)
    rejected(lambda: restore(identity=str(uuid.uuid4())))
    (target / "workspace/.draft").write_text("new")
    rejected(restore)
    assert (target / "workspace/.draft").read_text() == "new"
    (sources / sha).write_bytes(b"changed")
    rejected(lambda: helper["export"](home, root / "bad.tgz"))
    (sources / sha).unlink()
    (work / "outside").symlink_to("../../outside")
    rejected(lambda: helper["export"](home, root / "link.tgz"))

    for name, kind, link in [
        ("workspace/../../outside", tarfile.REGTYPE, ""),
        ("/absolute", tarfile.REGTYPE, ""),
        ("file-sources/link", tarfile.SYMTYPE, "/etc/passwd"),
        ("workspace/link", tarfile.SYMTYPE, "../other"),
        ("workspace/link", tarfile.LNKTYPE, "workspace/script"),
        ("workspace/pipe", tarfile.FIFOTYPE, ""),
        ("unexpected/file", tarfile.REGTYPE, ""),
    ]:
        data = io.BytesIO()
        with tarfile.open(fileobj=data, mode="w:gz") as bundle:
            header = tarfile.TarInfo(name)
            header.type = kind
            header.linkname = link
            bundle.addfile(header)
        data.seek(0)
        stage = Path(tempfile.mkdtemp(dir=root))
        rejected(lambda: helper["unpack"](stage, data))
    assert not (root / "outside").exists()
print("ok")
