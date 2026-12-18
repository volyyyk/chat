'use strict';

/**
 * Voice message transcription.
 *
 * Providers, in order: Whisper-compatible HTTP API (WHISPER_API_KEY or
 * OPENAI_API_KEY/LLM_API_KEY, WHISPER_BASE_URL, WHISPER_MODEL) and local
 * whisper.cpp binary (WHISPER_CPP_BIN + WHISPER_CPP_MODEL) as an offline
 * fallback. Audio bytes are validated, size-capped and processed in memory or
 * a private temp directory; nothing is persisted beyond the request.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn } = require('child_process');
const { AppError } = require('../middleware/errorHandler');
const config = require('../config/ai');

const ALLOWED_MIME = new Set([
  'audio/mpeg', 'audio/mp3', 'audio/wav', 'audio/x-wav', 'audio/ogg',
  'audio/x-m4a', 'audio/m4a', 'audio/mp4', 'audio/aac', 'audio/webm',
  'audio/flac', 'video/mp4', 'video/webm',
]);

const EXT_BY_MIME = {
  'audio/mpeg': '.mp3',
  'audio/mp3': '.mp3',
  'audio/wav': '.wav',
  'audio/x-wav': '.wav',
  'audio/ogg': '.ogg',
  'audio/x-m4a': '.m4a',
  'audio/m4a': '.m4a',
  'audio/mp4': '.m4a',
  'audio/aac': '.aac',
  'audio/webm': '.webm',
  'audio/flac': '.flac',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
};

const ALLOWED_EXT = new Set(['.m4a', '.mp3', '.wav', '.ogg', '.webm', '.aac', '.mp4', '.flac']);

function normalizeMime(mimetype) {
  return String(mimetype || '').split(';')[0].trim().toLowerCase();
}

function validateAudio({ buffer, mimetype, filename }) {
  const cfg = config.transcriptionConfig();
  if (!buffer || !Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw new AppError('Аудиофайл пуст', 400, 'VALIDATION_ERROR');
  }
  if (buffer.length > cfg.maxBytes) {
    throw new AppError(`Аудиофайл больше ${Math.round(cfg.maxBytes / (1024 * 1024))} МБ`, 413, 'PAYLOAD_TOO_LARGE');
  }
  const mime = normalizeMime(mimetype);
  const ext = path.extname(String(filename || '')).toLowerCase();
  if (!ALLOWED_MIME.has(mime) && !ALLOWED_EXT.has(ext)) {
    throw new AppError('Поддерживаются аудиоформаты m4a, mp3, ogg, webm, wav, aac, flac', 415, 'UNSUPPORTED_MEDIA_TYPE');
  }
  const safeExt = EXT_BY_MIME[mime] || (ALLOWED_EXT.has(ext) ? ext : '.m4a');
  return { mime: mime || 'audio/mp4', ext: safeExt, size: buffer.length };
}

function whisperConfigured(cfg) {
  return Boolean(cfg.whisper.apiKey);
}

function whisperCppConfigured(cfg) {
  return Boolean(cfg.whisperCpp.bin && cfg.whisperCpp.model);
}

function isConfigured() {
  const cfg = config.transcriptionConfig();
  return whisperConfigured(cfg) || whisperCppConfigured(cfg);
}

async function transcribeWithWhisperApi(buffer, { mime, filename, language, ext }, options = {}) {
  const cfg = (options.config || config.transcriptionConfig()).whisper;
  const fetchImpl = options.fetchImpl || global.fetch;
  const timeoutMs = options.timeoutMs || config.transcriptionConfig().timeoutMs;
  const maxRetries = Number.isFinite(options.maxRetries) ? options.maxRetries : 1;
  const form = new FormData();
  const blob = new Blob([buffer], { type: mime });
  form.append('file', blob, filename || `voice${ext}`);
  form.append('model', cfg.model);
  form.append('response_format', 'json');
  if (language && language !== 'auto') form.append('language', language);

  const startedAt = Date.now();
  let lastError = null;
  for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
    try {
      const response = await fetchImpl(`${cfg.baseUrl}/audio/transcriptions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${cfg.apiKey}` },
        body: form,
        signal: controller.signal,
      });
      if ((response.status === 429 || response.status >= 500) && attempt < maxRetries) {
        lastError = new AppError(`Whisper API HTTP ${response.status}`, 502, 'AI_PROVIDER_FAILED');
        continue;
      }
      if (!response.ok) {
        throw new AppError(`Whisper API отклонил запрос (HTTP ${response.status})`, 502, 'AI_PROVIDER_FAILED');
      }
      const data = await response.json();
      const text = data && typeof data.text === 'string' ? data.text.trim() : '';
      if (!text) throw new AppError('Распознавание вернуло пустой текст', 502, 'AI_EMPTY_TRANSCRIPT');
      return {
        text,
        provider: 'whisper_api',
        model: cfg.model,
        language: language || 'auto',
        latencyMs: Date.now() - startedAt,
      };
    } catch (error) {
      if (error instanceof AppError) {
        if (attempt < maxRetries && error.code === 'AI_PROVIDER_FAILED') {
          lastError = error;
          continue;
        }
        throw error;
      }
      if (error && error.name === 'AbortError') {
        lastError = new AppError('Whisper API не ответил вовремя', 504, 'AI_TRANSCRIPTION_TIMEOUT');
        if (attempt < maxRetries) continue;
        throw lastError;
      }
      lastError = new AppError('Не удалось связаться с Whisper API', 502, 'AI_PROVIDER_FAILED');
      if (attempt < maxRetries) continue;
      throw lastError;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastError || new AppError('Whisper API недоступен', 502, 'AI_PROVIDER_FAILED');
}

function transcribeWithWhisperCpp(buffer, { language, ext }, options = {}) {
  const cfg = config.transcriptionConfig();
  const bin = options.bin || cfg.whisperCpp.bin;
  const model = options.model || cfg.whisperCpp.model;
  const timeoutMs = options.timeoutMs || cfg.timeoutMs;
  const startedAt = Date.now();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'loomed-asr-'));
  const inputPath = path.join(dir, `audio${ext}`);
  const outBase = path.join(dir, 'result');
  const outTextPath = `${outBase}.txt`;
  fs.writeFileSync(inputPath, buffer);

  return new Promise((resolve, reject) => {
    const args = ['-m', model, '-f', inputPath, '-l', language && language !== 'auto' ? language : 'auto', '-otxt', '-of', outBase];
    const child = spawn(bin, args, { stdio: ['ignore', 'ignore', 'pipe'] });
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch (error) { /* already exited */ }
      cleanup();
      reject(new AppError('Локальное распознавание не ответило вовремя', 504, 'AI_TRANSCRIPTION_TIMEOUT'));
    }, timeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();

    const cleanup = () => {
      clearTimeout(timer);
      for (const file of [inputPath, outTextPath, path.join(dir, 'result.srt'), path.join(dir, 'result.vtt')]) {
        try { fs.unlinkSync(file); } catch (error) { if (error.code !== 'ENOENT') { /* best effort */ } }
      }
      try { fs.rmdirSync(dir); } catch (error) { /* directory not empty or gone */ }
    };

    child.stderr.on('data', (chunk) => {
      if (stderr.length < 2000) stderr += chunk.toString('utf8');
    });
    child.on('error', () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new AppError('Не удалось запустить whisper.cpp (проверьте WHISPER_CPP_BIN)', 503, 'AI_TRANSCRIPTION_NOT_CONFIGURED'));
    });
    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        cleanup();
        reject(new AppError(`whisper.cpp завершился с кодом ${code}`, 502, 'AI_PROVIDER_FAILED'));
        return;
      }
      try {
        const text = fs.readFileSync(outTextPath, 'utf8').trim();
        cleanup();
        if (!text) {
          reject(new AppError('Распознавание вернуло пустой текст', 502, 'AI_EMPTY_TRANSCRIPT'));
          return;
        }
        resolve({
          text,
          provider: 'whisper_cpp_local',
          model: path.basename(model),
          language: language || 'auto',
          latencyMs: Date.now() - startedAt,
        });
      } catch (error) {
        cleanup();
        reject(new AppError('whisper.cpp не создал текстовый файл', 502, 'AI_PROVIDER_FAILED'));
      }
    });
  });
}

