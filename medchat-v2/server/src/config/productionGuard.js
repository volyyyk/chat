// Производственный guard: валидация секретов при старте в NODE_ENV=production.
// В test/development — no-op: поведение разработки и тестов не меняется.
// Подключается в src/index.js сразу после dotenv (до других конфигов).
//
// Проверки:
//   1. JWT_SECRET отсутствует или короче 32 символов — падение с инструкцией.
//      Секрет короче 32 символов перебираем на доверенном железе; 64 hex-
//      символа (openssl rand -hex 32) — норма.
//   2. PUBLIC_API_URL должен быть задан как канонический HTTPS origin:
//      он используется для абсолютных URL профилей за reverse proxy.
//   3. JWT_SECRET равен placeholder из .env.example/docker-compose.yml —
//      падение: это значение публично в репозитории, с ним любой может
//      подделывать токены.
'use strict';

const logger = require('../utils/logger');

// Значение из .env.example и docker-compose.yml (держать в синхроне с ними).
const PLACEHOLDER_JWT_SECRET = 'your-super-secret-jwt-key-change-in-production';

function validateProductionSecrets() {
  if (process.env.NODE_ENV !== 'production') return;

  const secret = process.env.JWT_SECRET;

  if (!secret || secret.length < 32) {
    logger.error(
      'FATAL (production): JWT_SECRET отсутствует или короче 32 символов. ' +
        'Сгенерируйте сильный секрет (openssl rand -hex 32 или ' +
        "node -e \"console.log(require('crypto').randomBytes(32).toString('hex'))\") " +
        'и задайте его в окружении сервера. Запуск прерван.'
    );
    process.exit(1);
  }

  const publicApiUrl = process.env.PUBLIC_API_URL;
  if (!publicApiUrl || !publicApiUrl.startsWith('https://')) {
    logger.error(
      'FATAL (production): PUBLIC_API_URL должен быть задан как канонический HTTPS origin ' +
        '(например, https://medchat.example.com). Это необходимо для корректных URL профилей. Запуск прерван.'
    );
    process.exit(1);
  }

  if (secret === PLACEHOLDER_JWT_SECRET) {
    logger.error(
      'FATAL (production): JWT_SECRET равен placeholder из .env.example. ' +
        'Это значение публично — под ним любой может подделать токены. ' +
        'Сгенерируйте свой секрет (openssl rand -hex 32). Запуск прерван.'
    );
    process.exit(1);
  }
}

validateProductionSecrets();

module.exports = { validateProductionSecrets, PLACEHOLDER_JWT_SECRET };
