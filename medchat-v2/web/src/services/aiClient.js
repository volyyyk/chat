/**
 * Клиент ИИ-функций (сервер /api/ai): выжимка чата, расшифровка голоса и
 * черновик рецепта. Открытый текст уходит только по явному согласию
 * пользователя (consent: true) и не сохраняется сервером в трассах.
 */
import { api } from './api';

const ROLE_BY_SENDER = {
  doctor: 'doctor',
  patient: 'patient',
  system: 'system',
  other: 'other',
  user: 'user',
  assistant: 'assistant',
};

export function buildSummaryPayload({ messages, chatId, locale = 'ru', consent = false }) {
  const mapped = (Array.isArray(messages) ? messages : [])
    .map((m) => {
      const sender = String(m.sender || m.role || 'patient').toLowerCase();
      const role = ROLE_BY_SENDER[sender] || 'patient';
      const text = String(m.text || m.content || '').replace(/\s+/g, ' ').trim().slice(0, 4000);
      return { role, text };
    })
    .filter((m) => m.text.length > 0)
    .slice(-200);
  const payload = {
    messages: mapped,
    locale: locale === 'en' ? 'en' : 'ru',
    consent: Boolean(consent),
  };
  if (chatId) payload.chatId = chatId;
  return payload;
}

export function buildDraftPayload({ text, patientContext }) {
  const payload = {};
  const trimmed = String(text || '').trim();
  if (trimmed) payload.text = trimmed.slice(0, 12000);
  if (patientContext && typeof patientContext === 'object') payload.patientContext = patientContext;
  return payload;
}

export const aiClient = {
  models: () => api.get('/api/ai/models'),
  chatSummary: (payload) => api.post('/api/ai/chat-summary', payload),
  prescriptionDraft: (payload) => api.post('/api/ai/prescription-draft', payload),
  transcribe: (blob, filename = 'voice.webm', language = 'ru') => {
    const form = new FormData();
    form.append('audio', blob, filename);
    form.append('language', language);
    return api.upload('/api/ai/transcribe', form);
  },
};
