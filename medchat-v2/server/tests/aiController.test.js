'use strict';

jest.mock('../src/models', () => ({
  Chat: { findByPk: jest.fn() },
  AiRun: { create: jest.fn() },
}));
jest.mock('../src/utils/chatAccess', () => ({ canAccessChat: jest.fn() }));
jest.mock('../src/services/localSummarizer', () => ({
  summarizeChat: jest.fn(),
  listTinyModels: jest.fn(() => [{ key: 'qwen2.5-0.5b', id: 'onnx-community/Qwen2.5-0.5B-Instruct', paramsM: 494 }]),
  modelStatus: jest.fn(() => ({ id: 'onnx-community/Qwen2.5-0.5B-Instruct' })),
}));
jest.mock('../src/services/llmClient', () => ({ providerSummary: jest.fn(() => []) }));
jest.mock('../src/services/transcriptionService', () => ({
  transcribeAudio: jest.fn(),
  isConfigured: jest.fn(() => false),
}));
jest.mock('../src/services/prescriptionDraftService', () => ({ generateDraft: jest.fn() }));
jest.mock('../src/services/aiTrace', () => ({ recordAiRun: jest.fn(async () => 'run-1') }));
jest.mock('../src/utils/logger', () => ({ info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn() }));

const models = require('../src/models');
const { canAccessChat } = require('../src/utils/chatAccess');
const localSummarizer = require('../src/services/localSummarizer');
const transcriptionService = require('../src/services/transcriptionService');
const prescriptionDraftService = require('../src/services/prescriptionDraftService');
const { recordAiRun } = require('../src/services/aiTrace');
const AiController = require('../src/controllers/aiController');

function mockRes() {
  return { json: jest.fn() };
}

describe('AiController', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    canAccessChat.mockResolvedValue(true);
  });

  test('summary requires explicit consent and does not call model without it', async () => {
    const req = {
      user: { id: 'u1' },
      body: { messages: [{ role: 'patient', text: 'кашель' }], consent: false },
    };
    const res = mockRes();
    const next = jest.fn();
    await AiController.summary(req, res, next);
    expect(localSummarizer.summarizeChat).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ status: 400, code: 'VALIDATION_ERROR' }));
    expect(recordAiRun).toHaveBeenCalledWith(expect.objectContaining({ kind: 'chat_summary', status: 'error' }));
  });

  test('summary returns local model result and writes trace', async () => {
    localSummarizer.summarizeChat.mockResolvedValue({
      summary: 'Жалобы: кашель.',
      model: 'onnx-community/Qwen2.5-0.5B-Instruct',
      modelKey: 'qwen2.5-0.5b',
      promptVersion: 'summary-v3',
      locale: 'ru',
      latencyMs: 1500,
      promptTokens: 120,
      completionTokens: 30,
      promptText: 'prompt',
    });
    const req = {
      user: { id: 'u1' },
      body: { messages: [{ role: 'patient', text: 'кашель' }], consent: true, locale: 'ru' },
    };
    const res = mockRes();
    const next = jest.fn();
    await AiController.summary(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      success: true,
      data: expect.objectContaining({
        summary: 'Жалобы: кашель.',
        provider: 'local',
        aiRunId: 'run-1',
        tokens: { prompt: 120, completion: 30 },
      }),
    }));
    expect(recordAiRun).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'u1',
      kind: 'chat_summary',
      status: 'success',
      provider: 'local',
    }));
  });

  test('summary denies chatId of a chat the user cannot access', async () => {
    canAccessChat.mockResolvedValue(false);
    models.Chat.findByPk.mockResolvedValue({ id: '22222222-2222-4222-8222-222222222222' });
    const req = {
      user: { id: 'u1' },
      body: {
        chatId: '22222222-2222-4222-8222-222222222222',
        messages: [{ role: 'patient', text: 'кашель' }],
        consent: true,
      },
    };
    const res = mockRes();
    const next = jest.fn();
    await AiController.summary(req, res, next);
    expect(localSummarizer.summarizeChat).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ status: 403, code: 'FORBIDDEN' }));
  });

  test('transcribe rejects missing audio', async () => {
    const req = { user: { id: 'u1' }, body: {}, files: {}, file: undefined };
    const res = mockRes();
    const next = jest.fn();
    await AiController.transcribe(req, res, next);
    expect(next).toHaveBeenCalledWith(expect.objectContaining({ status: 400, code: 'VALIDATION_ERROR' }));
  });

  test('transcribe returns transcript and trace', async () => {
    transcriptionService.transcribeAudio.mockResolvedValue({
      text: 'Здравствуйте',
      provider: 'whisper_api',
      model: 'whisper-1',
      language: 'ru',
      latencyMs: 800,
      attempts: [],
    });
    const req = {
      user: { id: 'u1' },
      body: { language: 'ru' },
      files: { audio: [{ buffer: Buffer.from('a'), mimetype: 'audio/mp4', originalname: 'v.m4a', size: 1 }] },
    };
    const res = mockRes();
    const next = jest.fn();
    await AiController.transcribe(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      success: true,
      data: expect.objectContaining({ text: 'Здравствуйте', provider: 'whisper_api' }),
    }));
    expect(recordAiRun).toHaveBeenCalledWith(expect.objectContaining({ kind: 'transcription', status: 'success' }));
  });

  test('prescriptionDraft returns draft and traces it', async () => {
    prescriptionDraftService.generateDraft.mockResolvedValue({
      draft: { requiresDoctorConfirmation: true, chiefComplaint: 'кашель' },
      provider: 'openai_compatible',
      model: 'gpt-test',
      latencyMs: 500,
      promptTokens: 50,
      completionTokens: 40,
      promptVersion: 'prescription-draft-v1',
      promptText: 'p',
      outputText: '{}',
      attempts: [],
    });
    const req = { user: { id: 'doc1' }, body: { messages: [{ role: 'patient', text: 'кашель' }] } };
    const res = mockRes();
    const next = jest.fn();
    await AiController.prescriptionDraft(req, res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({
      success: true,
      data: expect.objectContaining({
        draft: expect.objectContaining({ requiresDoctorConfirmation: true }),
        provider: 'openai_compatible',
      }),
    }));
    expect(recordAiRun).toHaveBeenCalledWith(expect.objectContaining({ kind: 'prescription_draft', status: 'success' }));
  });

  test('info reports local catalog and provider availability without secrets', async () => {
    const req = { user: { id: 'u1' } };
    const res = mockRes();
    const next = jest.fn();
    await AiController.info(req, res, next);
    expect(next).not.toHaveBeenCalled();
    const payload = res.json.mock.calls[0][0];
    expect(payload.data.summary.engine).toBe('local');
    expect(payload.data.summary.models[0].paramsM).toBe(494);
    expect(JSON.stringify(payload)).not.toMatch(/apiKey/i);
  });
});
