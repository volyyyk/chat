/**
 * Контракт мобильного клиента журнала согласий (/api/consents).
 * Запуск: node --test src/services/consentClient.test.mjs
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildConsentPayload, createConsentClient, CONSENT_VERSION } = require('./consentClient.js');

test('buildConsentPayload проверяет тип, источник и обрезает поля', () => {
  assert.deepEqual(
    buildConsentPayload({ type: 'personal_data', fullName: '  Иванов Иван  ' }),
    { type: 'personal_data', version: CONSENT_VERSION, source: 'mobile', fullName: 'Иванов Иван' }
  );
  assert.deepEqual(
    buildConsentPayload({ type: 'ai_processing', version: ' v' + '2'.repeat(40), source: 'android' }),
    { type: 'ai_processing', version: ('v' + '2'.repeat(40)).slice(0, 32), source: 'android' }
  );
  assert.throws(() => buildConsentPayload({ type: 'marketing' }), /Неизвестный тип/);
  assert.throws(() => buildConsentPayload({ type: 'telemedicine', source: 'fax' }), /Неизвестный источник/);
  assert.throws(() => buildConsentPayload({ type: 'telemedicine', version: '   ' }), /версию/);
});

test('grant/list/withdraw ходят на /api/consents с bearer-токеном', async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    if (options.method === 'GET') {
      return { ok: true, status: 200, json: async () => ({ success: true, data: [{ id: 'c1', type: 'personal_data' }] }) };
    }
    if (url.endsWith('/withdraw')) {
      return { ok: true, status: 200, json: async () => ({ success: true, data: { id: 'c1', withdrawnAt: '2026-12-29T10:00:00Z' } }) };
    }
    return { ok: true, status: 201, json: async () => ({ success: true, data: { id: 'c1' } }) };
  };
  const client = createConsentClient({ baseUrl: 'https://api.test/', token: 'tkn', fetchImpl });

  await client.grant({ type: 'telemedicine' });
  const list = await client.list();
  await client.withdraw('c1');

  assert.equal(calls[0].url, 'https://api.test/api/consents');
  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.headers.Authorization, 'Bearer tkn');
  assert.deepEqual(JSON.parse(calls[0].options.body), {
    type: 'telemedicine', version: CONSENT_VERSION, source: 'mobile',
  });
  assert.equal(calls[1].options.method, 'GET');
  assert.equal(list.length, 1);
  assert.equal(calls[2].url, 'https://api.test/api/consents/c1/withdraw');
});

test('ошибка сервера пробрасывается со статусом и кодом', async () => {
  const fetchImpl = async () => ({
    ok: false,
    status: 400,
    json: async () => ({ message: 'Согласие уже отозвано', code: 'ALREADY_WITHDRAWN' }),
  });
  const client = createConsentClient({ baseUrl: 'https://api.test', token: 'tkn', fetchImpl });
  await assert.rejects(
    () => client.withdraw('c1'),
    (err) => err.status === 400 && err.code === 'ALREADY_WITHDRAWN'
  );
});
