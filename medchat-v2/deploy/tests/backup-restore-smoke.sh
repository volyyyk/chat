#!/usr/bin/env bash
# Destructive, isolated CI-only round-trip test for production backup scripts.
set -euo pipefail

if [[ "${CI:-}" != "true" || "${CI_BACKUP_RESTORE_SMOKE:-}" != "YES" ]]; then
  echo "This script is CI-only; set CI=true and CI_BACKUP_RESTORE_SMOKE=YES." >&2
  exit 2
fi

DEPLOY_DIR="$(cd "$(dirname "$0")/.." && pwd)"
cd "$DEPLOY_DIR"
if [[ -e .env.prod || -e .backup.env || -e backups ]]; then
  echo "Refusing to overwrite existing deploy secrets or backups." >&2
  exit 2
fi

COMPOSE=(docker compose --env-file .env.prod -f docker-compose.prod.yml)
cleanup() {
  "${COMPOSE[@]}" down -v --remove-orphans >/dev/null 2>&1 || true
  rm -f .env.prod .backup.env
  rm -rf backups
}
trap cleanup EXIT

DB_PASSWORD="$(openssl rand -hex 32)"
MINIO_ACCESS_KEY="mc$(openssl rand -hex 8)"
MINIO_SECRET_KEY="$(openssl rand -hex 32)"
BACKUP_PASSPHRASE="$(openssl rand -hex 32)"
BACKUP_HMAC_KEY="$(openssl rand -hex 32)"
MC_IMAGE="docker.io/pgsty/mc:RELEASE.2026-11-12T00-00-00Z"
BACKUP_MC_IMAGE="docker.io/pgsty/silo:RELEASE.2026-11-09T00-00-00Z"

python3 - "$DB_PASSWORD" "$MINIO_ACCESS_KEY" "$MINIO_SECRET_KEY" "$MC_IMAGE" <<'PY'
from pathlib import Path
import sys

path = Path(".env.prod.example")
values = dict(zip(
    ("DB_PASSWORD", "MINIO_ACCESS_KEY", "MINIO_SECRET_KEY", "MINIO_MC_IMAGE"),
    sys.argv[1:],
))
lines = path.read_text(encoding="utf-8").splitlines()
for key, value in values.items():
    lines = [f"{key}={value}" if line.startswith(f"{key}=") else line for line in lines]
Path(".env.prod").write_text("\n".join(lines) + "\n", encoding="utf-8")
PY

cat > .backup.env <<EOF
MINIO_BACKUP_PASSPHRASE=$BACKUP_PASSPHRASE
MINIO_BACKUP_HMAC_KEY=$BACKUP_HMAC_KEY
MINIO_MC_IMAGE=$BACKUP_MC_IMAGE
EOF
chmod 600 .env.prod .backup.env

"${COMPOSE[@]}" up -d postgres minio
for attempt in $(seq 1 60); do
  if "${COMPOSE[@]}" exec -T postgres pg_isready -U medchat -d medchat_v2 >/dev/null 2>&1; then
    break
  fi
  if [[ "$attempt" == "60" ]]; then
    echo "PostgreSQL did not become ready" >&2
    exit 1
  fi
  sleep 2
done
"${COMPOSE[@]}" run --rm minio-init

"${COMPOSE[@]}" exec -T postgres psql -v ON_ERROR_STOP=1 -U medchat -d medchat_v2 \
  -c "CREATE TABLE backup_restore_smoke (id integer PRIMARY KEY, value text NOT NULL)" \
  -c "INSERT INTO backup_restore_smoke VALUES (1, 'before-restore')"

MINIO_ID="$("${COMPOSE[@]}" ps -q minio)"
export MINIO_ACCESS_KEY MINIO_SECRET_KEY
MINIO_BUCKET="medchat-files"
export MINIO_BUCKET
docker run --rm \
  --network "container:${MINIO_ID}" \
  --entrypoint /bin/sh \
  --env MINIO_ACCESS_KEY --env MINIO_SECRET_KEY --env MINIO_BUCKET \
  "$BACKUP_MC_IMAGE" -ec '
    mc alias set local http://127.0.0.1:9000 "$MINIO_ACCESS_KEY" "$MINIO_SECRET_KEY"
    printf "before-restore\n" > /tmp/restore-check.txt
    mc cp /tmp/restore-check.txt "local/$MINIO_BUCKET/restore-check.txt"
  '

bash ./backup.sh
DB_BACKUP="$(find backups -maxdepth 1 -type f -name 'medchat-*.sql.gz.enc' | sort | tail -n 1)"
MINIO_BACKUP="$(find backups -maxdepth 1 -type f -name 'minio-*.tar.gz.enc' | sort | tail -n 1)"
[[ -n "$DB_BACKUP" && -n "$MINIO_BACKUP" ]]

"${COMPOSE[@]}" exec -T postgres psql -v ON_ERROR_STOP=1 -U medchat -d medchat_v2 \
  -c "UPDATE backup_restore_smoke SET value='mutated-after-backup' WHERE id=1"
docker run --rm \
  --network "container:${MINIO_ID}" \
  --entrypoint /bin/sh \
  --env MINIO_ACCESS_KEY --env MINIO_SECRET_KEY --env MINIO_BUCKET \
  "$BACKUP_MC_IMAGE" -ec '
    mc alias set local http://127.0.0.1:9000 "$MINIO_ACCESS_KEY" "$MINIO_SECRET_KEY"
    mc rm "local/$MINIO_BUCKET/restore-check.txt"
  '

CONFIRM_POSTGRES_RESTORE=YES bash ./restore-postgres.sh "$DB_BACKUP"
CONFIRM_MINIO_RESTORE=YES bash ./restore-minio.sh "$MINIO_BACKUP"

DB_VALUE="$("${COMPOSE[@]}" exec -T postgres psql -At -U medchat -d medchat_v2 -c "SELECT value FROM backup_restore_smoke WHERE id=1" | tr -d '\r\n')"
[[ "$DB_VALUE" == "before-restore" ]]

OBJECT_VALUE="$(docker run --rm \
  --network "container:${MINIO_ID}" \
  --entrypoint /bin/sh \
  --env MINIO_ACCESS_KEY --env MINIO_SECRET_KEY --env MINIO_BUCKET \
  "$BACKUP_MC_IMAGE" -ec '
    mc alias set local http://127.0.0.1:9000 "$MINIO_ACCESS_KEY" "$MINIO_SECRET_KEY" >/dev/null
    mc cat "local/$MINIO_BUCKET/restore-check.txt"
  ' | tr -d '\r\n')"
[[ "$OBJECT_VALUE" == "before-restore" ]]

echo "PostgreSQL and MinIO backup/restore round-trip passed."
