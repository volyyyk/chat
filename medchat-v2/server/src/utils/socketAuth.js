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

// Токен ищем в том же порядке, что и HTTP-слой: handshake.auth.token,
// Authorization: Bearer, затем HttpOnly-cookie (только с доверенного origin).
function extractToken(handshake = {}) {
  const headers = handshake.headers || {};
  const authToken = handshake.auth && handshake.auth.token;
  const bearer = headers.authorization ? String(headers.authorization).split(' ')[1] : null;
  const cookieToken = authCookie.isTrustedOrigin(headers.origin)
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
