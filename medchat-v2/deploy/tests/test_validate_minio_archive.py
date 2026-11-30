import io
import os
from pathlib import Path
import tarfile
import tempfile
import unittest
import importlib.util

DEPLOY_DIR = Path(__file__).resolve().parents[1]
SPEC = importlib.util.spec_from_file_location(
    "validate_minio_archive",
    DEPLOY_DIR / "validate-minio-archive.py",
)
MODULE = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(MODULE)
validate_archive = MODULE.validate_archive


class ValidateMinioArchiveTests(unittest.TestCase):
    def make_archive(self, members):
        handle = tempfile.NamedTemporaryFile(suffix=".tar.gz", delete=False)
        handle.close()
        with tarfile.open(handle.name, "w:gz") as archive:
            for entry in members:
                name, kind = entry[:2]
                payload_override = entry[2] if len(entry) > 2 else b"test"
                info = tarfile.TarInfo(name)
                if kind == "file":
                    payload = payload_override
                    info.size = len(payload)
                    archive.addfile(info, io.BytesIO(payload))
                elif kind == "dir":
                    info.type = tarfile.DIRTYPE
                    archive.addfile(info)
                elif kind == "symlink":
                    info.type = tarfile.SYMTYPE
                    info.linkname = "../../outside"
                    archive.addfile(info)
                elif kind == "hardlink":
                    info.type = tarfile.LNKTYPE
                    info.linkname = "../../outside"
                    archive.addfile(info)
        self.addCleanup(lambda: os.path.exists(handle.name) and os.unlink(handle.name))
        return handle.name

    def test_accepts_regular_minio_snapshot(self):
        path = self.make_archive([
            (".", "dir"),
            ("./objects", "dir"),
            ("./objects/a.pdf", "file"),
            ("./manifest.txt", "file", b"bucket=medchat-files"),
            ("./object-count.txt", "file", b"1"),
        ])
        validate_archive(path)

    def test_rejects_parent_traversal(self):
        path = self.make_archive([("../outside.txt", "file")])
        with self.assertRaisesRegex(ValueError, "traversal"):
            validate_archive(path)

    def test_rejects_absolute_paths(self):
        path = self.make_archive([("/tmp/outside.txt", "file")])
        with self.assertRaisesRegex(ValueError, "unsafe archive path"):
            validate_archive(path)

    def test_rejects_symlinks_and_hardlinks(self):
        for kind in ("symlink", "hardlink"):
            with self.subTest(kind=kind):
                path = self.make_archive([("objects/link", kind)])
                with self.assertRaisesRegex(ValueError, "unsupported archive entry"):
                    validate_archive(path)

    def test_rejects_duplicate_normalized_paths(self):
        path = self.make_archive([("objects/a", "file"), ("./objects/a", "file")])
        with self.assertRaisesRegex(ValueError, "duplicate"):
            validate_archive(path)

    def test_rejects_a_file_used_as_parent_directory(self):
        path = self.make_archive([("objects", "file"), ("objects/a", "file")])
        with self.assertRaisesRegex(ValueError, "file used as directory"):
            validate_archive(path)

    def test_rejects_parent_conflict_even_when_child_is_listed_first(self):
        path = self.make_archive([("objects/a", "file"), ("objects", "file")])
        with self.assertRaisesRegex(ValueError, "file used as directory"):
            validate_archive(path)

    def test_rejects_snapshot_object_count_mismatch(self):
        path = self.make_archive([
            ("objects", "dir"),
            ("objects/a.pdf", "file"),
            ("manifest.txt", "file", b"bucket=medchat-files\n"),
            ("object-count.txt", "file", b"2\n"),
        ])
        with self.assertRaisesRegex(ValueError, "object count mismatch"):
            validate_archive(path)

    def test_rejects_snapshot_missing_manifest(self):
        path = self.make_archive([
            ("objects", "dir"),
            ("object-count.txt", "file", b"0\n"),
        ])
        with self.assertRaisesRegex(ValueError, "manifest.txt"):
            validate_archive(path)


if __name__ == "__main__":
    unittest.main()
