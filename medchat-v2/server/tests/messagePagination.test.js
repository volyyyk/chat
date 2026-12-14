process.env.NODE_ENV = 'test';

jest.mock('../src/models', () => ({
  Chat: { findByPk: jest.fn() },
  ChatParticipant: { findAll: jest.fn() },
  Doctor: { findByPk: jest.fn() },
  Patient: { findByPk: jest.fn() },
  User: { findAll: jest.fn() },
  File: {},
  UserKey: { findAll: jest.fn() },
  Message: {
    findAll: jest.fn(),
    findAndCountAll: jest.fn(),
    update: jest.fn(),
  },
  Sequelize: {
    Op: { lt: 'lt', gt: 'gt', ne: 'ne', notContains: 'notContains', or: 'or', and: 'and' },
    fn: jest.fn(),
    col: jest.fn(),
  },
}));

jest.mock('../src/utils/chatAccess', () => ({
  canAccessChat: jest.fn(),
}));

jest.mock('../src/middleware/errorHandler', () => ({
  AppError: class AppError extends Error {
    constructor(message, status, code) {
      super(message);
      this.status = status;
      this.code = code;
    }
  },
}));

jest.mock('../src/services/cryptoService', () => ({}));
jest.mock('../src/services/paymentService', () => ({}));
jest.mock('../src/utils/e2eEnvelope', () => ({
  validateE2EEnvelope: jest.fn(),
  isE2ERequired: jest.fn(),
}));

const express = require('express');
const request = require('supertest');
const models = require('../src/models');
const { canAccessChat } = require('../src/utils/chatAccess');
const ChatController = require('../src/controllers/chatController');
const {
  encodeCursor,
  decodeCursor,
  clampLimit,
  parseMessageWindow,
  applyMessageWindow,
} = require('../src/utils/messageCursor');

const message = (id, createdAt) => ({
  id,
  createdAt: new Date(createdAt),
  toJSON() { return { id: this.id, createdAt: this.createdAt }; },
});

let currentUser;
const app = express();
app.use((req, res, next) => {
  req.user = currentUser;
  next();
});
app.get('/api/chats/:id/messages', (req, res, next) =>
  ChatController.getMessages(req, res, next));
app.use((error, req, res, next) => {
  res.status(error.status || 500).json({ message: error.message });
});

beforeEach(() => {
  jest.clearAllMocks();
  currentUser = { id: 'doctor-user', role: 'doctor' };
  models.Chat.findByPk.mockResolvedValue({ id: 'chat-1' });
  canAccessChat.mockResolvedValue(true);
  models.Message.findAll.mockResolvedValue([]);
  models.Message.findAndCountAll.mockResolvedValue({ rows: [], count: 0 });
  models.Message.update.mockResolvedValue([0]);
});

describe('message cursor', () => {
  test('round-trips timestamp and id without losing ordering data', () => {
    const value = { id: 'b3d1c0de-0000-4000-8000-000000000001', createdAt: '2026-12-01T10:00:00.123Z' };
    const decoded = decodeCursor(encodeCursor(value));

    expect(decoded.id).toBe(value.id);
    expect(decoded.createdAt.toISOString()).toBe(value.createdAt);
  });

  test('rejects a corrupted cursor instead of failing the request', () => {
    expect(decodeCursor('not-a-cursor')).toBeNull();
    expect(decodeCursor('')).toBeNull();
    expect(decodeCursor(undefined)).toBeNull();
    expect(encodeCursor({})).toBeNull();
  });

  test('caps limit at 100 and keeps page from 1', () => {
    expect(clampLimit('100000')).toBe(100);
    expect(clampLimit('0')).toBe(1);
    expect(clampLimit('abc')).toBe(50);

    const window = parseMessageWindow({ limit: '100000', page: '-3' });
    expect(window.limit).toBe(100);
    expect(window.page).toBe(1);
  });

  test('keyset condition compares (createdAt, id) with the same tie-break as the order', () => {
    const where = {};
    applyMessageWindow(
      where,
      { cursor: { createdAt: '2026-12-01T10:00:00.000Z', id: 'msg-9' }, before: null, after: null },
      models.Sequelize.Op
    );

    expect(where).toEqual({
      or: [
        { createdAt: { lt: '2026-12-01T10:00:00.000Z' } },
        { createdAt: '2026-12-01T10:00:00.000Z', id: { lt: 'msg-9' } },
      ],
    });
  });
});

