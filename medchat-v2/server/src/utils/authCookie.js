'use strict';

const corsConfig = require('../config/corsConfig');
const { isProductionLike } = require('./runtimeEnvironment');

const ACCESS_COOKIE = 'medchat_access';
const REFRESH_COOKIE = 'medchat_refresh';
const WEB_TRANSPORT_HEADER = 'X-Requested-With';
const WEB_TRANSPORT_VALUE = 'MedChat-Web';
const AUTH_COOKIE_PATHS = ['/api', '/socket.io'];
const REFRESH_COOKIE_PATH = '/api/auth';

function parseCookieHeader(header = '') {
  const cookies = {};
  for (const part of header.split(';')) {
    const separator = part.indexOf('=');
    if (separator <= 0) continue;
    const name = part.slice(0, separator).trim();
    const rawValue = part.slice(separator + 1).trim();
    try {
      cookies[name] = decodeURIComponent(rawValue);
    } catch (error) {
      // Ignore malformed cookie values; JWT verification will fail closed.
    }
  }
  return cookies;
}

function isWebCookieTransport(req) {
  const value = typeof req.get === 'function'
    ? req.get(WEB_TRANSPORT_HEADER)
    : req.headers?.['x-requested-with'];
  return value === WEB_TRANSPORT_VALUE;
}

function isTrustedOrigin(origin) {
  if (!origin || origin === 'null') return false;
  const configured = corsConfig.configuredOrigins() || [];
  // Вне production локальные адреса разработки доверены всегда, даже если
  // CORS_ORIGINS задан боевым доменом: иначе превью на localhost не может
  // сохранить cookie-сессию и молча падает обратно на экран входа.
  const allowed = isProductionLike()
    ? configured
    : [...corsConfig.DEV_LOCALHOST_ORIGINS, ...configured];
  return allowed.includes(origin);
}

// Запрос пришёл по HTTPS? req.secure учитывает trust proxy; X-Forwarded-Proto
// читаем и без него: подделка этого заголовка может только ужесточить проверку.
function isSecureRequest(req) {
  if (req.secure === true) return true;
  const forwarded = typeof req.get === 'function' ? req.get('x-forwarded-proto') : undefined;
  if (typeof forwarded !== 'string') return false;
  return forwarded.split(',')[0].trim().toLowerCase() === 'https';
}

// Origin — это origin страницы, с которой ушёл запрос. Если он совпадает с
// Host, на который запрос пришёл, браузер отправил его со своего же origin:
// превью и стенды живут на произвольных доменах и в CORS_ORIGINS не попадают,
// а кросс-сайтовая страница пришлёт здесь свой origin и будет отвергнута.
// Опираться на Host можно потому, что прокси его сохраняет (nginx: Host $host).
function isSameOriginRequest(req, origin) {
  if (!origin || origin === 'null') return false;
  let parsed;
  try {
    parsed = new URL(origin);
  } catch {
    return false;
  }
  const host = typeof req.get === 'function' ? req.get('host') : undefined;
  if (!host) return false;
  // Схема тоже часть origin. HTTP-страница на том же домене не должна
  // распоряжаться HTTPS-cookie: иначе сравнение только по Host пропускало бы
  // кросс-схемный запрос, пришедший со страницы по http (даунгрейд/перехват).
  if (parsed.protocol !== 'https:' && isSecureRequest(req)) return false;
  const withPort = (value) => {
    const lower = String(value).toLowerCase();
    const separator = lower.lastIndexOf(':');
    const hasPort = separator > lower.lastIndexOf(']');
    const name = hasPort ? lower.slice(0, separator) : lower;
    const port = hasPort ? lower.slice(separator + 1) : (parsed.protocol === 'https:' ? '443' : '80');
    return `${name}:${port}`;
  };
  return withPort(host) === withPort(parsed.host);
}

