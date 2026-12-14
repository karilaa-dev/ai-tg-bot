import hashlib, io, json, os, runpy, tarfile, tempfile, uuid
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

    # Quarantine retains only link metadata. Neither target content nor a
    # live external symlink may be carried through the archive.
    (root / "outside").write_text("secret from outside")
    (work / ".empty/внешний").symlink_to("/usr/bin/python3")
    links = [["workspace/.empty/внешний", "/usr/bin/python3"], ["workspace/outside", "../../outside"]]
    isolated = root / "isolated.tgz"
    receipt = helper["export"](home, isolated, True)
    assert receipt["quarantinedLinks"] == 2 and receipt["files"] == 3
    assert "outside" not in json.dumps(receipt)
    with tarfile.open(isolated) as data:
        assert [entry.name for entry in data if entry.issym()] == ["workspace/файл"]
        assert json.load(data.extractfile(helper["LINKS"])) == links
        assert all(b"secret from outside" not in data.extractfile(e).read() for e in data if e.isfile())
    linked_thread = str(uuid.uuid4())
    other = volume / "chats" / linked_thread
    def restore_links(quarantine):
        with isolated.open("rb") as data:
            return helper["restore"](volume, linked_thread, workspace, receipt["sha256"], data, quarantine)
    rejected(lambda: restore_links(False))
    assert not other.exists()
    assert restore_links(True) == restore_links(True) == receipt
    rejected(lambda: restore_links(False))
    assert (other / "workspace/файл").is_symlink()
    assert not os.path.lexists(other / "workspace/outside")
    assert not os.path.lexists(other / "workspace/.empty/внешний")
    metadata = other / helper["LINKS"]
    assert json.loads(metadata.read_text()) == links and metadata.stat().st_mode & 0o777 == 0o400
    assert helper["verify"](other, workspace, "") == receipt
    metadata.chmod(0o600)
    metadata.write_bytes(helper["link_bytes"]([links[0]]))
    rejected(lambda: restore_links(True))
    metadata.write_bytes(helper["link_bytes"]([["workspace/../bad", "/usr/bin/python3"]]))
    rejected(lambda: helper["verify"](other, workspace, ""))
    metadata.unlink()
    rejected(lambda: restore_links(True))
    (home / "telegram-files/input").symlink_to("anything")
    rejected(lambda: helper["export"](home, root / "bad-attachment.tgz", True))
    assert (root / "outside").read_text() == "secret from outside"
    (root / "outside").unlink()

    for name, kind, link in [
        ("workspace/../../outside", tarfile.REGTYPE, ""),
        ("/absolute", tarfile.REGTYPE, ""),
        ("file-sources/link", tarfile.SYMTYPE, "/etc/passwd"),
        ("workspace/link", tarfile.SYMTYPE, "../other"),
        ("workspace/link", tarfile.LNKTYPE, "workspace/script"),
        (helper["LINKS"], tarfile.SYMTYPE, "/tmp/outside"),
        ("workspace/pipe", tarfile.FIFOTYPE, ""),
        ("unexpected/file", tarfile.REGTYPE, ""),
    ]:
        data = io.BytesIO()
        with tarfile.open(fileobj=data, mode="w:gz") as bundle:
            header = tarfile.TarInfo(name)
            header.type = kind
            header.linkname = link
            bundle.addfile(header)
        for quarantine in [False, True]:
            data.seek(0)
            stage = Path(tempfile.mkdtemp(dir=root))
            rejected(lambda: helper["unpack"](stage, data, quarantine))
    assert not (root / "outside").exists()
print("ok")
