'use strict';

/**
 * Unit tests for AI services: local summarizer prompt/cleaning, LLM provider
 * chain against real local HTTP mock servers, transcription and prescription
 * draft validation. No external network and no real model run here — the
 * model pipeline is injected; the golden eval runs the real ONNX model.
 */

const http = require('http');
const express = require('express');

jest.mock('../src/models', () => ({
  AiRun: { create: jest.fn(async (row) => ({ id: '11111111-1111-4111-8111-111111111111', ...row })) },
}));
jest.mock('../src/utils/logger', () => ({
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
  debug: jest.fn(),
}));

const models = require('../src/models');
const localSummarizer = require('../src/services/localSummarizer');
const llmClient = require('../src/services/llmClient');
const transcriptionService = require('../src/services/transcriptionService');
const prescriptionDraftService = require('../src/services/prescriptionDraftService');
const { recordAiRun, sha256 } = require('../src/services/aiTrace');

function startServer(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        url: `http://127.0.0.1:${port}`,
        close: () => new Promise((res) => server.close(res)),
      });
    });
  });
}

function baseCfg(overrides = {}) {
  return {
    timeoutMs: 3000,
    maxRetries: 0,
    retryDelayMs: 0,
    openai: { apiKey: '', baseUrl: 'http://127.0.0.1:1/v1', model: 'gpt-test' },
    anthropic: { apiKey: '', baseUrl: 'http://127.0.0.1:1/v1', model: 'claude-test' },
    ollama: { baseUrl: '', model: 'qwen2.5:0.5b' },
    ...overrides,
  };
}

function jsonReply(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
}

describe('localSummarizer prompt and output handling', () => {
  const messages = [
    { role: 'doctor', text: 'На что жалуетесь?' },
    { role: 'patient', text: 'Кашель и температура 38.' },
    { role: 'patient', text: 'Аллергия на пенициллин.' },
  ];

  test('builds Russian structured prompt and transcript', () => {
    const prompt = localSummarizer.buildPrompt(messages, { locale: 'ru' });
    expect(prompt.version).toBe(localSummarizer.PROMPT_VERSION);
    expect(prompt.messages[0].content).toContain('Жалобы');
    expect(prompt.messages[1].content).toContain('Врач: На что жалуетесь?');
    expect(prompt.messages[1].content).toContain('Пациент: Кашель и температура 38.');
    expect(prompt.transcriptChars).toBeGreaterThan(20);
  });

  test('drops oldest messages when transcript exceeds max chars', () => {
    const long = Array.from({ length: 30 }, (_, i) => ({
      role: i % 2 === 0 ? 'doctor' : 'patient',
      text: `сообщение номер ${i} ${'x'.repeat(40)}`,
    }));
    const prompt = localSummarizer.buildPrompt(long, {
      locale: 'ru',
      config: { ...require('../src/config/ai').summaryConfig(), maxInputChars: 300 },
    });
    const userText = prompt.messages[1].content;
    expect(userText).toContain('ранние сообщения опущены');
    expect(userText).toContain('сообщение номер 29');
    expect(userText).not.toContain('сообщение номер 0 ');
  });

  test('rejects empty message list', () => {
    expect(() => localSummarizer.buildPrompt([])).toThrow(/Нет сообщений/);
    expect(() => localSummarizer.normalizeMessages('nope')).toThrow(/массивом/);
  });

  test('cleans think tags and role prefix from model output', () => {
    expect(localSummarizer.cleanGeneratedText('<think>plan</think> Ассистент: Жалобы: кашель'))
      .toBe('Жалобы: кашель');
    expect(localSummarizer.cleanGeneratedText('  ')).toBe('');
  });

  test('summarizeChat uses injected pipeline and reports tokens', async () => {
    const pipeline = Object.assign(
      jest.fn(async () => ([{ generated_text: [{ role: 'assistant', content: 'Жалобы: кашель.\nХронология: 3 дня.' }] }])),
      { tokenizer: { encode: (text) => text.trim().split(/\s+/).filter(Boolean) } }
    );
    const result = await localSummarizer.summarizeChat(messages, { pipeline, locale: 'ru' });
    expect(result.summary).toContain('Жалобы: кашель');
    expect(result.provider).toBe('local');
    expect(result.completionTokens).toBeGreaterThan(0);
    expect(pipeline).toHaveBeenCalledWith(
      expect.any(Array),
      expect.objectContaining({ do_sample: false, max_new_tokens: expect.any(Number) })
    );
  });

  test('summarizeChat fails with AI_EMPTY_SUMMARY on blank output', async () => {
    const pipeline = jest.fn(async () => ([{ generated_text: [{ content: '   ' }] }]));
    await expect(localSummarizer.summarizeChat(messages, { pipeline }))
      .rejects.toMatchObject({ code: 'AI_EMPTY_SUMMARY' });
  });

  test('tiny model catalog lists local ONNX models', () => {
    const catalog = localSummarizer.listTinyModels();
    const qwen = catalog.find((m) => m.key === 'qwen2.5-0.5b');
    expect(qwen).toBeDefined();
    expect(qwen.paramsM).toBeLessThanOrEqual(500);
    expect(qwen.languages).toEqual(expect.arrayContaining(['ru']));
    expect(qwen.id).toContain('Qwen2.5-0.5B-Instruct');
  });
});

