/**
 * Клиент ИИ-функций мобильного приложения (/api/ai): выжимка переписки,
 * расшифровка голоса и черновик рецепта. Текст уходит только с явным
 * согласием пользователя (consent: true).
 */
import { API_BASE_URL } from '../config/config';

const ROLE_BY_SENDER = {
  doctor: 'doctor',
  patient: 'patient',
  system: 'system',
  other: 'other',
  user: 'user',
  assistant: 'assistant',
};

export const mapSummaryMessages = (messages) => (Array.isArray(messages) ? messages : [])
  .map((m) => {
    const sender = String(m.sender || m.role || 'patient').toLowerCase();
    const role = ROLE_BY_SENDER[sender] || 'patient';
    const text = String(m.text || m.content || '').replace(/\s+/g, ' ').trim().slice(0, 4000);
    return { role, text };
  })
  .filter((m) => m.text.length > 0)
  .slice(-200);

export const buildDraftPayload = ({ text, patientContext }) => {
  const payload = {};
  const trimmed = String(text || '').trim();
  if (trimmed) payload.text = trimmed.slice(0, 12000);
  if (patientContext && typeof patientContext === 'object') payload.patientContext = patientContext;
  return payload;
};

const requestJson = async (token, path, options) => {
  const headers = { ...(options.headers || {}) };
  if (token) headers.Authorization = 'Bearer ' + token;
  let response;
  try {
    response = await fetch(API_BASE_URL + path, { ...options, headers });
  } catch (err) {
    throw new Error('Сервер недоступен. Проверьте подключение.');
  }
  const data = await response.json().catch(() => ({}));
  if (!response.ok) {
    const error = new Error(data.message || data.error || 'Ошибка запроса');
    error.status = response.status;
    error.code = data.code;
    throw error;
  }
  return data;
};

export const aiClient = {
  chatSummary: (token, { messages, chatId, locale = 'ru', consent = false }) => {
    const payload = {
      messages: mapSummaryMessages(messages),
      locale: locale === 'en' ? 'en' : 'ru',
      consent: Boolean(consent),
    };
    if (chatId) payload.chatId = chatId;
    return requestJson(token, '/api/ai/chat-summary', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    });
  },
  prescriptionDraft: (token, input) => requestJson(token, '/api/ai/prescription-draft', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(buildDraftPayload(input)),
  }),
  transcribe: (token, file, language = 'ru') => {
    const form = new FormData();
    form.append('audio', {
      uri: file.uri,
      name: file.name || 'voice.m4a',
      type: file.type || 'audio/m4a',
    });
    form.append('language', language);
    return requestJson(token, '/api/ai/transcribe', { method: 'POST', body: form });
  },
};
