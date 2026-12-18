'use strict';

/**
 * AI configuration. All providers are configured through environment variables;
 * no keys are ever stored in the repository. The chat summarizer is always the
 * local tiny ONNX model (transformers.js) so it works autonomously without
 * external APIs once the model is cached on disk.
 */

const path = require('path');

const clampInt = (value, min, max, fallback) => {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
};

const TINY_MODELS = Object.freeze({
  'qwen2.5-0.5b': Object.freeze({
    id: 'onnx-community/Qwen2.5-0.5B-Instruct',
    task: 'text-generation',
    dtype: 'q4',
    paramsM: 494,
    sizeMb: 786,
    languages: ['ru', 'en'],
    description: 'Мультиязычная Instruct-модель (0.5 млрд параметров, int4 ONNX) — суммаризация на русском и английском без сети.',
  }),
  'lamini-flan-t5-77m': Object.freeze({
    id: 'Xenova/LaMini-Flan-T5-77M',
    task: 'text2text-generation',
    dtype: 'q8',
    paramsM: 77,
    sizeMb: 130,
    languages: ['en'],
    description: 'Сверхмаленькая seq2seq-модель (77 млн параметров) для английского языка.',
  }),
});

function resolveSummaryModel(override) {
  const value = String(override || process.env.LOCAL_SUMMARY_MODEL || 'qwen2.5-0.5b').trim();
  const entry = TINY_MODELS[value];
  if (entry) return { key: value, ...entry };
  return {
    key: value,
    id: value,
    task: /t5/i.test(value) ? 'text2text-generation' : 'text-generation',
    dtype: 'q4',
    paramsM: null,
    sizeMb: null,
    languages: ['unknown'],
    description: 'Пользовательская модель (указывается через LOCAL_SUMMARY_MODEL).',
  };
}

function summaryConfig() {
  const model = resolveSummaryModel();
  return {
    model,
    dtype: process.env.LOCAL_SUMMARY_DTYPE || model.dtype,
    cacheDir: process.env.LOCAL_SUMMARY_CACHE_DIR
      || path.resolve(__dirname, '../../models'),
    allowDownload: process.env.LOCAL_SUMMARY_ALLOW_DOWNLOAD !== '0',
    maxNewTokens: clampInt(process.env.LOCAL_SUMMARY_MAX_NEW_TOKENS, 32, 1024, 260),
    timeoutMs: clampInt(process.env.LOCAL_SUMMARY_TIMEOUT_MS, 1000, 300000, 120000),
    maxInputChars: clampInt(process.env.LOCAL_SUMMARY_MAX_INPUT_CHARS, 500, 60000, 12000),
    maxMessages: clampInt(process.env.LOCAL_SUMMARY_MAX_MESSAGES, 1, 500, 200),
    maxConcurrency: clampInt(process.env.LOCAL_SUMMARY_MAX_CONCURRENCY, 1, 8, 1),
  };
}

function llmConfig() {
  return {
    timeoutMs: clampInt(process.env.LLM_TIMEOUT_MS, 1000, 120000, 30000),
    maxRetries: clampInt(process.env.LLM_MAX_RETRIES, 0, 4, 2),
    retryDelayMs: clampInt(process.env.LLM_RETRY_DELAY_MS, 0, 10000, 500),
    openai: {
      apiKey: process.env.LLM_API_KEY || process.env.OPENAI_API_KEY || '',
      baseUrl: (process.env.LLM_BASE_URL || process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, ''),
      model: process.env.LLM_MODEL || process.env.OPENAI_MODEL || 'gpt-4o-mini',
    },
    anthropic: {
      apiKey: process.env.ANTHROPIC_API_KEY || '',
      baseUrl: (process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com/v1').replace(/\/+$/, ''),
      model: process.env.ANTHROPIC_MODEL || 'claude-3-5-haiku-latest',
    },
    ollama: {
      baseUrl: (process.env.OLLAMA_URL || '').replace(/\/+$/, ''),
      model: process.env.OLLAMA_MODEL || 'qwen2.5:0.5b',
    },
  };
}

function transcriptionConfig() {
  return {
    maxBytes: clampInt(process.env.AI_TRANSCRIPTION_MAX_BYTES, 1024, 50 * 1024 * 1024, 25 * 1024 * 1024),
    timeoutMs: clampInt(process.env.AI_TRANSCRIPTION_TIMEOUT_MS, 1000, 300000, 90000),
    whisper: {
      apiKey: process.env.WHISPER_API_KEY || process.env.OPENAI_API_KEY || process.env.LLM_API_KEY || '',
      baseUrl: (process.env.WHISPER_BASE_URL || process.env.OPENAI_BASE_URL || 'https://api.openai.com/v1').replace(/\/+$/, ''),
      model: process.env.WHISPER_MODEL || 'whisper-1',
    },
    whisperCpp: {
      bin: process.env.WHISPER_CPP_BIN || '',
      model: process.env.WHISPER_CPP_MODEL || '',
    },
  };
}

function traceStoreContent() {
  return process.env.AI_TRACE_STORE_CONTENT === '1';
}

module.exports = {
  TINY_MODELS,
  resolveSummaryModel,
  summaryConfig,
  llmConfig,
  transcriptionConfig,
  traceStoreContent,
  clampInt,
};