describe('llmClient provider chain', () => {
  let servers = [];
  afterEach(async () => {
    await Promise.all(servers.map((s) => s.close()));
    servers = [];
  });

  test('no configured provider returns AI_NOT_CONFIGURED', async () => {
    await expect(llmClient.chatCompletion({
      messages: [{ role: 'user', content: 'hi' }],
      config: baseCfg(),
    })).rejects.toMatchObject({ status: 503, code: 'AI_NOT_CONFIGURED' });
  });

  test('OpenAI-compatible request sends auth header, caps tokens and parses usage', async () => {
    let captured = null;
    const app = express();
    app.use(express.json());
    app.post('/v1/chat/completions', (req, res) => {
      captured = { headers: req.headers, body: req.body };
      jsonReply(res, 200, {
        choices: [{ message: { content: ' {"ok": true} ' } }],
        usage: { prompt_tokens: 11, completion_tokens: 7 },
      });
    });
    const server = await startServer(app);
    servers.push(server);

    const result = await llmClient.chatCompletion({
      messages: [{ role: 'user', content: 'hi' }],
      maxTokens: 123,
      json: true,
      config: baseCfg({ openai: { apiKey: 'test-key', baseUrl: `${server.url}/v1`, model: 'gpt-test' } }),
    });
    expect(captured.headers.authorization).toBe('Bearer test-key');
    expect(captured.body.model).toBe('gpt-test');
    expect(captured.body.max_tokens).toBe(123);
    expect(captured.body.response_format).toEqual({ type: 'json_object' });
    expect(result).toMatchObject({
      text: '{"ok": true}',
      provider: 'openai_compatible',
      promptTokens: 11,
      completionTokens: 7,
      totalTokens: 18,
    });
  });

  test('retries 500 then succeeds and falls back to Ollama when primary fails', async () => {
    let openaiCalls = 0;
    const openai = express();
    openai.use(express.json());
    openai.post('/v1/chat/completions', (req, res) => {
      openaiCalls += 1;
      if (openaiCalls === 1) jsonReply(res, 500, { error: 'boom' });
      else jsonReply(res, 200, { choices: [{ message: { content: 'retry-ok' } }] });
    });
    const openaiServer = await startServer(openai);
    servers.push(openaiServer);

    const retried = await llmClient.chatCompletion({
      messages: [{ role: 'user', content: 'hi' }],
      maxRetries: 1,
      retryDelayMs: 0,
      config: baseCfg({ openai: { apiKey: 'k', baseUrl: `${openaiServer.url}/v1`, model: 'gpt-test' } }),
    });
    expect(openaiCalls).toBe(2);
    expect(retried.text).toBe('retry-ok');

    const rejecting = express();
    rejecting.use(express.json());
    rejecting.post('/v1/chat/completions', (req, res) => jsonReply(res, 401, { error: 'bad key' }));
    const rejectingServer = await startServer(rejecting);
    servers.push(rejectingServer);

    const ollama = express();
    ollama.use(express.json());
    ollama.post('/api/chat', (req, res) => {
      expect(req.body.stream).toBe(false);
      expect(req.body.options.num_predict).toBe(200);
      jsonReply(res, 200, { message: { content: 'ollama-fallback' }, prompt_eval_count: 5, eval_count: 3 });
    });
    const ollamaServer = await startServer(ollama);
    servers.push(ollamaServer);

    const fallback = await llmClient.chatCompletion({
      messages: [{ role: 'user', content: 'hi' }],
      maxTokens: 200,
      config: baseCfg({
        openai: { apiKey: 'k', baseUrl: `${rejectingServer.url}/v1`, model: 'gpt-test' },
        ollama: { baseUrl: ollamaServer.url, model: 'qwen2.5:0.5b' },
      }),
    });
    expect(fallback.provider).toBe('ollama');
    expect(fallback.text).toBe('ollama-fallback');
    expect(fallback.attempts).toHaveLength(2);
    expect(fallback.attempts[0]).toMatchObject({ provider: 'openai_compatible', status: 'error' });
    expect(fallback.attempts[1]).toMatchObject({ provider: 'ollama', status: 'success' });
  });

  test('Anthropic request puts system apart and parses content blocks', async () => {
    let captured = null;
    const app = express();
    app.use(express.json());
    app.post('/v1/messages', (req, res) => {
      captured = { headers: req.headers, body: req.body };
      jsonReply(res, 200, { content: [{ type: 'text', text: 'draft-ok' }], usage: { input_tokens: 9, output_tokens: 4 } });
    });
    const server = await startServer(app);
    servers.push(server);

    const result = await llmClient.chatCompletion({
      messages: [
        { role: 'system', content: 'system rules' },
        { role: 'user', content: 'hello' },
      ],
      config: baseCfg({ anthropic: { apiKey: 'ak', baseUrl: `${server.url}/v1`, model: 'claude-test' } }),
    });
    expect(captured.headers['x-api-key']).toBe('ak');
    expect(captured.body.system).toBe('system rules');
    expect(captured.body.messages).toEqual([{ role: 'user', content: 'hello' }]);
    expect(result.text).toBe('draft-ok');
    expect(result.provider).toBe('anthropic');
  });

  test('all providers failing returns AI_PROVIDER_FAILED with attempts', async () => {
    const app = express();
    app.use(express.json());
    app.post('/v1/chat/completions', (req, res) => jsonReply(res, 400, { error: 'bad' }));
    const server = await startServer(app);
    servers.push(server);

    await expect(llmClient.chatCompletion({
      messages: [{ role: 'user', content: 'hi' }],
      config: baseCfg({ openai: { apiKey: 'k', baseUrl: `${server.url}/v1`, model: 'm' } }),
    })).rejects.toMatchObject({
      status: 502,
      code: 'AI_PROVIDER_FAILED',
      details: { attempts: [{ provider: 'openai_compatible', code: 'PROVIDER_REJECTED' }] },
    });
  });
});

