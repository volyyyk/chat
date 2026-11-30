/**
 * Regression tests for E2E participant discovery.
 * Legacy/demo chats may not have ChatParticipant rows, but their doctor/patient
 * profiles still identify the actual users who must have encryption keys.
 */
process.env.NODE_ENV = 'test';

jest.mock('../../src/models', () => ({
  Chat: { findByPk: jest.fn() },
  ChatParticipant: { findAll: jest.fn() },
  Doctor: { findByPk: jest.fn() },
  Patient: { findByPk: jest.fn() },
  User: { findAll: jest.fn() },
  Message: { findAndCountAll: jest.fn(), update: jest.fn() },
  Sequelize: {
    Op: { lt: 'lt', gt: 'gt', ne: 'ne', notContains: 'notContains' },
    fn: jest.fn(),
    col: jest.fn(),
  },
}));

jest.mock('../../src/utils/chatAccess', () => ({
  canAccessChat: jest.fn(),
}));

jest.mock('../../src/middleware/errorHandler', () => ({
  AppError: class AppError extends Error {
    constructor(message, status, code) {
      super(message);
      this.status = status;
      this.code = code;
    }
  },
}));

jest.mock('../../src/services/cryptoService', () => ({}));
jest.mock('../../src/services/paymentService', () => ({}));
jest.mock('../../src/utils/e2eEnvelope', () => ({
  validateE2EEnvelope: jest.fn(),
  isE2ERequired: jest.fn(),
}));

const express = require('express');
const request = require('supertest');
const models = require('../../src/models');
const { canAccessChat } = require('../../src/utils/chatAccess');
const ChatController = require('../../src/controllers/chatController');

let currentUser;
const app = express();
app.use((req, res, next) => {
  req.user = currentUser;
  next();
});
app.get('/api/chats/:id/participants', (req, res, next) =>
  ChatController.getParticipants(req, res, next));
app.get('/api/chats/:id/messages', (req, res, next) =>
  ChatController.getMessages(req, res, next));
app.use((error, req, res, next) => {
  res.status(error.status || 500).json({ message: error.message });
});

const user = (id, role) => ({
  id,
  firstName: role,
  lastName: 'Test',
  role,
  toJSON() {
    return { id: this.id, firstName: this.firstName, lastName: this.lastName, role: this.role };
  },
});

beforeEach(() => {
  jest.clearAllMocks();
  currentUser = { id: 'doctor-user', role: 'doctor' };
  models.Chat.findByPk.mockResolvedValue({
    id: 'chat-legacy',
    doctorId: 'doctor-profile',
    patientId: 'patient-profile',
  });
  models.ChatParticipant.findAll.mockResolvedValue([]);
  models.Doctor.findByPk.mockResolvedValue({ userId: 'doctor-user' });
  models.Patient.findByPk.mockResolvedValue({ userId: 'guest-patient-user' });
  models.User.findAll.mockImplementation(async ({ where }) =>
    where.id.map((id) => id === 'doctor-user' ? user(id, 'doctor') : user(id, 'patient')));
  canAccessChat.mockResolvedValue(true);
});

describe('GET /api/chats/:id/participants', () => {
  test('returns profile owners for legacy chats without ChatParticipant rows', async () => {
    const response = await request(app).get('/api/chats/chat-legacy/participants');

    expect(response.status).toBe(200);
    expect(response.body.map((row) => row.userId)).toEqual([
      'doctor-user',
      'guest-patient-user',
    ]);
  });

  test('does not duplicate a profile owner already in ChatParticipant', async () => {
    models.ChatParticipant.findAll.mockResolvedValue([{
      userId: 'doctor-user',
      toJSON: () => ({ userId: 'doctor-user', user: { id: 'doctor-user' } }),
    }]);

    const response = await request(app).get('/api/chats/chat-legacy/participants');

    expect(response.status).toBe(200);
    expect(response.body.map((row) => row.userId)).toEqual([
      'doctor-user',
      'guest-patient-user',
    ]);
    expect(models.User.findAll).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: ['guest-patient-user'] },
    }));
  });

  test('does not disclose participants when the caller cannot access the chat', async () => {
    canAccessChat.mockResolvedValue(false);

    const response = await request(app).get('/api/chats/chat-legacy/participants');

    expect(response.status).toBe(403);
    expect(models.ChatParticipant.findAll).not.toHaveBeenCalled();
    expect(models.User.findAll).not.toHaveBeenCalled();
  });

  test('does not read messages from another user chat (cross-chat isolation)', async () => {
    currentUser = { id: 'guest-B', role: 'patient' };
    canAccessChat.mockResolvedValue(false);

    const response = await request(app).get('/api/chats/chat-owned-by-A/messages');

    expect(response.status).toBe(403);
    expect(models.Message.findAndCountAll).not.toHaveBeenCalled();
    expect(models.Message.update).not.toHaveBeenCalled();
  });

  test('message query is scoped to the requested chat ID', async () => {
    models.Message.findAndCountAll.mockResolvedValue({ rows: [], count: 0 });
    models.Message.update.mockResolvedValue([0]);

    const response = await request(app).get('/api/chats/chat-legacy/messages');

    expect(response.status).toBe(200);
    expect(models.Message.findAndCountAll).toHaveBeenCalledWith(expect.objectContaining({
      where: { chatId: 'chat-legacy' },
    }));
  });
});
