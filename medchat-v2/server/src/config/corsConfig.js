// Конфигурация CORS для HTTP (cors) и Socket.IO — единая точка правды.
//
// Источник списка доменов — переменные окружения (по приоритету):
//   CORS_ORIGINS — каноническое имя, список через запятую;
//   CORS_ORIGIN  — старое имя, читается для совместимости.
//
// Поведение при отсутствии переменных:
//   production      — кросс-доменные запросы ЗАПРЕЩЕНЫ (origin: false):
//                     CORS-заголовки не выдаются, чужие сайты не могут
//                     обращаться к API из браузера; своё приложение с того
//                     же домена продолжает работать (same-origin запросам
//                     CORS не нужен).
//   development/test — разрешены только localhost-порты стека MedChat, чтобы
//                     разработка (веб :3002, RN-web :19006) работала «из
//                     коробки», как раньше работала с '*'.
//
// Wildcard '*' не используется нигде: вместе с credentials: true браузеры
// отвергают '*', а без credentials он открывал бы API любому сайту.
'use strict';

const { isProductionLike } = require('../utils/runtimeEnvironment');

// localhost-порты dev-стека: API :3000, WS :3001, веб :3002, RN-web :19006,
// Metro :8081 (Expo); 127.0.0.1 — вариант записи того же хоста.
// http(s)://tauri.localhost и tauri://localhost — origin десктопного клиента
// (Tauri 2 на Windows/Linux/macOS соответственно).
const DEV_LOCALHOST_ORIGINS = [
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://localhost:3001',
  'http://127.0.0.1:3001',
  'http://localhost:3002',
  'http://127.0.0.1:3002',
  'http://localhost:19006',
  'http://127.0.0.1:19006',
  'http://localhost:8081',
  'http://127.0.0.1:8081',
  'http://tauri.localhost',
  'https://tauri.localhost',
  'tauri://localhost',
];

function parseOriginList(raw) {
  if (!raw) return [];
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
}

// Список разрешённых origin из окружения или null, если переменные не заданы.
function configuredOrigins() {
  const fromNew = parseOriginList(process.env.CORS_ORIGINS);
  if (fromNew.length) return fromNew;
  const fromLegacy = parseOriginList(process.env.CORS_ORIGIN);
  if (fromLegacy.length) return fromLegacy;
  return null;
}

// Общая логика origin для HTTP и Socket.IO: явный список, false (запрет) в
// production без списка, localhost-дефолт в разработке.
function resolveCorsOrigin(logger) {
  const configured = configuredOrigins();
  if (configured) return configured;

  if (isProductionLike()) {
    logger.warn(
      'CORS_ORIGINS не задан при NODE_ENV=production: кросс-доменные запросы ' +
        'запрещены (CORS-заголовки не выдаются). Укажите домены через запятую, ' +
        'например CORS_ORIGINS=https://medchat.example.com'
    );
    return false;
  }

  return DEV_LOCALHOST_ORIGINS;
}

module.exports = {
  DEV_LOCALHOST_ORIGINS,
  configuredOrigins,
  resolveCorsOrigin,
  httpCorsOptions(logger) {
    return {
      origin: resolveCorsOrigin(logger),
      methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH'],
      allowedHeaders: ['Content-Type', 'Authorization', 'X-Requested-With', 'X-Request-Id'],
      credentials: true,
      maxAge: 86400, // 24 часа
    };
  },
  socketCorsOptions(logger) {
    return {
      origin: resolveCorsOrigin(logger),
      methods: ['GET', 'POST', 'PUT', 'DELETE'],
      credentials: true,
    };
  },
};