async function transcribeAudio(input = {}, options = {}) {
  const cfg = options.config || config.transcriptionConfig();
  const audio = validateAudio(input);
  const language = input.language || 'ru';
  const providers = [];
  if (whisperConfigured(cfg)) providers.push('whisper_api');
  if (whisperCppConfigured(cfg)) providers.push('whisper_cpp_local');
  if (providers.length === 0) {
    throw new AppError(
      'Транскрибация не настроена. Задайте WHISPER_API_KEY (Whisper-совместимый API) '
      + 'или WHISPER_CPP_BIN + WHISPER_CPP_MODEL (локальный whisper.cpp).',
      503,
      'AI_TRANSCRIPTION_NOT_CONFIGURED'
    );
  }

  const attempts = [];
  for (const provider of providers) {
    try {
      const result = provider === 'whisper_api'
        ? await transcribeWithWhisperApi(input.buffer, { ...audio, filename: input.filename, language }, { ...options, config: cfg })
        : await transcribeWithWhisperCpp(input.buffer, { ...audio, language }, options);
      return { ...result, attempts };
    } catch (error) {
      attempts.push({ provider, code: error.code || 'PROVIDER_ERROR' });
      if (providers[providers.length - 1] === provider) {
        if (error instanceof AppError) error.details = { ...(error.details || {}), attempts };
        throw error;
      }
    }
  }
  throw new AppError('Транскрибация недоступна', 503, 'AI_TRANSCRIPTION_NOT_CONFIGURED');
}

module.exports = {
  validateAudio,
  transcribeAudio,
  transcribeWithWhisperApi,
  transcribeWithWhisperCpp,
  isConfigured,
  normalizeMime,
};
