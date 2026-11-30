#!/usr/bin/env python3
"""Validate an encrypted MinIO backup's tar payload before extraction.

MinIO snapshots contain regular object files and directories only. Reject
links and special files so extraction cannot write outside the restore root.
"""
from pathlib import PurePosixPath
import sys
import tarfile


def validate_archive(path: str) -> None:
    seen = set()
    kinds = {}
    declared_object_count = None
    with tarfile.open(path, mode="r:gz") as archive:
        for member in archive.getmembers():
            raw_name = member.name
            if raw_name.startswith("/") or "\\" in raw_name:
                raise ValueError(f"unsafe archive path: {raw_name!r}")

            normalized = PurePosixPath(raw_name)
            parts = tuple(part for part in normalized.parts if part not in ("", "."))
            if any(part == ".." for part in parts):
                raise ValueError(f"path traversal in archive: {raw_name!r}")

            name = "/".join(parts)
            if not name:
                if member.isdir():
                    continue
                raise ValueError(f"invalid archive root entry: {raw_name!r}")

            if name in seen:
                raise ValueError(f"duplicate archive path: {name!r}")
            seen.add(name)

            if not (member.isdir() or member.isfile()):
                raise ValueError(f"unsupported archive entry type: {raw_name!r}")

            kinds[name] = "dir" if member.isdir() else "file"
            if name == "object-count.txt":
                if not member.isfile() or member.size > 64:
                    raise ValueError("invalid object-count.txt")
                stream = archive.extractfile(member)
                raw_count = stream.read(64).decode("ascii").strip() if stream else ""
                if not raw_count.isdigit():
                    raise ValueError("object-count.txt must contain a non-negative integer")
                declared_object_count = int(raw_count)

    # Check after reading all headers so entry order cannot bypass the
    # file-as-parent guard (a malicious archive may list children first).
    for name in kinds:
        parts = name.split("/")
        for index in range(1, len(parts)):
            parent = "/".join(parts[:index])
            if kinds.get(parent) == "file":
                raise ValueError(f"file used as directory: {parent!r}")

    if kinds.get("objects") != "dir":
        raise ValueError("snapshot is missing objects/ directory")
    if kinds.get("manifest.txt") != "file":
        raise ValueError("snapshot is missing manifest.txt")
    if declared_object_count is None:
        raise ValueError("snapshot is missing object-count.txt")
    actual_object_count = sum(
        1 for name, kind in kinds.items()
        if name.startswith("objects/") and kind == "file"
    )
    if actual_object_count != declared_object_count:
        raise ValueError(
            f"object count mismatch: manifest says {declared_object_count}, archive contains {actual_object_count}"
        )


if __name__ == "__main__":
    if len(sys.argv) != 2:
        raise SystemExit("Usage: validate-minio-archive.py SNAPSHOT.tar.gz")
    try:
        validate_archive(sys.argv[1])
    except (OSError, tarfile.TarError, ValueError) as error:
        print(f"Unsafe MinIO backup archive: {error}", file=sys.stderr)
        raise SystemExit(1)
