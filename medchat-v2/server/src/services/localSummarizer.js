'use strict';

/**
 * Autonomous chat summarizer on a tiny local ONNX model.
 *
 * Runtime: @huggingface/transformers (ESM, loaded with dynamic import from
 * this CommonJS module). Default model: onnx-community/Qwen2.5-0.5B-Instruct
 * quantized to int4 (~0.5B parameters, ~786 MB on disk). It runs on CPU with
 * no external API calls; after `npm run ai:download-model` it works fully
 * offline (LOCAL_SUMMARY_ALLOW_DOWNLOAD=0 / LOCAL_SUMMARY_OFFLINE=1).
 *
 * Privacy: the transcript is passed straight to the local pipeline and is
 * never sent over the network except for the one-time model download.
 */

const fs = require('fs');
const { AppError } = require('../middleware/errorHandler');
const config = require('../config/ai');

const PROMPT_VERSION = 'summary-v3';

const ROLE_LABELS = Object.freeze({
  doctor: 'Врач',
  patient: 'Пациент',
  system: 'Система',
  assistant: 'Ассистент',
  other: 'Участник',
});

function normalizeRole(role) {
  const value = String(role || '').toLowerCase();
  if (value === 'doctor' || value === 'врач') return 'doctor';
  if (value === 'patient' || value === 'пациент' || value === 'user') return 'patient';
  if (value === 'system' || value === 'система') return 'system';
  if (value === 'assistant') return 'assistant';
  return 'other';
}

function normalizeMessages(messages, { maxMessages } = {}) {
  if (!Array.isArray(messages)) {
    throw new AppError('messages должен быть массивом', 400, 'VALIDATION_ERROR');
  }
  const limit = maxMessages || config.summaryConfig().maxMessages;
  const normalized = messages
    .map((m) => {
      if (!m || typeof m !== 'object') return null;
      const text = String(m.text ?? m.content ?? '').replace(/\s+/g, ' ').trim();
      if (!text) return null;
      return { role: normalizeRole(m.role || m.sender), text };
    })
    .filter(Boolean);

  if (normalized.length === 0) {
    throw new AppError('Нет сообщений для выжимки', 400, 'VALIDATION_ERROR');
  }
  if (normalized.length > limit) {
    return normalized.slice(normalized.length - limit);
  }
  return normalized;
}

function buildTranscript(messages, maxChars, locale) {
  const omittedMarker = locale === 'en' ? '[earlier messages omitted]' : '[...ранние сообщения опущены]';
  const lines = messages.map((m) => `${ROLE_LABELS[m.role]}: ${m.text}`);
  let total = lines.reduce((sum, line) => sum + line.length + 1, 0);
  if (total <= maxChars) return lines.join('\n');

  const kept = [];
  let used = omittedMarker.length + 1;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].length > maxChars ? lines[i].slice(0, maxChars) : lines[i];
    if (used + line.length + 1 > maxChars) break;
    kept.unshift(line);
    used += line.length + 1;
  }
  if (kept.length === 0) {
    const last = lines[lines.length - 1] || '';
    return `${omittedMarker}\n${last.slice(0, Math.max(0, maxChars - omittedMarker.length - 1))}`;
  }
  return [omittedMarker, ...kept].join('\n');
}

