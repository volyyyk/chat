#!/usr/bin/env bash
# Loomed — минимальный бесплатный онлайн-стенд для закрытой альфы.
#
# Поднимает прод-контур (Postgres, Redis, MinIO, server, nginx) и бесплатный
# публичный HTTPS-адрес через Cloudflare Quick Tunnel (trycloudflare.com, без
# аккаунта и без домена). Адрес живёт, пока запущен процесс туннеля, и меняется
# при каждом перезапуске скрипта — это тестовый стенд, не для реальных данных.
#
#   ./stand-up.sh
#
# Переменные:
#   TUNNEL_PORT=8080   локальный порт nginx (docker-compose.prod.yml)
#   SKIP_BUILD=1       не пересобирать образы, если уже собраны
#   NO_SEED=1          не создавать тестовые аккаунты
set -euo pipefail
cd "$(dirname "$0")"

TUNNEL_PORT="${TUNNEL_PORT:-8080}"
ENV_FILE=".env.prod"
TUNNEL_LOG=".tunnel.log"
TUNNEL_PID=".stand-tunnel.pid"
BIN="bin/cloudflared"

info() { printf '\033[36m▸ %s\033[0m\n' "$*"; }
ok()   { printf '\033[32m✓ %s\033[0m\n' "$*"; }
warn() { printf '\033[33m! %s\033[0m\n' "$*" >&2; }
die()  { printf '\033[31m✗ %s\033[0m\n' "$*" >&2; exit 1; }

rand_hex() {
  if command -v openssl >/dev/null 2>&1; then openssl rand -hex "$1"
  else head -c "$1" /dev/urandom | od -An -tx1 | tr -d ' \n'; fi
}

set_env() {
  local key="$1" value="$2"
  python3 - "$ENV_FILE" "$key" "$value" <<'PY'
import sys
path, key, value = sys.argv[1], sys.argv[2], sys.argv[3]
lines = open(path, encoding='utf-8').read().splitlines()
found = False
out = []
for line in lines:
    if line.startswith(key + '='):
        out.append(f"{key}={value}")
        found = True
    else:
        out.append(line)
if not found:
    out.append(f"{key}={value}")
open(path, 'w', encoding='utf-8').write('\n'.join(out) + '\n')
PY
}

# --- 1. Docker ---------------------------------------------------------------
if ! command -v docker >/dev/null 2>&1; then
  if [ "${INSTALL_DOCKER:-1}" = "1" ]; then
    info "Docker не найден — ставлю (get.docker.com)…"
    if [ "$(id -u)" = "0" ]; then curl -fsSL https://get.docker.com | sh
    elif command -v sudo >/dev/null 2>&1; then curl -fsSL https://get.docker.com | sudo sh
    else die "Нет прав root/sudo: установите Docker вручную и повторите."; fi
  else
    die "Docker не установлен. Поставьте Docker Engine + docker compose plugin."
  fi
fi
docker compose version >/dev/null 2>&1 || die "Не найден плагин 'docker compose'."
if ! docker info >/dev/null 2>&1; then
  die "Docker daemon недоступен. Запустите его (sudo systemctl start docker) или проверьте права пользователя."
fi

# --- 2. Секреты в .env.prod ---------------------------------------------------
if [ ! -f "$ENV_FILE" ]; then
  [ -f .env.prod.example ] || die "Нет .env.prod.example."
  cp .env.prod.example "$ENV_FILE"
  chmod 600 "$ENV_FILE"
  info "Сгенерированы новые секреты в $ENV_FILE"
fi
# Значение из .env.prod без комментария и пробелов.
env_value() {
  grep -E "^${1}=" "$ENV_FILE" | head -1 | cut -d= -f2- | sed -E 's/ *#.*$//' | tr -d '[:space:]' || true
}
is_placeholder() {
  local v="$1"
  [ -z "$v" ] && return 0
  # Кириллица/не-ASCII в примере («задайте_…») — это подсказка, а не секрет.
  printf '%s' "$v" | LC_ALL=C grep -q '[^ -~]' && return 0
  printf '%s' "$v" | grep -qiE '^(change|replace|your|example|secret|placehold)' && return 0
  return 1
}
# Заполняем пустые/примерные секреты, не трогая уже заданные длинные значения.
ensure_secret() {
  local key="$1" len="$2"
  local cur
  cur="$(env_value "$key")"
  if is_placeholder "$cur" || [ "${#cur}" -lt 16 ]; then
    set_env "$key" "$(rand_hex "$len")"
  fi
}
ensure_secret DB_PASSWORD 24
ensure_secret REDIS_PASSWORD 24
ensure_secret MINIO_SECRET_KEY 24
ensure_secret JWT_SECRET 32
ensure_secret ENCRYPTION_SECRET 32
ensure_secret SESSION_SECRET 32
# MinIO access key — логин (3–20 символов), не длинный hex-секрет.
MINIO_AK="$(env_value MINIO_ACCESS_KEY)"
if is_placeholder "$MINIO_AK" || [ "${#MINIO_AK}" -lt 3 ] || [ "${#MINIO_AK}" -gt 20 ]; then
  set_env MINIO_ACCESS_KEY "loomed$(rand_hex 4)"
fi

# --- 3. Бесплатный HTTPS-туннель (Cloudflare Quick Tunnel) -------------------
if [ -f "$TUNNEL_PID" ] && kill -0 "$(cat "$TUNNEL_PID" 2>/dev/null)" 2>/dev/null; then
  kill "$(cat "$TUNNEL_PID")" 2>/dev/null || true
  sleep 1