describe('GET /api/chats/:id/messages with cursor', () => {
  test('reads one extra row, skips COUNT and returns the next cursor', async () => {
    const rows = [
      message('m3', '2026-12-01T10:02:00.000Z'),
      message('m2', '2026-12-01T10:01:00.000Z'),
      message('m1', '2026-12-01T10:00:00.000Z'),
    ];
    models.Message.findAll.mockResolvedValue(rows);
    const cursor = encodeCursor({ id: 'm4', createdAt: '2026-12-01T10:03:00.000Z' });

    const response = await request(app)
      .get(`/api/chats/chat-1/messages?limit=2&cursor=${encodeURIComponent(cursor)}`);

    expect(response.status).toBe(200);
    expect(models.Message.findAndCountAll).not.toHaveBeenCalled();
    expect(models.Message.findAll).toHaveBeenCalledWith(expect.objectContaining({
      order: [['createdAt', 'DESC'], ['id', 'DESC']],
      limit: 3,
    }));
    expect(response.body.data.map((row) => row.id)).toEqual(['m2', 'm3']);
    expect(response.body.pagination.hasMore).toBe(true);
    expect(decodeCursor(response.body.pagination.nextCursor).id).toBe('m2');
    expect(response.body.pagination.total).toBeUndefined();
  });

  test('passes the cursor predicate to the query and keeps the chat scope', async () => {
    models.Message.findAll.mockResolvedValue([]);
    const cursor = encodeCursor({ id: 'm10', createdAt: '2026-12-01T10:00:00.000Z' });

    const response = await request(app)
      .get(`/api/chats/chat-1/messages?limit=50&cursor=${encodeURIComponent(cursor)}`);

    expect(response.status).toBe(200);
    const query = models.Message.findAll.mock.calls[0][0];
    expect(query.offset).toBeUndefined();
    expect(query.where.chatId).toBe('chat-1');
    expect(query.where.or[1].id).toEqual({ lt: 'm10' });
    expect(response.body.pagination.hasMore).toBe(false);
  });

  test('keeps page/limit with total for clients that do not use cursors', async () => {
    models.Message.findAndCountAll.mockResolvedValue({
      rows: [message('m1', '2026-12-01T10:00:00.000Z')],
      count: 7,
    });

    const response = await request(app).get('/api/chats/chat-1/messages?page=2&limit=3');

    expect(response.status).toBe(200);
    expect(models.Message.findAll).not.toHaveBeenCalled();
    const [query] = models.Message.findAndCountAll.mock.calls[0];
    expect(query.offset).toBe(3);
    expect(query.limit).toBe(3);
    expect(response.body.pagination).toEqual(expect.objectContaining({
      page: 2,
      limit: 3,
      total: 7,
      totalPages: 3,
      hasMore: true,
    }));
  });

  test('a corrupted cursor falls back to the first page instead of 500', async () => {
    const response = await request(app).get('/api/chats/chat-1/messages?cursor=broken');

    expect(response.status).toBe(200);
    expect(models.Message.findAndCountAll).toHaveBeenCalled();
  });
});

describe('GET /api/chats/:id/messages with a v3 device bundle', () => {
  test('returns only the envelopes addressed to the reader\'s own devices', async () => {
    const row = message('m1', '2026-12-01T10:00:00.000Z');
    row.metadata = {
      e2e: {
        v: 3,
        envelopes: [
          { to: 'doctor-device', ct: 'QUJD' },
          { to: 'patient-device', ct: 'REVG' },
        ],
      },
    };
    models.Message.findAndCountAll.mockResolvedValue({ rows: [row], count: 1 });
    models.UserKey.findAll.mockResolvedValue([{ keyId: 'doctor-device' }]);

    const response = await request(app).get('/api/chats/chat-1/messages');

    expect(response.status).toBe(200);
    expect(row.metadata.e2e.envelopes).toEqual([{ to: 'doctor-device', ct: 'QUJD' }]);
    expect(models.UserKey.findAll).toHaveBeenCalledTimes(1);
  });

  test('leaves v1 and v2 metadata untouched and skips the key lookup', async () => {
    const row = message('m1', '2026-12-01T10:00:00.000Z');
    row.metadata = { e2e: { v: 2, alg: 'x25519-box', boxes: { 'doctor-user': 'QUJD' } } };
    models.Message.findAndCountAll.mockResolvedValue({ rows: [row], count: 1 });

    const response = await request(app).get('/api/chats/chat-1/messages');

    expect(response.status).toBe(200);
    expect(row.metadata.e2e.boxes).toEqual({ 'doctor-user': 'QUJD' });
    expect(models.UserKey.findAll).not.toHaveBeenCalled();
  });
});
