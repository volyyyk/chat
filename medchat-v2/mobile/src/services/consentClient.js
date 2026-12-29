/**
 * Клиент журнала согласий (/api/consents, 152-ФЗ): запись согласия с
 * версией документа и источником, список своих согласий и отзыв.
 * baseUrl передаёт вызывающий экран (config.API_BASE_URL), чтобы модуль
 * оставался чистым и тестируемым без React Native.
 */

export const CONSENT_TYPES = [
  'personal_data',
  'medical_intervention',
  'telemedicine',
  'ai_processing',
];
export const CONSENT_SOURCES = ['web', 'mobile', 'desktop', 'android', 'guest'];
export const CONSENT_VERSION = '1.0';

export const buildConsentPayload = ({ type, version = CONSENT_VERSION, fullName, source = 'mobile' }) => {
  if (!CONSENT_TYPES.includes(type)) throw new Error('Неизвестный тип согласия');
  if (!CONSENT_SOURCES.includes(source)) throw new Error('Неизвестный источник согласия');
  const trimmedVersion = String(version || '').trim().slice(0, 32);
  if (!trimmedVersion) throw new Error('Укажите версию документа согласия');
  const payload = { type, version: trimmedVersion, source };
  const name = String(fullName || '').trim().slice(0, 200);
  if (name) payload.fullName = name;
  return payload;
};

export const createConsentClient = ({ baseUrl, token, fetchImpl = fetch }) => {
  if (!baseUrl) throw new Error('Не указан адрес сервера');
  const request = async (method, path, body) => {
    const headers = { Accept: 'application/json' };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = 'Bearer ' + token;
    let response;
    try {
      response = await fetchImpl(String(baseUrl).replace(/\/+$/, '') + path, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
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
    return data.data;
  };
  return {
    grant: (payload) => request('POST', '/api/consents', buildConsentPayload(payload)),
    list: () => request('GET', '/api/consents'),
    withdraw: (id) => request('POST', `/api/consents/${encodeURIComponent(id)}/withdraw`),
  };
};