fi
if [ ! -x "$BIN" ]; then
  arch="$(uname -m)"
  case "$arch" in
    x86_64|amd64) asset="cloudflared-linux-amd64" ;;
    aarch64|arm64) asset="cloudflared-linux-arm64" ;;
    *) die "Неизвестная архитектура $arch для cloudflared" ;;
  esac
  mkdir -p bin
  info "Скачиваю cloudflared ($asset)…"
  curl -fsSL -o "$BIN" "https://github.com/cloudflare/cloudflared/releases/latest/download/$asset"
  chmod +x "$BIN"
fi
info "Открываю туннель к http://127.0.0.1:$TUNNEL_PORT …"
"$BIN" tunnel --url "http://127.0.0.1:$TUNNEL_PORT" --no-autoupdate > "$TUNNEL_LOG" 2>&1 &
echo $! > "$TUNNEL_PID"
TUNNEL_URL=""
for _ in $(seq 1 60); do
  TUNNEL_URL="$(grep -oE 'https://[a-z0-9-]+\.trycloudflare\.com' "$TUNNEL_LOG" | head -1 || true)"
  [ -n "$TUNNEL_URL" ] && break
  if ! kill -0 "$(cat "$TUNNEL_PID")" 2>/dev/null; then break; fi
  sleep 1
done
if [ -z "$TUNNEL_URL" ]; then
  warn "Туннель не выдал адрес. Последние строки $TUNNEL_LOG:"
  tail -n 20 "$TUNNEL_LOG" >&2 || true
  die "Не удалось получить публичный адрес trycloudflare.com."
fi
ok "Публичный адрес: $TUNNEL_URL"

# --- 4. Настройки стенда ------------------------------------------------------
set_env APP_ENV staging
set_env TEST_BALANCE_ENABLED true
set_env PUBLIC_API_URL "$TUNNEL_URL"
set_env CORS_ORIGINS "$TUNNEL_URL"
set_env TERMS_OF_SERVICE_URL "$TUNNEL_URL/terms"
set_env PRIVACY_POLICY_URL "$TUNNEL_URL/privacy"
set_env AUTH_COOKIE_SECURE true
set_env AUTH_COOKIE_SAME_SITE lax
set_env AUTH_COOKIE_DOMAIN ""
set_env DB_HOST postgres
set_env REDIS_HOST redis
set_env MINIO_ENDPOINT http://minio:9000
chmod 600 "$ENV_FILE"

# --- 5. Сборка web-клиента в deploy/web --------------------------------------
if [ ! -f web/index.html ]; then
  info "Собираю web-клиент…"
  if command -v npm >/dev/null 2>&1; then
    (cd ../web && npm ci --no-audit --no-fund && npm run build)
  else
    WEB_DIR="$(cd ../web && pwd)"
    docker run --rm -v "$WEB_DIR:/app" -w /app node:20-alpine \
      sh -c "npm ci --no-audit --no-fund && npm run build"
  fi
  mkdir -p web
  cp -a ../web/build/. web/
fi

# --- 6. Контур Docker ---------------------------------------------------------
info "Поднимаю контур (Postgres, Redis, MinIO, server, nginx)…"
if [ "${SKIP_BUILD:-0}" = "1" ]; then
  docker compose --env-file "$ENV_FILE" -f docker-compose.prod.yml up -d
else
  docker compose --env-file "$ENV_FILE" -f docker-compose.prod.yml up -d --build
fi

info "Жду готовности сервера (до 3 минут)…"
ready=""
for _ in $(seq 1 60); do
  if curl -fsS "http://127.0.0.1:$TUNNEL_PORT/ready" >/dev/null 2>&1; then ready=1; break; fi
  sleep 3
done
[ -n "$ready" ] || { docker compose --env-file "$ENV_FILE" -f docker-compose.prod.yml logs --tail 40 server >&2 || true; die "Сервер не поднялся за 3 минуты."; }

# --- 7. Тестовые аккаунты -----------------------------------------------------
if [ "${NO_SEED:-0}" != "1" ]; then
  info "Создаю тестовые аккаунты (TESTCLINIC / Test1234!)…"
  docker compose --env-file "$ENV_FILE" -f docker-compose.prod.yml exec -T server npm run seed:test >/dev/null 2>&1 \
    && ok "Тестовые аккаунты готовы" \
    || warn "Сид не отработал — вероятно, аккаунты уже есть или проверьте 'docker compose logs server'."
fi

# --- 8. Проверка через туннель ------------------------------------------------
info "Проверяю публичный адрес…"
public_ok=""
for _ in $(seq 1 20); do
  if curl -fsS "$TUNNEL_URL/ready" >/dev/null 2>&1; then public_ok=1; break; fi
  sleep 3
done
if [ -n "$public_ok" ]; then ok "Публичный адрес отвечает: $TUNNEL_URL/ready"
else warn "Публичный адрес пока не ответил — попробуйте открыть $TUNNEL_URL через минуту."; fi

cat <<EOF

════════════════════════════════════════════════════════════
  Loomed стенд запущен
  Адрес:           $TUNNEL_URL
  Локально:        http://127.0.0.1:$TUNNEL_PORT
  Аккаунты:        admin@medchat.test / doctor@medchat.test / patient1@medchat.test
  Пароль:          Test1234!   Код клиники: TESTCLINIC
  «+1000 ₽»:       включено (имитация оплаты, APP_ENV=staging)
  Адрес временный: меняется при каждом ./stand-up.sh; стенд только для тестов.
  Остановить:      ./stand-down.sh
════════════════════════════════════════════════════════════
EOF
