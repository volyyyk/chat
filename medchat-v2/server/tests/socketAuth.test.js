'use strict';

process.env.JWT_SECRET = process.env.JWT_SECRET || 'test-secret-'.padEnd(48, 'x');
process.env.NODE_ENV = process.env.NODE_ENV || 'test';

const http = require('http');
const jwt = require('jsonwebtoken');
const { Server } = require('socket.io');
const { io: ioClient } = require('socket.io-client');

const { authenticateSocket, extractToken } = require('../src/utils/socketAuth');
const authService = require('../src/services/authService');

const SECRET = process.env.JWT_SECRET;

function startServer() {
  const httpServer = http.createServer();
  const io = new Server(httpServer);
  io.use(authenticateSocket);
  io.on('connection', (socket) => {
    socket.on('whoami', (reply) => {
      if (typeof reply === 'function') reply(socket.user && socket.user.id);
    });
  });

  return new Promise((resolve) => {
    httpServer.listen(0, '127.0.0.1', () => {
      const { port } = httpServer.address();
      resolve({ httpServer, io, url: `http://127.0.0.1:${port}` });
    });
  });
}

function connect(url, auth, extraHeaders = {}) {
  return new Promise((resolve) => {
    const socket = ioClient(url, {
      auth,
      transports: ['websocket'],
      reconnection: false,
      extraHeaders,
      timeout: 3000,
    });
    socket.on('connect', () => resolve({ socket, error: null }));
    socket.on('connect_error', (err) => {
      socket.close();
      resolve({ socket: null, error: err });
    });
  });
}

describe('Socket.IO authentication', () => {
  let server;
  let sessionSpy;
  let userSpy;

  beforeAll(async () => {
    sessionSpy = jest.spyOn(authService, 'isSessionActive').mockResolvedValue(true);
    userSpy = jest.spyOn(authService, 'isUserActive').mockResolvedValue(true);
    server = await startServer();
  });

  beforeEach(() => {
    sessionSpy.mockResolvedValue(true);
    userSpy.mockResolvedValue(true);
  });

  afterAll(async () => {
    server.io.close();
    await new Promise((resolve) => server.httpServer.close(resolve));
    jest.restoreAllMocks();
    // authService подтягивает models и открывает соединение с БД: закрываем,
    // иначе Jest не завершается.
    await require('../src/models').sequelize.close();
  });

  test('anonymous connection is rejected', async () => {
    const { socket, error } = await connect(server.url, {});
    expect(socket).toBeNull();
    expect(error).toBeTruthy();
    expect(error.message).toBe('Authentication required');
  });

  test('connection with a forged token is rejected', async () => {
    const { socket, error } = await connect(server.url, { token: 'not-a-jwt' });
    expect(socket).toBeNull();
    expect(error.message).toBe('Authentication error');
  });

  test('connection with a non-canonical HMAC algorithm is rejected', async () => {
    const token = jwt.sign({ id: 'attacker' }, SECRET, { algorithm: 'HS384', expiresIn: '5m' });
    const { socket, error } = await connect(server.url, { token });
    expect(socket).toBeNull();
    expect(error.message).toBe('Authentication error');
  });

  test('connection with a valid JWT but revoked session is rejected', async () => {
    sessionSpy.mockResolvedValue(false);
    const token = jwt.sign({ id: 'user-1', role: 'doctor' }, SECRET, { expiresIn: '5m' });
    const { socket, error } = await connect(server.url, { token });
    expect(socket).toBeNull();
    expect(error.message).toBe('Authentication error');
  });

  test('connection for an inactive account is rejected', async () => {
    userSpy.mockResolvedValue(false);
    const token = jwt.sign({ id: 'user-1', role: 'doctor' }, SECRET, { expiresIn: '5m' });
    const { socket, error } = await connect(server.url, { token });
    expect(socket).toBeNull();
    expect(error.message).toBe('Authentication error');
  });

  test('connection with a valid token is accepted and carries the user', async () => {
    const token = jwt.sign({ id: 'user-1', role: 'doctor' }, SECRET, { expiresIn: '5m' });
    const { socket } = await connect(server.url, { token });
    expect(socket).toBeTruthy();

    const userId = await new Promise((resolve) => socket.emit('whoami', resolve));
    expect(userId).toBe('user-1');
    socket.close();
  });

  test('a token in the Authorization header is accepted', async () => {
    const token = jwt.sign({ id: 'user-2' }, SECRET, { expiresIn: '5m' });
    const { socket } = await connect(server.url, {}, { Authorization: `Bearer ${token}` });
    expect(socket).toBeTruthy();
    socket.close();
  });

  test('a token under a non-Bearer scheme is not treated as a credential', async () => {
    const token = jwt.sign({ id: 'user-3' }, SECRET, { expiresIn: '5m' });
    const { socket, error } = await connect(server.url, {}, { Authorization: `Basic ${token}` });
    expect(socket).toBeNull();
    expect(error.message).toBe('Authentication required');
  });

  test('the access cookie is accepted from an allowed origin', async () => {
    const token = jwt.sign({ id: 'user-4' }, SECRET, { expiresIn: '5m' });
    const { socket, error } = await connect(
      server.url,
      {},
      {
        // Небраузерный клиент выставляет оба заголовка сам — так проверяется
        // решение сервера, а не поведение браузера.
        Origin: 'http://localhost:3002',
        Cookie: `medchat_access=${token}`,
      },
    );
    expect(error).toBeNull();
    expect(socket).toBeTruthy();
    const userId = await new Promise((resolve) => socket.emit('whoami', resolve));
    expect(userId).toBe('user-4');
    socket.close();
  });

  test('the access cookie from a foreign origin is ignored', async () => {
    const token = jwt.sign({ id: 'user-5' }, SECRET, { expiresIn: '5m' });
    const { socket, error } = await connect(
      server.url,
      {},
      { Origin: 'https://evil.example', Cookie: `medchat_access=${token}` },
    );
    expect(socket).toBeNull();
    expect(error.message).toBe('Authentication required');
  });

  test('an unrelated Origin still gets in with an explicit token', async () => {
    // handshake.auth.token задаёт сам клиент: чужой сайт такого токена не знает,
    // поэтому Origin здесь ничего не даёт атакующему, а валидному клиенту
    // (мобильное приложение, свой домен) не мешает.
    const token = jwt.sign({ id: 'user-6' }, SECRET, { expiresIn: '5m' });
    const { socket, error } = await connect(
      server.url,
      { token },
      { Origin: 'https://evil.example' },
    );
    expect(error).toBeNull();
    expect(socket).toBeTruthy();
    socket.close();
  });
});

