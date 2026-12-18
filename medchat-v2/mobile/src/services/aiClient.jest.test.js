/**
 * Мобильный клиент /api/ai: выжимка переписки (только с согласием),
 * черновик рецепта и расшифровка аудио.
 */

jest.mock('../config/config', () => ({
  __esModule: true,
  API_BASE_URL: 'https://api.test',
}));

const { aiClient, mapSummaryMessages, buildDraftPayload } = require('./aiClient');

describe('aiClient на мобильном', () => {
  const originalFormData = global.FormData;

  afterEach(() => {
    delete global.fetch;
    if (originalFormData === undefined) delete global.FormData;
    else global.FormData = originalFormData;
  });

  test('mapSummaryMessages нормализует роли, обрезает пустые и длинные тексты', () => {
    const long = 'a'.repeat(5000);
    const mapped = mapSummaryMessages([
      { sender: 'doctor', text: '  Здравствуйте,   как самочувствие?  ' },
      { sender: 'unknown', text: 'Ответ пациента' },
      { sender: 'system', text: '   ' },
      { sender: 'patient', content: long },
    ]);
    expect(mapped).toHaveLength(3);
    expect(mapped[0]).toEqual({ role: 'doctor', text: 'Здравствуйте, как самочувствие?' });
    expect(mapped[1]).toEqual({ role: 'patient', text: 'Ответ пациента' });
    expect(mapped[2]).toEqual({ role: 'patient', text: 'a'.repeat(4000) });
  });

  test('buildDraftPayload обрезает текст до 12000 и передаёт только объектный контекст', () => {
    expect(buildDraftPayload({ text: '  ' + 'x'.repeat(13000), patientContext: 'str' }))
      .toEqual({ text: 'x'.repeat(12000) });
    expect(buildDraftPayload({ text: 'жалобы', patientContext: { age: 34 } }))
      .toEqual({ text: 'жалобы', patientContext: { age: 34 } });
  });

  test('chatSummary шлёт POST /api/ai/chat-summary с токеном, согласием и сообщениями', async () => {
    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({ success: true, data: { summary: 'Краткая выжимка' } }),
    }));

    const res = await aiClient.chatSummary('tok-m', {
      messages: [{ sender: 'patient', text: 'Болит голова' }],
      chatId: '11111111-1111-4111-8111-111111111111',
      consent: true,
    });

    expect(global.fetch).toHaveBeenCalledWith(
      'https://api.test/api/ai/chat-summary',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({
          Authorization: 'Bearer tok-m',
          'Content-Type': 'application/json',
        }),
      })
    );
    const body = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(body).toEqual({
      messages: [{ role: 'patient', text: 'Болит голова' }],
      locale: 'ru',
      consent: true,
      chatId: '11111111-1111-4111-8111-111111111111',
    });
    expect(res.data.summary).toBe('Краткая выжимка');
  });

  test('chatSummary не передаёт chatId, если его нет, и отправляет locale=en', async () => {
    global.fetch = jest.fn(async () => ({ ok: true, json: async () => ({ success: true }) }));
    await aiClient.chatSummary('t', { messages: [{ sender: 'doctor', text: 'hi' }], locale: 'en', consent: true });
    const body = JSON.parse(global.fetch.mock.calls[0][1].body);
    expect(body.chatId).toBeUndefined();
    expect(body.locale).toBe('en');
  });

  test('prescriptionDraft шлёт POST /api/ai/prescription-draft с текстом', async () => {
    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({ success: true, data: { draft: { chiefComplaint: 'Кашель' } } }),
    }));
    const res = await aiClient.prescriptionDraft('tok-d', { text: '  Пациент кашляет 3 дня  ' });
    expect(global.fetch).toHaveBeenCalledWith(
      'https://api.test/api/ai/prescription-draft',
      expect.objectContaining({ method: 'POST' })
    );
    expect(JSON.parse(global.fetch.mock.calls[0][1].body)).toEqual({ text: 'Пациент кашляет 3 дня' });
    expect(res.data.draft.chiefComplaint).toBe('Кашель');
  });

  test('transcribe отправляет multipart-поле audio и language без ручного Content-Type', async () => {
    const appended = [];
    global.FormData = class FakeFormData {
      append(name, value) {
        appended.push([name, value]);
      }
    };
    global.fetch = jest.fn(async () => ({
      ok: true,
      json: async () => ({ success: true, data: { text: 'Голосовое сообщение', language: 'ru' } }),
    }));

    const res = await aiClient.transcribe('tok-t', { uri: 'file:///voice.m4a', name: 'voice.m4a', type: 'audio/m4a' });

    expect(global.fetch).toHaveBeenCalledWith(
      'https://api.test/api/ai/transcribe',
      expect.objectContaining({ method: 'POST' })
    );
    const [, options] = global.fetch.mock.calls[0];
    expect(options.headers.Authorization).toBe('Bearer tok-t');
    expect(options.headers['Content-Type']).toBeUndefined();
    expect(options.body).toBeInstanceOf(global.FormData);
    expect(appended[0][0]).toBe('audio');
    expect(appended[0][1]).toEqual({ uri: 'file:///voice.m4a', name: 'voice.m4a', type: 'audio/m4a' });
    expect(appended[1]).toEqual(['language', 'ru']);
    expect(res.data.text).toBe('Голосовое сообщение');
  });

  test('ошибка сервера превращается в Error с сообщением и статусом', async () => {
    global.fetch = jest.fn(async () => ({
      ok: false,
      status: 403,
      json: async () => ({ message: 'Требуется согласие', code: 'FORBIDDEN' }),
    }));
    await expect(aiClient.chatSummary('t', { messages: [], consent: false }))
      .rejects.toMatchObject({ message: 'Требуется согласие', status: 403, code: 'FORBIDDEN' });
  });

  test('сетевая ошибка даёт понятное сообщение', async () => {
    global.fetch = jest.fn(async () => {
      throw new Error('ECONNREFUSED');
    });
    await expect(aiClient.chatSummary('t', { messages: [{ sender: 'patient', text: 'x' }], consent: true }))
      .rejects.toThrow('Сервер недоступен. Проверьте подключение.');
  });
});
