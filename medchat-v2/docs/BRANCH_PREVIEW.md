# Витрина сборки Loomed

Порт 3000 отдаёт пользовательский checkout и **не** является витриной этой
сборки. Витрина основной ветки `main` (ранее `feat/closed-beta-2026-12`, влита
через PR #111) поднимается отдельно.

## Что запускается

| Что | Порт | Откуда |
|---|---|---|
| Собранный web-клиент | 4190 | `medchat-v2/web/build` |
| API | 5252 | `medchat-v2/server`, база `medchat_it_test` |

Статический сервер раздаёт `build` и проксирует `/api` в API, поэтому клиент и
сервер живут на одном источнике и cookie работают.

## Подготовка базы

```bash
cd medchat-v2/server
DB_NAME=medchat_it_test npx sequelize-cli db:migrate
DB_NAME=medchat_it_test JWT_SECRET=ci-test-secret-1234 node src/seeds/testData.js
```

Демо-аккаунты после сида: `doctor@medchat.test` (клиника `TESTCLINIC`),
`patient1@medchat.test`, `patient2@medchat.test`, пароль `Test1234!`.

## Запуск

```bash
# 1. API
cd medchat-v2/server
DB_NAME=medchat_it_test JWT_SECRET=ci-test-secret-1234 PORT=5252 \
  NODE_ENV=development RATE_LIMIT_STORE=memory node src/index.js

# 2. Сборка и витрина
cd medchat-v2/web
npm run build
API_PORT=5252 PORT=4190 node scripts/serve-build.mjs
```

`RATE_LIMIT_STORE=memory` нужен локально: Redis-хранилище в этом окружении
отвечает fail-closed и превращает вход в 429.

## Как убедиться, что витрина — это ветка

```bash
git -C /tmp/beta rev-parse HEAD
curl -s http://127.0.0.1:4190/ | grep -o '<title>[^<]*</title>'
curl -s http://127.0.0.1:4190/ | grep -o 'assets/index-[^"]*\.js'
```

Заголовок должен быть `Loomed — переписка о здоровье`, а имя бандла совпадать
с последней сборкой `medchat-v2/web/build/assets/`.