describe('transcriptionService', () => {
  test('rejects empty, oversized and unsupported audio', () => {
    expect(() => transcriptionService.validateAudio({ buffer: Buffer.alloc(0), mimetype: 'audio/m4a' }))
      .toThrow(/пуст/);
    expect(() => transcriptionService.validateAudio({ buffer: Buffer.from('abc'), mimetype: 'text/plain', filename: 'a.txt' }))
      .toThrow(/Поддерживаются/);
    expect(() => transcriptionService.validateAudio({
      buffer: Buffer.alloc(30 * 1024 * 1024),
      mimetype: 'audio/m4a',
      filename: 'big.m4a',
    })).toThrow(/больше/);
  });

  test('returns AI_TRANSCRIPTION_NOT_CONFIGURED when nothing is set', async () => {
    const cfg = {
      maxBytes: 1024 * 1024,
      timeoutMs: 2000,
      whisper: { apiKey: '', baseUrl: 'http://127.0.0.1:1/v1', model: 'whisper-1' },
      whisperCpp: { bin: '', model: '' },
    };
    await expect(transcriptionService.transcribeAudio({
      buffer: Buffer.from('audio-bytes'),
      mimetype: 'audio/mp4',
      filename: 'voice.m4a',
    }, { config: cfg })).rejects.toMatchObject({ status: 503, code: 'AI_TRANSCRIPTION_NOT_CONFIGURED' });
  });

  test('sends multipart to Whisper API and returns transcript', async () => {
    let bodyChunks = '';
    let authHeader = '';
    const app = express();
    app.post('/v1/audio/transcriptions', (req, res) => {
      authHeader = req.headers.authorization;
      req.on('data', (chunk) => { bodyChunks += chunk.toString('utf8'); });
      req.on('end', () => jsonReply(res, 200, { text: ' Здравствуйте, это голосовое сообщение ' }));
    });
    const server = await startServer(app);
    try {
      const cfg = {
        maxBytes: 1024 * 1024,
        timeoutMs: 3000,
        whisper: { apiKey: 'wk', baseUrl: `${server.url}/v1`, model: 'whisper-1' },
        whisperCpp: { bin: '', model: '' },
      };
      const result = await transcriptionService.transcribeAudio({
        buffer: Buffer.from('fake-m4a'),
        mimetype: 'audio/mp4',
        filename: 'voice.m4a',
        language: 'ru',
      }, { config: cfg, maxRetries: 0 });
      expect(authHeader).toBe('Bearer wk');
      expect(bodyChunks).toContain('name="model"');
      expect(bodyChunks).toContain('whisper-1');
      expect(bodyChunks).toContain('name="language"');
      expect(bodyChunks).toContain('ru');
      expect(bodyChunks).toContain('voice.m4a');
      expect(result).toMatchObject({ text: 'Здравствуйте, это голосовое сообщение', provider: 'whisper_api', model: 'whisper-1' });
    } finally {
      await server.close();
    }
  });
});