function isTrustedWebRequest(req) {
  const header = (name) => (typeof req.get === 'function' ? req.get(name) : req.headers?.[name.toLowerCase()]);
  // Присланный Origin проверяем первым: если он чужой, заголовку Sec-Fetch-Site
  // верить нельзя. Sec-Fetch-Site выставляет сам браузер, поэтому same-origin
  // без Origin доверяем и без CORS_ORIGINS: иначе развёртывание web+API на одном
  // домене отбивает собственный вход 403.
  const origin = header('Origin');
  if (origin) return isSameOriginRequest(req, origin) || isTrustedOrigin(origin);
  if (header('Sec-Fetch-Site') === 'same-origin') return true;
  return header('Sec-Fetch-Site') === 'same-site';
}

function cookieBaseOptions(path) {
  if (isProductionLike() && process.env.AUTH_COOKIE_SECURE === 'false') {
    throw new Error('AUTH_COOKIE_SECURE cannot be disabled in production');
  }
  const secure = isProductionLike() || process.env.AUTH_COOKIE_SECURE === 'true';
  const sameSite = String(process.env.AUTH_COOKIE_SAME_SITE || 'lax').toLowerCase();
  if (!['strict', 'lax', 'none'].includes(sameSite)) {
    throw new Error('AUTH_COOKIE_SAME_SITE must be strict, lax, or none');
  }
  if (sameSite === 'none' && !secure) {
    throw new Error('AUTH_COOKIE_SAME_SITE=none requires AUTH_COOKIE_SECURE=true');
  }
  const options = {
    httpOnly: true,
    secure,
    sameSite,
    path,
  };
  if (process.env.AUTH_COOKIE_DOMAIN) options.domain = process.env.AUTH_COOKIE_DOMAIN;
  return options;
}

function refreshCookieOptions() {
  const options = cookieBaseOptions(REFRESH_COOKIE_PATH);
  const configuredMaxAge = Number(process.env.AUTH_REFRESH_COOKIE_MAX_AGE_MS);
  options.maxAge = Number.isFinite(configuredMaxAge) && configuredMaxAge > 0
    ? configuredMaxAge
    : 30 * 24 * 60 * 60 * 1000;
  return options;
}

function setAuthCookies(res, { accessToken, refreshToken }) {
  const refreshOptions = refreshCookieOptions();
  if (accessToken) {
    // API requests and Socket.IO use different URL paths; both need the
    // same HttpOnly access cookie without broadening it to every asset path.
    for (const path of AUTH_COOKIE_PATHS) {
      res.cookie(ACCESS_COOKIE, accessToken, cookieBaseOptions(path));
    }
  }
  if (refreshToken) res.cookie(REFRESH_COOKIE, refreshToken, refreshOptions);
}

function clearAuthCookies(res) {
  for (const path of AUTH_COOKIE_PATHS) {
    res.clearCookie(ACCESS_COOKIE, cookieBaseOptions(path));
  }
  res.clearCookie(REFRESH_COOKIE, cookieBaseOptions(REFRESH_COOKIE_PATH));
}

function getAccessToken(req) {
  return parseCookieHeader(req.headers?.cookie)[ACCESS_COOKIE] || null;
}

function getRefreshToken(req) {
  return parseCookieHeader(req.headers?.cookie)[REFRESH_COOKIE] || null;
}

function sendAuthResult(req, res, result, status = 200) {
  if (!isWebCookieTransport(req)) return res.status(status).json(result);
  setAuthCookies(res, {
    accessToken: result.accessToken || result.token,
    refreshToken: result.refreshToken,
  });
  const {
    accessToken: _accessToken,
    refreshToken: _refreshToken,
    token: _token,
    ...safeBody
  } = result;
  return res.status(status).json(safeBody);
}

function csrfGuard(req, res, next) {
  if (!isWebCookieTransport(req)) return next();
  if (['GET', 'HEAD', 'OPTIONS'].includes(req.method)) return next();
  if (!isTrustedWebRequest(req)) {
    return res.status(403).json({
      error: 'Forbidden',
      message: 'Untrusted origin for cookie-authenticated request',
    });
  }
  return next();
}

module.exports = {
  ACCESS_COOKIE,
  REFRESH_COOKIE,
  WEB_TRANSPORT_HEADER,
  WEB_TRANSPORT_VALUE,
  isWebCookieTransport,
  isTrustedOrigin,
  isTrustedWebRequest,
  getAccessToken,
  getRefreshToken,
  setAuthCookies,
  clearAuthCookies,
  sendAuthResult,
  csrfGuard,
};
