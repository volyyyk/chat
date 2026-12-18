'use strict';

/**
 * AI prescription / visit-note draft.
 *
 * The LLM only proposes a structured draft from the conversation text. The
 * server validates it against a strict schema, never persists a prescription
 * and always flags it `requiresDoctorConfirmation: true`; a doctor must review
 * and explicitly confirm it before anything is written to medical records.
 */

const Joi = require('joi');
const { AppError } = require('../middleware/errorHandler');
const llmClient = require('./llmClient');
const config = require('../config/ai');

const PROMPT_VERSION = 'prescription-draft-v1';

const COMMON_ICD10 = [
  'J00 Острый назофарингит', 'J02.9 Острый фарингит', 'J06.9 Острая инфекция верхних дыхательных путей',
  'J18.9 Пневмония', 'J45.9 Астма', 'I10 Гипертензия', 'K21.9 ГЭРБ', 'K29.7 Гастрит',
  'M54.5 Боль в нижней части спины', 'G43.9 Мигрень', 'E11.9 Диабет 2 типа',
  'F41.1 Тревожное расстройство', 'F32.1 Депрессия', 'N39.0 Инфекция мочевых путей',
  'L20.9 Атопический дерматит', 'H10.9 Конъюнктивит', 'B34.9 ОРВИ', 'A09 Диарея и гастроэнтерит',
];

const draftSchema = Joi.object({
  chiefComplaint: Joi.string().trim().max(1000).allow('').required(),
  anamnesis: Joi.string().trim().max(3000).allow('').required(),
  suggestedDiagnoses: Joi.array().items(Joi.object({
    icd10: Joi.string().trim().uppercase().pattern(/^[A-Z][0-9]{2}(?:\.[0-9A-Z]{1,4})?$/).required(),
    title: Joi.string().trim().max(300).required(),
    confidence: Joi.number().min(0).max(1).default(0.5),
  })).max(5).default([]),
  medications: Joi.array().items(Joi.object({
    name: Joi.string().trim().max(200).required(),
    dose: Joi.string().trim().max(100).allow('').default(''),
    frequency: Joi.string().trim().max(150).allow('').default(''),
    durationDays: Joi.number().integer().min(1).max(365).allow(null).default(null),
    notes: Joi.string().trim().max(300).allow('').default(''),
  })).max(10).default([]),
  recommendations: Joi.array().items(Joi.string().trim().max(300)).max(10).default([]),
  redFlags: Joi.array().items(Joi.string().trim().max(300)).max(10).default([]),
  followUp: Joi.string().trim().max(300).allow('', null).default(null),
}).unknown(false);

const draftRequestSchema = Joi.object({
  messages: Joi.array().items(Joi.object({
    role: Joi.string().valid('doctor', 'patient', 'system', 'other', 'user', 'assistant').required(),
    text: Joi.string().trim().min(1).max(4000).required(),
  })).max(200),
  text: Joi.string().trim().max(12000),
  patientContext: Joi.object({
    ageYears: Joi.number().integer().min(0).max(130),
    sex: Joi.string().valid('male', 'female', 'other'),
    allergies: Joi.array().items(Joi.string().max(200)).max(20),
    chronicConditions: Joi.array().items(Joi.string().max(200)).max(20),
  }).optional(),
}).or('messages', 'text');

const ROLE_LABELS = {
  doctor: 'Врач',
  patient: 'Пациент',
  system: 'Система',
  assistant: 'Ассистент',
  user: 'Пациент',
  other: 'Участник',
};

function buildTranscript(input) {
  if (Array.isArray(input.messages) && input.messages.length > 0) {
    return input.messages
      .map((m) => `${ROLE_LABELS[m.role] || 'Участник'}: ${String(m.text).replace(/\s+/g, ' ').trim()}`)
      .join('\n');
  }
  return String(input.text || '').trim();
}

