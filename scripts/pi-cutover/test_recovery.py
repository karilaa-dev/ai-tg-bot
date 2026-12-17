"""Exercise the host workflow on disposable files with no Docker daemon."""
import hashlib
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
from unittest.mock import patch
import uuid

import recovery


class RecoveryTest(unittest.TestCase):
    def test_capture_verify_and_stage(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            volumes = base / "volumes"
            data, files = volumes / "data", volumes / "files"
            (data / "pi").mkdir(parents=True)
            (data / "pi" / "session").write_text("old")
            files.mkdir()
            key = str(uuid.uuid4())
            (files / key).write_bytes(b"hello")
            db = sqlite3.connect(data / recovery.DB)
            self.addCleanup(db.close)
            # Leave committed schema and data in the WAL during the simulated stopped copy.
            db.executescript("""
                pragma journal_mode=wal;
                create table turn_runs(status text);
                create table threads(pi_session_file text);
                insert into threads values('/app/data/pi/session');
                create table files(id text);
                create table file_sources(file_id text, transport text, remote_key text, locator_json text);
            """)
            db.execute("insert into files values(?)", (key,))
            db.execute("insert into file_sources values(?, 'local', ?, ?)",
                       (key, key, json.dumps({"size": 5, "sha256": hashlib.sha256(b"hello").hexdigest()})))
            db.commit()
            service = {"Spec": {"Mode": {"Replicated": {"Replicas": 1}}, "TaskTemplate": {"ContainerSpec": {
                "Image": "worker", "Mounts": [{"Type": "volume", "Source": n, "Target": v}
                                              for n, v in recovery.MOUNTS.items()],
                "Env": ["DB_URL=sqlite:/app/data/" + recovery.DB, "FILE_STORAGE_PATH=/app/data/files"],
            }}}}
            staged = []

            def fake_docker(*args):
                match args[:2]:
                    case ("service", "inspect"):
                        return json.dumps([service])
                    case ("image", "inspect"):
                        return "sha256:test"
                    case ("ps", "-q"):
                        return ""
                    case ("volume", "inspect"):
                        return json.dumps([{"Mountpoint": str(volumes / args[2]), "Driver": "local"}])
                    case ("image", "save"):
                        Path(args[3]).write_text("image")
                    case ("volume", "create"):
                        name = str(uuid.uuid4())
                        staged.append(volumes / name)
                        staged[-1].mkdir()
                        return name
                    case _:
                        self.fail(str(args))

            with patch.object(recovery, "docker", fake_docker):
                root = base / "backup"
                with self.assertRaisesRegex(ValueError, "zero replicas"):
                    recovery.capture(root, "worker", "sha256:test")
                service["Spec"]["Mode"]["Replicated"]["Replicas"] = 0
                with self.assertRaisesRegex(ValueError, "image has changed"):
                    recovery.capture(root, "worker", "sha256:wrong")
                recovery.capture(root, "worker", "sha256:test")
                db.close()
                recovery.stage(root)
                self.assertEqual((staged[1] / key).read_bytes(), b"hello")
                self.assertEqual((staged[0] / "pi" / "session").read_text(), "old")
                check = sqlite3.connect(root / "rehearsal.db")
                self.assertEqual(check.execute("select count(*) from file_sources").fetchone(), (1,))
                check.close()
                (root / "files" / key).write_bytes(b"tampered")
                with self.assertRaisesRegex(ValueError, "checksum"):
                    recovery.stage(root)
                self.assertEqual(len(staged), 2)


if __name__ == "__main__":
    unittest.main()
