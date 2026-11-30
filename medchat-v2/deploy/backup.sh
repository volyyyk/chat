#!/usr/bin/env bash
# Combined encrypted backup: PostgreSQL logical dump + MinIO object snapshot.
# Run from deploy/; backup keys are isolated in .backup.env (never passed to app).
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

DB_USER="$(read_env DB_USER)"
DB_NAME="$(read_env DB_NAME)"
MINIO_BACKUP_PASSPHRASE="$(read_backup_env MINIO_BACKUP_PASSPHRASE)"
MINIO_BACKUP_HMAC_KEY="$(read_backup_env MINIO_BACKUP_HMAC_KEY)"
: "${DB_USER:?DB_USER is not set in .env.prod}"
: "${DB_NAME:?DB_NAME is not set in .env.prod}"
: "${MINIO_BACKUP_PASSPHRASE:?Set MINIO_BACKUP_PASSPHRASE in .backup.env}"
: "${MINIO_BACKUP_HMAC_KEY:?Set MINIO_BACKUP_HMAC_KEY in .backup.env}"
if [[ "$MINIO_BACKUP_PASSPHRASE" == CHANGE_ME* || "${#MINIO_BACKUP_PASSPHRASE}" -lt 32 ]]; then
  echo "MINIO_BACKUP_PASSPHRASE must be a real secret of at least 32 characters" >&2
  exit 1
fi
if [[ "$MINIO_BACKUP_HMAC_KEY" == CHANGE_ME* || "${#MINIO_BACKUP_HMAC_KEY}" -lt 32 ]]; then
  echo "MINIO_BACKUP_HMAC_KEY must be a separate real secret of at least 32 characters" >&2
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

mkdir -p backups
STAMP="$(date +%F-%H%M%S)"
TMP="backups/.medchat-${STAMP}.sql.gz"
OUT="backups/medchat-${STAMP}.sql.gz.enc"
DB_SNAPSHOT_READY=0
cleanup() {
  rm -f -- "$TMP"
  if [ "$DB_SNAPSHOT_READY" -ne 1 ]; then
    rm -f -- "$OUT" "${OUT}.hmac"
  fi
}
trap cleanup EXIT

COMPOSE=(docker compose --env-file .env.prod -f docker-compose.prod.yml)
"${COMPOSE[@]}" exec -T postgres pg_dump --clean --if-exists --no-owner --no-privileges -U "$DB_USER" "$DB_NAME" | gzip > "$TMP"

# Encrypt the database dump and authenticate the ciphertext with a separate HMAC key.
openssl enc -aes-256-cbc -salt -pbkdf2 -iter 200000 \
  -pass env:MINIO_BACKUP_PASSPHRASE -in "$TMP" -out "$OUT"
hmac_sha256 "$OUT" > "${OUT}.hmac"
DB_SNAPSHOT_READY=1
rm -f -- "$TMP"

# MinIO backup uses the same isolated keys and timestamp. A failure is fatal;
# the PostgreSQL snapshot remains encrypted and can be retried independently.
bash ./backup-minio.sh "$STAMP"

# Retain 14 days of encrypted database snapshots and HMAC sidecars.
find backups -maxdepth 1 -type f -name 'medchat-*.sql.gz.enc' -mtime +14 -delete
find backups -maxdepth 1 -type f -name 'medchat-*.sql.gz.enc.hmac' -mtime +14 -delete

trap - EXIT
echo "$(date '+%F %T') encrypted PostgreSQL + MinIO backup completed: $OUT"
