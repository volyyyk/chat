#!/usr/bin/env bash
# Restore an encrypted MinIO snapshot. Destructive synchronization requires
# explicit CONFIRM_MINIO_RESTORE=YES because objects absent from the snapshot
# are removed from the destination bucket.
set -euo pipefail
umask 077

cd "$(dirname "$0")"
if [ ! -f .env.prod ] || [ ! -f .backup.env ]; then
  echo "Missing deploy/.env.prod or deploy/.backup.env" >&2
  exit 1
fi
SNAPSHOT="${1:-}"
if [ -z "$SNAPSHOT" ] || [ ! -f "$SNAPSHOT" ]; then
  echo "Usage: CONFIRM_MINIO_RESTORE=YES ./restore-minio.sh backups/minio-<stamp>.tar.gz.enc" >&2
  exit 2
fi
if [ "${CONFIRM_MINIO_RESTORE:-}" != "YES" ]; then
  echo "Refusing destructive MinIO restore; set CONFIRM_MINIO_RESTORE=YES after verifying the target." >&2
  exit 2
fi

read_env() {
  grep -E "^${1}=" .env.prod | tail -1 | cut -d= -f2-
}
read_backup_env() {
  grep -E "^${1}=" .backup.env | tail -1 | cut -d= -f2-
}
MINIO_BACKUP_PASSPHRASE="$(read_backup_env MINIO_BACKUP_PASSPHRASE)"
MINIO_BACKUP_HMAC_KEY="$(read_backup_env MINIO_BACKUP_HMAC_KEY)"
MINIO_BUCKET="$(read_env MINIO_BUCKET)"
MINIO_BUCKET="${MINIO_BUCKET:-medchat-files}"
MC_IMAGE="$(read_backup_env MINIO_MC_IMAGE)"
MC_IMAGE="${MC_IMAGE:-minio/mc:RELEASE.2025-08-13T08-35-41Z}"
: "${MINIO_BACKUP_PASSPHRASE:?Set MINIO_BACKUP_PASSPHRASE in .backup.env}"
: "${MINIO_BACKUP_HMAC_KEY:?Set MINIO_BACKUP_HMAC_KEY in .backup.env}"
if [[ "$MINIO_BACKUP_PASSPHRASE" == CHANGE_ME* || "${#MINIO_BACKUP_PASSPHRASE}" -lt 32 || "$MINIO_BACKUP_HMAC_KEY" == CHANGE_ME* || "${#MINIO_BACKUP_HMAC_KEY}" -lt 32 ]]; then
  echo "Replace both backup key placeholders with independent secrets of at least 32 characters" >&2
  exit 1
fi
export MINIO_BACKUP_PASSPHRASE

hmac_sha256() {
  MINIO_BACKUP_HMAC_KEY="$MINIO_BACKUP_HMAC_KEY" python3 - "$1" <<'PY'
import hashlib
import hmac
import os
import sys

digest = hmac.new(
    os.environ["MINIO_BACKUP_HMAC_KEY"].encode("utf-8"),
    digestmod=hashlib.sha256,
)
with open(sys.argv[1], "rb") as source:
    for chunk in iter(lambda: source.read(1024 * 1024), b""):
        digest.update(chunk)
print(digest.hexdigest())
PY
}

HMAC_FILE="${SNAPSHOT}.hmac"
if [ ! -f "$HMAC_FILE" ]; then
  echo "Missing HMAC sidecar: $HMAC_FILE" >&2
  exit 1
fi
EXPECTED="$(tr -d '\r\n' < "$HMAC_FILE")"
ACTUAL="$(hmac_sha256 "$SNAPSHOT")"
if [ -z "$EXPECTED" ] || [ "$ACTUAL" != "$EXPECTED" ]; then
  echo "Snapshot authentication failed; refusing to decrypt or restore." >&2
  exit 1
fi

TMPDIR="$(mktemp -d)"
trap 'rm -rf -- "$TMPDIR"' EXIT
PLAINTEXT="$TMPDIR/snapshot.tar.gz"
openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 \
  -pass env:MINIO_BACKUP_PASSPHRASE -in "$SNAPSHOT" -out "$PLAINTEXT"

# Reject absolute paths and traversal entries before extraction.
if tar -tzf "$PLAINTEXT" | grep -E '(^/|(^|/)\.\.(/|$))' >/dev/null; then
  echo "Unsafe path in backup archive; refusing extraction." >&2
  exit 1
fi
mkdir -p "$TMPDIR/restore"
tar -xzf "$PLAINTEXT" -C "$TMPDIR/restore"
if [ ! -d "$TMPDIR/restore/objects" ]; then
  echo "Snapshot does not contain the expected objects/ directory." >&2
  exit 1
fi

COMPOSE=(docker compose --env-file .env.prod -f docker-compose.prod.yml)
MINIO_ID="$("${COMPOSE[@]}" ps -q minio)"
if [ -z "$MINIO_ID" ]; then
  echo "MinIO container is not running; refusing to restore" >&2
  exit 1
fi
MINIO_ACCESS_KEY="$(read_env MINIO_ROOT_USER)"
MINIO_SECRET_KEY="$(read_env MINIO_ROOT_PASSWORD)"
: "${MINIO_ACCESS_KEY:?Set MINIO_ROOT_USER in .env.prod}"
: "${MINIO_SECRET_KEY:?Set MINIO_ROOT_PASSWORD in .env.prod}"

export MINIO_ACCESS_KEY MINIO_SECRET_KEY MINIO_BUCKET
docker run --rm \
  --network "container:${MINIO_ID}" \
  --entrypoint /bin/sh \
  --env MINIO_ACCESS_KEY \
  --env MINIO_SECRET_KEY \
  --env MINIO_BUCKET \
  -v "$TMPDIR/restore:/backup:ro" \
  "$MC_IMAGE" -ec '
    mc alias set local http://127.0.0.1:9000 "$MINIO_ACCESS_KEY" "$MINIO_SECRET_KEY"
    mc stat "local/$MINIO_BUCKET" >/dev/null
    mc mirror --overwrite --preserve --remove /backup/objects "local/$MINIO_BUCKET"
  '

echo "Restored MinIO bucket $MINIO_BUCKET from $SNAPSHOT"
