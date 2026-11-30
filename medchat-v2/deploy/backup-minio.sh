#!/usr/bin/env bash
# Snapshot the current MinIO bucket into a timestamped, restorable directory.
# Run from deploy/; normally invoked by backup.sh after the PostgreSQL dump.
set -euo pipefail

cd "$(dirname "$0")"
if [ ! -f .env.prod ]; then
  echo "Missing deploy/.env.prod" >&2
  exit 1
fi

STAMP="${1:-$(date +%F-%H%M)}"
DEST="backups/minio-${STAMP}"
MC_IMAGE="${MINIO_MC_IMAGE:-minio/mc:RELEASE.2025-08-13T08-35-41Z}"
COMPOSE=(docker compose --env-file .env.prod -f docker-compose.prod.yml)

MINIO_ID="$("${COMPOSE[@]}" ps -q minio)"
if [ -z "$MINIO_ID" ]; then
  echo "MinIO container is not running; refusing to create an empty backup" >&2
  exit 1
fi

MINIO_ACCESS_KEY="$("${COMPOSE[@]}" exec -T minio printenv MINIO_ROOT_USER | tr -d '\r')"
MINIO_SECRET_KEY="$("${COMPOSE[@]}" exec -T minio printenv MINIO_ROOT_PASSWORD | tr -d '\r')"
MINIO_BUCKET="$(grep -E '^MINIO_BUCKET=' .env.prod | tail -1 | cut -d= -f2-)"
MINIO_BUCKET="${MINIO_BUCKET:-medchat-files}"
: "${MINIO_ACCESS_KEY:?MinIO root user is unavailable}"
: "${MINIO_SECRET_KEY:?MinIO root password is unavailable}"

mkdir -p "$DEST/objects"
touch "$DEST/.incomplete"

# Use the MinIO Client in an ephemeral container sharing MinIO's network
# namespace. Credentials are passed as environment variables, never argv.
docker run --rm \
  --network "container:${MINIO_ID}" \
  --entrypoint /bin/sh \
  -e MINIO_ACCESS_KEY="$MINIO_ACCESS_KEY" \
  -e MINIO_SECRET_KEY="$MINIO_SECRET_KEY" \
  -e MINIO_BUCKET="$MINIO_BUCKET" \
  -v "$(pwd)/$DEST:/backup" \
  "$MC_IMAGE" -ec '
    mc alias set local http://127.0.0.1:9000 "$MINIO_ACCESS_KEY" "$MINIO_SECRET_KEY"
    mc stat "local/$MINIO_BUCKET" >/dev/null
    mc mirror --overwrite "local/$MINIO_BUCKET" /backup/objects
    find /backup/objects -type f | wc -l > /backup/object-count.txt
  '

printf 'bucket=%s\ncreated_at=%s\n' "$MINIO_BUCKET" "$(date -u +%FT%TZ)" > "$DEST/manifest.txt"
rm -f "$DEST/.incomplete"

# Keep 14 days of completed point-in-time snapshots.
find backups -mindepth 1 -maxdepth 1 -type d -name 'minio-*' -mtime +14 \
  ! -exec test -e '{}/.incomplete' \; -exec rm -rf -- {} +

echo "$(date '+%F %T') MinIO snapshot: $DEST"
