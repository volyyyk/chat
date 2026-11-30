from datetime import datetime, timezone
from pathlib import Path
import importlib.util
import os
import tempfile
import unittest

DEPLOY_DIR = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    "check_backup_freshness",
    DEPLOY_DIR / "check-backup-freshness.py",
)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)
check = MODULE.check


class BackupFreshnessTests(unittest.TestCase):
    def make_set(self, directory, stamp):
        db = directory / f"medchat-{stamp}.sql.gz.enc"
        minio = directory / f"minio-{stamp}.tar.gz.enc"
        for path in (db, minio):
            path.write_bytes(b"encrypted")
            Path(str(path) + ".hmac").write_text("a" * 64, encoding="ascii")
        return db, minio

    def test_accepts_complete_recent_pair(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            stamp = datetime.now(timezone.utc).strftime("%Y-%m-%d-%H%M%S")
            self.make_set(directory, stamp)
            check(directory)

    def test_rejects_missing_minio_snapshot(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            stamp = datetime.now(timezone.utc).strftime("%Y-%m-%d-%H%M%S")
            db, _ = self.make_set(directory, stamp)
            (directory / f"minio-{stamp}.tar.gz.enc").unlink()
            with self.assertRaisesRegex(RuntimeError, "incomplete"):
                check(directory)

    def test_rejects_invalid_hmac_sidecar(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            stamp = datetime.now(timezone.utc).strftime("%Y-%m-%d-%H%M%S")
            db, _ = self.make_set(directory, stamp)
            Path(str(db) + ".hmac").write_text("not-a-digest", encoding="ascii")
            with self.assertRaisesRegex(RuntimeError, "Invalid HMAC"):
                check(directory)

    def test_rejects_stale_backup(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            stamp = datetime.now(timezone.utc).strftime("%Y-%m-%d-%H%M%S")
            db, _ = self.make_set(directory, stamp)
            old = datetime.now(timezone.utc).timestamp() - 40 * 3600
            os.utime(db, (old, old))
            with self.assertRaisesRegex(RuntimeError, "stale"):
                check(directory)


if __name__ == "__main__":
    unittest.main()