describe('extractToken', () => {
  test('prefers handshake.auth over headers', () => {
    expect(
      extractToken({ auth: { token: 'a' }, headers: { authorization: 'Bearer b' } })
    ).toBe('a');
  });

  test('ignores the access cookie from an untrusted origin', () => {
    expect(
      extractToken({ headers: { origin: 'https://evil.example', cookie: 'medchat_access=abc' } })
    ).toBeNull();
  });

  test('accepts the access cookie from an allowlisted origin', () => {
    expect(
      extractToken({ headers: { origin: 'http://localhost:3002', cookie: 'medchat_access=abc' } })
    ).toBe('abc');
  });

  test('accepts the access cookie from a same-origin request without Origin', () => {
    // Браузерный GET-поллинг socket.io на свой же домен уходит без Origin,
    // но с Sec-Fetch-Site: same-origin — как в HTTP-слое.
    expect(
      extractToken({
        headers: {
          'sec-fetch-site': 'same-origin',
          host: 'medchat.example',
          cookie: 'medchat_access=abc',
        },
      })
    ).toBe('abc');
  });

  test('rejects the access cookie from a cross-site fetch metadata', () => {
    expect(
      extractToken({
        headers: {
          'sec-fetch-site': 'cross-site',
          host: 'medchat.example',
          cookie: 'medchat_access=abc',
        },
      })
    ).toBeNull();
  });

  test('treats a subprotocol header as no credential at all', () => {
    // Sec-WebSocket-Protocol — согласование протокола, а не аутентификация:
    // сам по себе он не должен давать доступ к сокету.
    expect(
      extractToken({
        headers: {
          origin: 'https://evil.example',
          'sec-websocket-protocol': 'chat, json',
          'sec-websocket-key': 'dGhlIHNhbXBsZSBub25jZQ==',
        },
      })
    ).toBeNull();
  });

  test('accepts only the Bearer scheme in the Authorization header', () => {
    expect(extractToken({ headers: { authorization: 'Bearer abc' } })).toBe('abc');
    expect(extractToken({ headers: { authorization: 'bearer abc' } })).toBe('abc');
    expect(extractToken({ headers: { authorization: 'Token abc' } })).toBeNull();
    expect(extractToken({ headers: { authorization: 'Bearer' } })).toBeNull();
    expect(extractToken({ headers: { authorization: 'Bearer ' } })).toBeNull();
  });

  test('returns null when nothing is supplied', () => {
    expect(extractToken({ headers: {} })).toBeNull();
  });
});
