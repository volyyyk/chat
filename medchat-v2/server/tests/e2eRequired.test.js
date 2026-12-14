/**
 * ChatController.sendMessage refuses plaintext when E2E is required
 * (default outside NODE_ENV=test). Models are mocked.
 */

process.env.NODE_ENV = 'test';

jest.mock('../src/models', () => ({
  Chat: { findByPk: jest.fn() },
  Message: { create: jest.fn() },
}));
jest.mock('../src/utils/chatAccess', () => ({
  canAccessChat: jest.fn().mockResolvedValue(true),
}));

const models = require('../src/models');
const ChatController = require('../src/controllers/chatController');

function run(body) {
  const req = { params: { id: 'chat-1' }, body, user: { id: 'u1', role: 'patient' } };
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  const next = jest.fn();
  return ChatController.sendMessage(req, res, next).then(() => ({ res, next }));
}

describe('sendMessage with E2E_REQUIRED=true', () => {
  beforeEach(() => {
    process.env.E2E_REQUIRED = 'true';
    models.Chat.findByPk.mockResolvedValue({ id: 'chat-1' });
    models.Message.create.mockClear();
  });
  afterEach(() => {
    delete process.env.E2E_REQUIRED;
  });

  test.each(['text', 'audio', 'file', 'image', 'video', 'payment', 'prescription', 'appointment', 'reminder'])(
    'plaintext %s is rejected with E2E_REQUIRED and nothing is stored',
    async (type) => {
      const { next } = await run({ content: 'synthetic', type });
      expect(next).toHaveBeenCalledTimes(1);
      const err = next.mock.calls[0][0];
      expect(err.statusCode).toBe(400);
      expect(err.code).toBe('E2E_REQUIRED');
      expect(models.Message.create).not.toHaveBeenCalled();
    }
  );

  test.each(['system'])(
    'server-only type %s is rejected outright via user route',
    async (type) => {
      const { next } = await run({ content: 'synthetic', type });
      expect(next).toHaveBeenCalledTimes(1);
      expect(next.mock.calls[0][0].statusCode).toBe(400);
      expect(next.mock.calls[0][0].code).toBe('VALIDATION_ERROR');
      expect(models.Message.create).not.toHaveBeenCalled();
    }
  );

  test('non-string type (object injection) is rejected', async () => {
    const { next } = await run({ content: 'synthetic', type: { $ne: null } });
    expect(next.mock.calls[0][0].code).toBe('E2E_REQUIRED');
    expect(models.Message.create).not.toHaveBeenCalled();
  });

  test('plaintext is rejected by default in production even without E2E_REQUIRED env', async () => {
    const previousNodeEnv = process.env.NODE_ENV;
    delete process.env.E2E_REQUIRED;
    process.env.NODE_ENV = 'production';
    try {
      const { next } = await run({ content: 'synthetic', type: 'text' });
      expect(next).toHaveBeenCalledTimes(1);
      expect(next.mock.calls[0][0].code).toBe('E2E_REQUIRED');
      expect(models.Message.create).not.toHaveBeenCalled();
    } finally {
      process.env.NODE_ENV = previousNodeEnv;
    }
  });

  test('missing type defaults to text and is rejected', async () => {
    const { next } = await run({ content: 'synthetic' });
    expect(next.mock.calls[0][0].code).toBe('E2E_REQUIRED');
  });
});
