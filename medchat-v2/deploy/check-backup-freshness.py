#!/usr/bin/env python3
"""Fail if the newest PostgreSQL backup has no matching MinIO snapshot/HMAC."""
from datetime import datetime, timezone
from pathlib import Path
import re
import sys

MAX_AGE_SECONDS = 36 * 60 * 60
STAMP_PATTERN = re.compile(r"^medchat-(\d{4}-\d{2}-\d{2}-\d{6})\.sql\.gz\.enc$")


def check(directory: Path) -> None:
    db_backups = sorted(
        directory.glob("medchat-*.sql.gz.enc"),
        key=lambda path: path.stat().st_mtime,
        reverse=True,
    )
    if not db_backups:
        raise RuntimeError("No encrypted PostgreSQL backups found")

    latest = db_backups[0]
    match = STAMP_PATTERN.match(latest.name)
    if not match:
        raise RuntimeError(f"Unexpected PostgreSQL backup name: {latest.name}")

    stamp = match.group(1)
    minio = directory / f"minio-{stamp}.tar.gz.enc"
    required = [latest, Path(str(latest) + ".hmac"), minio, Path(str(minio) + ".hmac")]
    missing = [str(path.name) for path in required if not path.is_file()]
    if missing:
        raise RuntimeError("Backup set is incomplete; missing: " + ", ".join(missing))

    now = datetime.now(timezone.utc).timestamp()
    age = now - latest.stat().st_mtime
    if age < 0 or age > MAX_AGE_SECONDS:
        raise RuntimeError(f"Latest backup is stale ({age / 3600:.1f} hours old)")

    for sidecar in (Path(str(latest) + ".hmac"), Path(str(minio) + ".hmac")):
        if not re.fullmatch(r"[0-9a-fA-F]{64}", sidecar.read_text(encoding="ascii").strip()):
            raise RuntimeError(f"Invalid HMAC sidecar format: {sidecar.name}")

    print(f"Latest paired PostgreSQL + MinIO backup is present ({age / 3600:.1f} hours old)")


if __name__ == "__main__":
    try:
        if len(sys.argv) != 2:
            raise RuntimeError("Usage: check-backup-freshness.py BACKUP_DIRECTORY")
        check(Path(sys.argv[1]))
    except (OSError, RuntimeError, ValueError) as error:
        print(f"MedChat backup freshness check failed: {error}", file=sys.stderr)
        raise SystemExit(1)