describe('prescriptionDraftService', () => {
  test('extracts JSON from fenced and prose output', () => {
    expect(prescriptionDraftService.extractJsonObject('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(prescriptionDraftService.extractJsonObject('Вот черновик: {"a":{"b":"}"}} конец')).toEqual({ a: { b: '}' } });
    expect(prescriptionDraftService.extractJsonObject('no json')).toBeNull();
  });

  test('validates ICD-10 format and deduplicates diagnoses', () => {
    const valid = prescriptionDraftService.validateDraft({
      chiefComplaint: 'кашель',
      anamnesis: '3 дня',
      suggestedDiagnoses: [
        { icd10: 'j06.9', title: 'ОРИ', confidence: 0.7 },
        { icd10: 'J06.9', title: 'дубль', confidence: 0.5 },
      ],
      medications: [],
      recommendations: [],
      redFlags: [],
      followUp: null,
    });
    expect(valid.suggestedDiagnoses).toEqual([{ icd10: 'J06.9', title: 'ОРИ', confidence: 0.7 }]);

    expect(() => prescriptionDraftService.validateDraft({
      chiefComplaint: 'x',
      anamnesis: 'y',
      suggestedDiagnoses: [{ icd10: 'NOT-A-CODE', title: 'bad', confidence: 0.5 }],
      medications: [],
      recommendations: [],
      redFlags: [],
      followUp: null,
    })).toThrow(expect.objectContaining({ code: 'AI_INVALID_DRAFT' }));
  });

  test('generateDraft calls configured provider and marks draft for doctor confirmation', async () => {
    const modelJson = {
      chiefComplaint: 'кашель, температура 38',
      anamnesis: '3 дня',
      suggestedDiagnoses: [{ icd10: 'J06.9', title: 'ОРИ верхних дыхательных путей', confidence: 0.6 }],
      medications: [{ name: 'парацетамол', dose: '500 мг', frequency: 'при температуре', durationDays: null, notes: '' }],
      recommendations: ['обильное питьё'],
      redFlags: [],
      followUp: null,
    };
    const app = express();
    app.use(express.json());
    app.post('/v1/chat/completions', (req, res) => {
      expect(req.body.response_format).toEqual({ type: 'json_object' });
      jsonReply(res, 200, {
        choices: [{ message: { content: JSON.stringify(modelJson) } }],
        usage: { prompt_tokens: 100, completion_tokens: 80 },
      });
    });
    const server = await startServer(app);
    try {
      const result = await prescriptionDraftService.generateDraft({
        messages: [
          { role: 'patient', text: 'Кашель и температура 38 третий день.' },
          { role: 'doctor', text: 'Парацетамол 500 мг при температуре.' },
        ],
        patientContext: { ageYears: 30, sex: 'male' },
      }, {
        llmConfig: baseCfg({
          openai: { apiKey: 'k', baseUrl: `${server.url}/v1`, model: 'gpt-test' },
        }),
      });
      expect(result.provider).toBe('openai_compatible');
      expect(result.draft.requiresDoctorConfirmation).toBe(true);
      expect(result.draft.suggestedDiagnoses[0].icd10).toBe('J06.9');
      expect(result.draft.medications[0].name).toBe('парацетамол');
      expect(result.promptText).toContain('Кашель и температура 38');
      expect(result.promptTokens).toBe(100);
    } finally {
      await server.close();
    }
  });

  test('generateDraft rejects non-JSON provider output with AI_INVALID_DRAFT', async () => {
    const app = express();
    app.use(express.json());
    app.post('/v1/chat/completions', (req, res) => {
      jsonReply(res, 200, { choices: [{ message: { content: 'Извините, не могу' } }] });
    });
    const server = await startServer(app);
    try {
      await expect(prescriptionDraftService.generateDraft({
        text: 'Пациент: болит голова.',
      }, {
        llmConfig: baseCfg({ openai: { apiKey: 'k', baseUrl: `${server.url}/v1`, model: 'gpt-test' } }),
      })).rejects.toMatchObject({ status: 502, code: 'AI_INVALID_DRAFT' });
    } finally {
      await server.close();
    }
  });

  test('generateDraft validates input schema', async () => {
    await expect(prescriptionDraftService.generateDraft({}))
      .rejects.toMatchObject({ status: 400, code: 'VALIDATION_ERROR' });
  });
});

describe('aiTrace', () => {
  beforeEach(() => {
    models.AiRun.create.mockClear();
    delete process.env.AI_TRACE_STORE_CONTENT;
  });
  afterEach(() => {
    delete process.env.AI_TRACE_STORE_CONTENT;
  });

  test('stores metadata and hashes only by default', async () => {
    const id = await recordAiRun({
      userId: 'u1',
      kind: 'chat_summary',
      provider: 'local',
      model: 'onnx-community/Qwen2.5-0.5B-Instruct',
      status: 'success',
      latencyMs: 1234.6,
      promptTokens: 10,
      completionTokens: 20,
      prompt: 'secret prompt',
      output: 'secret output',
    });
    expect(id).toBe('11111111-1111-4111-8111-111111111111');
    const row = models.AiRun.create.mock.calls[0][0];
    expect(row.promptText).toBeNull();
    expect(row.outputText).toBeNull();
    expect(row.promptSha256).toBe(sha256('secret prompt'));
    expect(row.outputSha256).toBe(sha256('secret output'));
    expect(row.latencyMs).toBe(1235);
  });

  test('stores prompt and output text when AI_TRACE_STORE_CONTENT=1', async () => {
    process.env.AI_TRACE_STORE_CONTENT = '1';
    await recordAiRun({ kind: 'chat_summary', provider: 'local', model: 'm', prompt: 'p', output: 'o' });
    const row = models.AiRun.create.mock.calls[0][0];
    expect(row.promptText).toBe('p');
    expect(row.outputText).toBe('o');
  });
});
