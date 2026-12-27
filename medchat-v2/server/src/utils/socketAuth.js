'use strict';

// Аутентификация Socket.IO. Отдельный модуль, а не inline-middleware в
// src/index.js: так проверку можно протестировать без подъёма всего сервера.
//
// Правило: анонимных соединений нет. Публичных комнат, куда бы сервер
// отправлял события без пользователя, не существует, поэтому неподписанное
// соединение только расходует ресурсы. Все клиенты (web, mobile) всегда
// передают токен в handshake.

const authCookie = require('./authCookie');
const authService = require('../services/authService');

function unauthorized(message) {
  const error = new Error(message);
  error.data = { code: 'unauthorized' };
  return error;
}

// Только схема Bearer: любой другой scheme (Basic, Token, ...) токеном не
// считается, иначе заголовок с чужим токеном проходил бы в verifyToken.
function bearerToken(headerValue) {
  const match = /^Bearer\s+(\S+)$/i.exec(String(headerValue || '').trim());
  return match ? match[1] : null;
}

// Токен ищем в том же порядке, что и HTTP-слой: handshake.auth.token,
// Authorization: Bearer, затем HttpOnly-cookie (только с доверенного origin).
// Доверие origin проверяем той же логикой, что и HTTP-слой: браузерный
// same-origin handshake часто уходит вообще без Origin (GET-поллинг socket.io),
// поэтому одного isTrustedOrigin недостаточно — иначе живые обновления веб-чата
// отваливались по 401 при рабочей cookie-сессии.
function trustChecker(headers = {}) {
  return {
    headers,
    get(name) {
      const value = headers[String(name).toLowerCase()];
      return Array.isArray(value) ? value[0] : value;
    },
  };
}

function extractToken(handshake = {}) {
  const headers = handshake.headers || {};
  const authToken = handshake.auth && handshake.auth.token;
  const bearer = bearerToken(headers.authorization);
  const req = trustChecker(headers);
  const cookieToken = authCookie.isTrustedWebRequest(req)
    ? authCookie.getAccessToken({ headers })
    : null;

  return authToken || bearer || cookieToken || null;
}

async function authenticateSocket(socket, next) {
  const token = extractToken(socket.handshake);

  if (!token) {
    return next(unauthorized('Authentication required'));
  }

  try {
    const user = authService.verifyToken(token);

    // Keep WebSocket authorization at least as strict as HTTP authorization:
    // revoked/expired sessions and disabled or role-changed accounts must not
    // retain realtime access after their bearer token has been issued.
    if (!(await authService.isSessionActive(user.id, token))) {
      return next(unauthorized('Authentication error'));
    }
    if (!(await authService.isUserActive(user.id, user))) {
      return next(unauthorized('Authentication error'));
    }

    socket.user = user;
    return next();
  } catch {
    return next(unauthorized('Authentication error'));
  }
}

module.exports = { authenticateSocket, extractToken };
