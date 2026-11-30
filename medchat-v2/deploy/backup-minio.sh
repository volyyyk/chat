#!/usr/bin/env bash
# Encrypted point-in-time snapshot of the current MinIO bucket.
# Normally invoked by backup.sh after the PostgreSQL dump.
set -euo pipefail
umask 077

cd "$(dirname "$0")"
if [ ! -f .env.prod ] || [ ! -f .backup.env ]; then
  echo "Missing deploy/.env.prod or deploy/.backup.env" >&2
  exit 1
fi

read_env() {
  grep -E "^${1}=" .env.prod | tail -1 | cut -d= -f2-
}
read_backup_env() {
  grep -E "^${1}=" .backup.env | tail -1 | cut -d= -f2-
}

STAMP="${1:-$(date +%F-%H%M%S)}"
WORKDIR="backups/.minio-${STAMP}.work"
ARCHIVE="backups/minio-${STAMP}.tar.gz"
ENCRYPTED="${ARCHIVE}.enc"
MC_IMAGE="$(read_backup_env MINIO_MC_IMAGE)"
MC_IMAGE="${MC_IMAGE:-docker.io/pgsty/silo:RELEASE.2026-11-09T00-00-00Z}"
MINIO_BUCKET="$(read_env MINIO_BUCKET)"
MINIO_BUCKET="${MINIO_BUCKET:-medchat-files}"
MINIO_BACKUP_PASSPHRASE="$(read_backup_env MINIO_BACKUP_PASSPHRASE)"
MINIO_BACKUP_HMAC_KEY="$(read_backup_env MINIO_BACKUP_HMAC_KEY)"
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

COMPOSE=(docker compose --env-file .env.prod -f docker-compose.prod.yml)
MINIO_ID="$("${COMPOSE[@]}" ps -q minio)"
if [ -z "$MINIO_ID" ]; then
  echo "MinIO container is not running; refusing to create an empty backup" >&2
  exit 1
fi

MINIO_ACCESS_KEY="$(read_env MINIO_ACCESS_KEY)"
MINIO_SECRET_KEY="$(read_env MINIO_SECRET_KEY)"
: "${MINIO_ACCESS_KEY:?Set MINIO_ACCESS_KEY in .env.prod}"
: "${MINIO_SECRET_KEY:?Set MINIO_SECRET_KEY in .env.prod}"

mkdir -p "$WORKDIR/objects"
touch "$WORKDIR/.incomplete"
cleanup() {
  rm -rf -- "$WORKDIR"
  rm -f -- "$ARCHIVE" "$ENCRYPTED" "${ENCRYPTED}.hmac"
}
trap cleanup EXIT

# Use an ephemeral MinIO Client container sharing MinIO's network namespace.
# Credentials are passed as environment variables, never as command arguments.
export MINIO_ACCESS_KEY MINIO_SECRET_KEY MINIO_BUCKET
docker run --rm \
  --network "container:${MINIO_ID}" \
  --entrypoint /bin/sh \
  --env MINIO_ACCESS_KEY \
  --env MINIO_SECRET_KEY \
  --env MINIO_BUCKET \
  -v "$(pwd)/$WORKDIR:/backup" \
  "$MC_IMAGE" -ec '
    mc alias set local http://127.0.0.1:9000 "$MINIO_ACCESS_KEY" "$MINIO_SECRET_KEY"
    mc stat "local/$MINIO_BUCKET" >/dev/null
    mc mirror --overwrite --preserve "local/$MINIO_BUCKET" /backup/objects
  '

# Count objects on the host: the minimal Silo image intentionally does not
# include GNU find/coreutils, while the deploy host provides them.
OBJECT_COUNT="$(find "$WORKDIR/objects" -type f | wc -l | tr -d '[:space:]')"
printf '%s\n' "$OBJECT_COUNT" > "$WORKDIR/object-count.txt"
printf 'bucket=%s\ncreated_at=%s\n' "$MINIO_BUCKET" "$(date -u +%FT%TZ)" > "$WORKDIR/manifest.txt"
rm -f "$WORKDIR/.incomplete"

# Encrypt the archive and authenticate the ciphertext with a separate HMAC key.
tar -C "$WORKDIR" -czf "$ARCHIVE" .
openssl enc -aes-256-cbc -salt -pbkdf2 -iter 200000 \
  -pass env:MINIO_BACKUP_PASSPHRASE -in "$ARCHIVE" -out "$ENCRYPTED"
hmac_sha256 "$ENCRYPTED" > "${ENCRYPTED}.hmac"

rm -rf -- "$WORKDIR"
rm -f -- "$ARCHIVE"
trap - EXIT

# Keep 14 days of encrypted snapshots only.
find backups -maxdepth 1 -type f -name 'minio-*.tar.gz.enc' -mtime +14 -delete
find backups -maxdepth 1 -type f -name 'minio-*.tar.gz.enc.hmac' -mtime +14 -delete

echo "$(date '+%F %T') encrypted MinIO snapshot: $ENCRYPTED"