function buildPrompt(messages, opts = {}) {
  const cfg = opts.config || config.summaryConfig();
  const locale = opts.locale === 'en' ? 'en' : 'ru';
  const normalized = normalizeMessages(messages, { maxMessages: cfg.maxMessages });
  const transcript = buildTranscript(normalized, cfg.maxInputChars, locale);

  if (locale === 'en') {
    const system = [
      'You are a medical secretary. You write a short structured summary of a doctor-patient conversation.',
      'Use ONLY facts from the conversation. Do not invent facts, do not add diagnoses or advice.',
      'Answer in short bullet points with these exact headings: Complaints, Timeline, Medications and allergies, Questions and next steps.',
      'Write no more than 140 words. No introductory phrases, no questions to the reader.',
    ].join(' ');
    const user = `Conversation:\n${transcript}\n\nWrite the summary now.`;
    return {
      version: PROMPT_VERSION,
      locale,
      transcriptChars: transcript.length,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
    };
  }

  const system = [
    'Ты — медицинский секретарь. Ты пишешь краткую структурированную выжимку переписки врача и пациента на русском языке.',
    'Используй ТОЛЬКО факты из переписки. Ничего не придумывай, не ставь диагнозы и не давай назначений.',
    'Пиши строго по пунктам с этими заголовками: «Жалобы:», «Хронология:», «Препараты и аллергии:», «Вопросы и следующие шаги:».',
    'Если сведений по пункту нет — напиши «Нет данных». Не более 160 слов. Без вводных фраз и без вопросов к читателю.',
    'Пример: Жалобы: кашель, температура 38 °C, боль в горле. Хронология: симптомы 3 дня. Препараты и аллергии: парацетамол 500 мг; аллергия на пенициллин. Вопросы и следующие шаги: обсудить лечение с врачом.',
  ].join(' ');

  const user = [
    'Переписка:',
    transcript,
    '',
    'Сделай выжимку по четырём пунктам (Жалобы, Хронология, Препараты и аллергии, Вопросы и следующие шаги). Только факты из переписки.',
  ].join('\n');

  return {
    version: PROMPT_VERSION,
    locale,
    transcriptChars: transcript.length,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
  };
}

function cleanGeneratedText(text) {
  let out = String(text || '');
  out = out.replace(/<think>[\s\S]*?<\/think>/gi, '');
  out = out.trim();
  if (!out) return '';
  const firstRole = out.match(/^(?:Ассистент|Assistant|Врач|Doctor|Секретарь)\s*:\s*/i);
  if (firstRole) out = out.slice(firstRole[0].length).trim();
  return out;
}

function extractGeneratedOutput(result) {
  const first = Array.isArray(result) ? result[0] : result;
  let text = first && first.generated_text;
  if (Array.isArray(text)) {
    const last = text[text.length - 1];
    text = last && typeof last.content === 'string' ? last.content : '';
  }
  return cleanGeneratedText(text);
}

function countTokens(generator, text) {
  try {
    const tokenizer = generator && generator.tokenizer;
    if (tokenizer && typeof tokenizer.encode === 'function') {
      const ids = tokenizer.encode(text);
      if (Array.isArray(ids)) return ids.length;
    }
  } catch (error) {
    // Token accounting is best-effort; generation already succeeded.
  }
  return null;
}

function withTimeout(promise, timeoutMs, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      reject(new AppError(`Локальная модель не ответила за ${Math.round(timeoutMs / 1000)} с`, 504, label));
    }, timeoutMs);
    if (timer && typeof timer.unref === 'function') timer.unref();
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}

function createLimiter(max) {
  let active = 0;
  const queue = [];
  const next = () => {
    if (active >= max || queue.length === 0) return;
    active += 1;
    const job = queue.shift();
    Promise.resolve()
      .then(job.task)
      .then(job.resolve, job.reject)
      .finally(() => {
        active -= 1;
        next();
      });
  };
  return (task) => new Promise((resolve, reject) => {
    queue.push({ task, resolve, reject });
    next();
  });
}

function modelUnavailableError(cause) {
  const cfg = config.summaryConfig();
  const error = new AppError(
    'Локальная модель суммаризации недоступна. Загрузите её один раз командой '
    + '`npm run ai:download-model` (модель ' + cfg.model.id + ') или укажите LOCAL_SUMMARY_CACHE_DIR.',
    503,
    'AI_MODEL_UNAVAILABLE'
  );
  if (cause) error.cause = cause;
  return error;
}

let pipelineModulePromise = null;
function loadTransformersModule() {
  if (!pipelineModulePromise) {
    pipelineModulePromise = import('@huggingface/transformers').catch((error) => {
      pipelineModulePromise = null;
      throw modelUnavailableError(error);
    });
  }
  return pipelineModulePromise;
}

const pipelines = new Map();
const limiters = new Map();

