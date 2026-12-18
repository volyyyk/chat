#!/usr/bin/env bash
# Loomed — остановка бесплатного тестового стенда (см. stand-up.sh).
#   ./stand-down.sh            остановить контур и туннель (данные остаются)
#   ./stand-down.sh --volumes  остановить и удалить тома БД/файлов
set -euo pipefail
cd "$(dirname "$0")"

if [ -f .stand-tunnel.pid ]; then
  pid="$(cat .stand-tunnel.pid 2>/dev/null || true)"
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    kill "$pid" 2>/dev/null || true
    echo "Туннель остановлен (pid $pid)."
  fi
  rm -f .stand-tunnel.pid
fi

if [ -f .env.prod ] && docker compose version >/dev/null 2>&1; then
  docker compose --env-file .env.prod -f docker-compose.prod.yml down "$@"
else
  echo "Контур уже остановлен или .env.prod отсутствует."
fi
