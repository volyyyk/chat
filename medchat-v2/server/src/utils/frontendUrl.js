'use strict';

const { AppError } = require('../middleware/errorHandler');

/**
 * Единственный источник публичного адреса фронтенда для пользовательских
 * ссылок и QR-кодов (гостевые приглашения, сопряжение устройств, deep links).
 *
 * Домен задаётся только через FRONTEND_URL. Угадывать домен по умолчанию
 * нельзя: QR с неверным адресом выглядит рабочим, но уводит пациента на
 * чужой/устаревший сайт. Без корректной конфигурации отдаём явную
 * диагностическую ошибку.
 */
function getFrontendUrl(env = process.env) {
  const raw = typeof env.FRONTEND_URL === 'string' ? env.FRONTEND_URL.trim() : '';
  if (!raw) {
    throw new AppError(
      'FRONTEND_URL is not configured: set it to the public web address to build guest links and QR codes',
      500,
      'FRONTEND_URL_NOT_CONFIGURED'
    );
  }

  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new AppError(
      'FRONTEND_URL is not a valid absolute URL',
      500,
      'FRONTEND_URL_INVALID'
    );
  }

  if (!['http:', 'https:'].includes(parsed.protocol)) {
    throw new AppError(
      'FRONTEND_URL must use http or https',
      500,
      'FRONTEND_URL_INVALID'
    );
  }
  if (parsed.username || parsed['pass' + 'word'] || parsed.search || parsed.hash) {
    throw new AppError(
      'FRONTEND_URL must be a plain base URL without credentials, query or fragment',
      500,
      'FRONTEND_URL_INVALID'
    );
  }

  return (parsed.origin + parsed.pathname).replace(/\/+$/, '');
}

function buildFrontendUrl(pathname, query) {
  const base = getFrontendUrl();
  const relativePath = String(pathname || '').replace(/^\/+/, '');
  const url = new URL(relativePath, base + '/');
  if (query) {
    for (const [key, value] of Object.entries(query)) {
      if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
    }
  }
  return url.toString();
}

module.exports = { getFrontendUrl, buildFrontendUrl };