async function getPipeline(cfg) {
  const key = [cfg.model.task, cfg.model.id, cfg.dtype, cfg.cacheDir].join('|');
  if (!pipelines.has(key)) {
    const promise = (async () => {
      const { pipeline, env } = await loadTransformersModule();
      try {
        fs.mkdirSync(cfg.cacheDir, { recursive: true });
      } catch (error) {
        // Directory creation errors surface through the pipeline load below.
      }
      env.cacheDir = cfg.cacheDir;
      env.allowLocalModels = true;
      env.allowRemoteModels = cfg.allowDownload;
      env.useBrowserCache = false;
      return pipeline(cfg.model.task, cfg.model.id, {
        dtype: cfg.dtype,
        device: 'cpu',
      });
    })().catch((error) => {
      pipelines.delete(key);
      throw error instanceof AppError ? error : modelUnavailableError(error);
    });
    pipelines.set(key, promise);
  }
  return pipelines.get(key);
}

function getLimiter(cfg) {
  if (!limiters.has(cfg.maxConcurrency)) {
    limiters.set(cfg.maxConcurrency, createLimiter(cfg.maxConcurrency));
  }
  return limiters.get(cfg.maxConcurrency);
}

function modelStatus(override) {
  const cfg = config.summaryConfig();
  const model = override ? config.resolveSummaryModel(override) : cfg.model;
  return {
    key: model.key,
    id: model.id,
    task: model.task,
    dtype: override ? model.dtype : cfg.dtype,
    paramsM: model.paramsM,
    sizeMb: model.sizeMb,
    languages: model.languages,
    description: model.description,
    cacheDir: cfg.cacheDir,
    allowDownload: cfg.allowDownload,
    maxNewTokens: cfg.maxNewTokens,
    timeoutMs: cfg.timeoutMs,
  };
}

function listTinyModels() {
  return Object.entries(config.TINY_MODELS).map(([key, entry]) => ({
    key,
    id: entry.id,
    task: entry.task,
    paramsM: entry.paramsM,
    sizeMb: entry.sizeMb,
    languages: entry.languages,
    description: entry.description,
  }));
}

async function preload() {
  const cfg = config.summaryConfig();
  await getPipeline(cfg);
  return modelStatus();
}

/**
 * Summarize a chat transcript with the local tiny model.
 * @param {Array<{role:string,text:string}>} messages
 * @param {{locale?:string, config?:object}} [options]
 */
async function summarizeChat(messages, options = {}) {
  const cfg = options.config || config.summaryConfig();
  const startedAt = Date.now();
  const prompt = buildPrompt(messages, { locale: options.locale, config: cfg });

  const generator = options.pipeline || await getPipeline(cfg);
  const run = options.pipeline ? (task) => task() : getLimiter(cfg);

  const result = await withTimeout(
    run(() => {
      if (cfg.model.task === 'text2text-generation') {
        const input = `${prompt.messages[0].content}\n\n${prompt.messages[1].content}`;
        return generator(input, {
          max_new_tokens: cfg.maxNewTokens,
          do_sample: false,
        });
      }
      return generator(prompt.messages, {
        max_new_tokens: cfg.maxNewTokens,
        do_sample: false,
        repetition_penalty: 1.08,
      });
    }),
    cfg.timeoutMs,
    'AI_SUMMARY_TIMEOUT'
  );

  const summary = extractGeneratedOutput(result);
  if (!summary) {
    throw new AppError('Модель вернула пустую выжимку', 502, 'AI_EMPTY_SUMMARY');
  }

  const promptText = prompt.messages.map((m) => m.content).join('\n');
  return {
    summary,
    provider: 'local',
    model: cfg.model.id,
    modelKey: cfg.model.key,
    promptVersion: prompt.version,
    locale: prompt.locale,
    latencyMs: Date.now() - startedAt,
    promptTokens: countTokens(generator, promptText),
    completionTokens: countTokens(generator, summary),
    promptText,
  };
}

module.exports = {
  PROMPT_VERSION,
  normalizeRole,
  normalizeMessages,
  buildTranscript,
  buildPrompt,
  cleanGeneratedText,
  extractGeneratedOutput,
  summarizeChat,
  preload,
  listTinyModels,
  modelStatus,
  _resetForTests() {
    pipelines.clear();
    limiters.clear();
    pipelineModulePromise = null;
  },
};
