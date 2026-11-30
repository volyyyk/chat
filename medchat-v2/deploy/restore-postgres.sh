#!/usr/bin/env bash
# Restore an encrypted PostgreSQL logical dump after HMAC verification.
# This overwrites database contents; require an explicit operator confirmation.
set -euo pipefail
umask 077

cd "$(dirname "$0")"
SNAPSHOT="${1:-}"
if [ ! -f .env.prod ] || [ ! -f .backup.env ]; then
  echo "Missing deploy/.env.prod or deploy/.backup.env" >&2
  exit 1
fi
if [ -z "$SNAPSHOT" ] || [ ! -f "$SNAPSHOT" ]; then
  echo "Usage: CONFIRM_POSTGRES_RESTORE=YES bash ./restore-postgres.sh backups/medchat-<stamp>.sql.gz.enc" >&2
  exit 2
fi
if [ "${CONFIRM_POSTGRES_RESTORE:-}" != "YES" ]; then
  echo "Refusing destructive PostgreSQL restore; set CONFIRM_POSTGRES_RESTORE=YES after verifying the target." >&2
  exit 2
fi

read_env() {
  grep -E "^${1}=" .env.prod | tail -1 | cut -d= -f2-
}
read_backup_env() {
  grep -E "^${1}=" .backup.env | tail -1 | cut -d= -f2-
}
DB_USER="$(read_env DB_USER)"
DB_NAME="$(read_env DB_NAME)"
MINIO_BACKUP_PASSPHRASE="$(read_backup_env MINIO_BACKUP_PASSPHRASE)"
MINIO_BACKUP_HMAC_KEY="$(read_backup_env MINIO_BACKUP_HMAC_KEY)"
: "${DB_USER:?DB_USER is not set in .env.prod}"
: "${DB_NAME:?DB_NAME is not set in .env.prod}"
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
PLAINTEXT="$TMPDIR/database.sql.gz"
openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 \
  -pass env:MINIO_BACKUP_PASSPHRASE -in "$SNAPSHOT" -out "$PLAINTEXT"
gzip -t "$PLAINTEXT"

gzip -dc "$PLAINTEXT" | docker compose --env-file .env.prod -f docker-compose.prod.yml exec -T postgres \
  psql -v ON_ERROR_STOP=1 -U "$DB_USER" "$DB_NAME"

echo "Restored PostgreSQL database $DB_NAME from $SNAPSHOT"