function buildDraftPrompt(input) {
  const transcript = buildTranscript(input);
  if (!transcript) {
    throw new AppError('Нет текста переписки для черновика', 400, 'VALIDATION_ERROR');
  }
  const context = input.patientContext ? JSON.stringify(input.patientContext) : 'не указан';

  const system = [
    'Ты — ассистент врача. По переписке врача и пациента подготовь ЧЕРНОВИК структурированной записи приёма.',
    'Верни ТОЛЬКО валидный JSON без markdown, без комментариев и без текста вокруг него.',
    'Формат JSON: {"chiefComplaint": string, "anamnesis": string, "suggestedDiagnoses": [{"icd10": "A00.0", "title": string, "confidence": number от 0 до 1}], "medications": [{"name": string, "dose": string, "frequency": string, "durationDays": number или null, "notes": string}], "recommendations": [string], "redFlags": [string], "followUp": string или null}.',
    'Правила: используй только факты из текста; ничего не выдумывай; если данных нет — пустая строка или пустой массив.',
    'Не добавляй препараты, которых нет в переписке; дозы и кратность переноси как в переписке.',
    'Коды МКБ-10 только в формате A00 или A00.0. Частые коды: ' + COMMON_ICD10.join('; ') + '.',
    'Черновик проверит и подтвердит врач, поэтому укажи в redFlags симптомы, требующие срочного осмотра, если они следуют из текста.',
  ].join(' ');

  const user = [
    `Контекст пациента: ${context}`,
    'Переписка:',
    transcript,
    '',
    'Верни JSON-черновик записи приёма.',
  ].join('\n');

  return {
    version: PROMPT_VERSION,
    messages: [
      { role: 'system', content: system },
      { role: 'user', content: user },
    ],
  };
}

function extractJsonObject(text) {
  const raw = String(text || '').trim();
  if (!raw) return null;
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : raw;
  const start = candidate.indexOf('{');
  if (start === -1) return null;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < candidate.length; i += 1) {
    const ch = candidate[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inString = false;
      continue;
    }
    if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        try {
          return JSON.parse(candidate.slice(start, i + 1));
        } catch (error) {
          return null;
        }
      }
    }
  }
  return null;
}

function validateDraft(raw) {
  const { value, error } = draftSchema.validate(raw, { abortEarly: false, stripUnknown: false });
  if (error) {
    throw new AppError('Модель вернула черновик не по схеме', 502, 'AI_INVALID_DRAFT', {
      issues: error.details.map((d) => d.message).slice(0, 10),
    });
  }
  const seen = new Set();
  value.suggestedDiagnoses = value.suggestedDiagnoses
    .map((d) => ({ ...d, icd10: d.icd10.toUpperCase() }))
    .filter((d) => {
      if (seen.has(d.icd10)) return false;
      seen.add(d.icd10);
      return true;
    });
  return value;
}

async function generateDraft(input, options = {}) {
  const { value: parsedInput, error } = draftRequestSchema.validate(input, { abortEarly: false });
  if (error) {
    throw new AppError('Некорректный запрос', 400, 'VALIDATION_ERROR', {
      issues: error.details.map((d) => d.message),
    });
  }
  const prompt = buildDraftPrompt(parsedInput);
  const startedAt = Date.now();
  const response = await llmClient.chatCompletion({
    messages: prompt.messages,
    maxTokens: 900,
    temperature: 0.1,
    json: true,
    config: options.llmConfig || config.llmConfig(),
    fetchImpl: options.fetchImpl,
    timeoutMs: options.timeoutMs,
    maxRetries: options.maxRetries,
    retryDelayMs: options.retryDelayMs,
  });

  const raw = extractJsonObject(response.text);
  if (!raw) {
    throw new AppError('Модель вернула не JSON', 502, 'AI_INVALID_DRAFT');
  }
  const draft = validateDraft(raw);

  return {
    draft: {
      ...draft,
      requiresDoctorConfirmation: true,
      disclaimer: 'Черновик подготовлен ИИ и не является назначением. Врач обязан проверить и подтвердить данные.',
    },
    provider: response.provider,
    model: response.model,
    latencyMs: Date.now() - startedAt,
    promptTokens: response.promptTokens,
    completionTokens: response.completionTokens,
    totalTokens: response.totalTokens,
    attempts: response.attempts,
    promptVersion: prompt.version,
    promptText: prompt.messages.map((m) => m.content).join('\n'),
    outputText: response.text,
  };
}

module.exports = {
  PROMPT_VERSION,
  COMMON_ICD10,
  draftSchema,
  draftRequestSchema,
  buildDraftPrompt,
  extractJsonObject,
  validateDraft,
  generateDraft,
};
