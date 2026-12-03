# Образ сервера MedChat (прод-контур — ../deploy/DEPLOY.md).
# Node 26.14.0 (server/package.json engines), Alpine. Нативный bcrypt собирается
# с python3/make/g++ в builder-слое (musl-пребилдов нет), в runtime остаётся
# только prod node_modules. Процесс работает от непривилегированного пользователя.

FROM node:26.14.0-alpine AS deps
WORKDIR /app
ENV NODE_ENV=production
COPY package*.json ./
# Версии apk-пакетов не пинним: слой deps одноразовый, build-tools нужны только
# для bcrypt и удаляются в том же RUN; пиннинг ломается при обновлении alpine-зеркала.
# hadolint ignore=DL3018
RUN npm install --global npm@12.2.3 \
 && apk add --no-cache python3 make g++ \
 && npm install --package-lock-only --ignore-scripts --no-audit --no-fund \
 && npm ci --omit=dev --no-audit --no-fund \
 && apk del python3 make g++ \
 && rm -rf /root/.npm

FROM node:26.14.0-alpine AS runtime
WORKDIR /app
ENV NODE_ENV=production

# libstdc++ нужен нативному bcrypt, собранному из исходников под musl в слое deps:
# g++ уносит его с собой при apk del, поэтому в runtime ставим отдельно.
# hadolint ignore=DL3018
RUN apk add --no-cache libstdc++

COPY --from=deps /app/node_modules ./node_modules
COPY . .

# Каталоги, в которые пишет API: логи (src/index.js), временные uploads
# (middleware/upload.js) и backups (services/backupService.js).
# uid/gid 1000 — пользователь node в образе node:alpine.
RUN mkdir -p logs uploads backups && chown -R 1000:1000 /app
USER 1000:1000

# Readiness: /ready checks PostgreSQL, Redis and MinIO; /health remains a separate liveness probe.
# hadolint ignore=DL3025
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD wget -qO- "http://127.0.0.1:${PORT:-3000}/ready" >/dev/null || exit 1

EXPOSE 3000
CMD ["node", "src/index.js"]
