/**
 * Mobile MLS service glue test: device id, authorized relay request adapter
 * (error code preserved for resync), engine-unavailable fail-closed path.
 * Protocol behaviour itself is covered by mlsClient.test.mjs on real wasm.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import mlsClient from './mlsClient.js';
import { createMlsRequest, createMlsService, ensureMlsDeviceId, MLS_DEVICE_ID_KEY } from './mlsService.js';

const { base64ToBytes, utf8Decode } = mlsClient;

function memoryStore() {
  const map = new Map();
  return {
    async get(k) {
      return map.has(k) ? map.get(k) : null;
    },
    async set(k, v) {
      map.set(k, v);
    },
  };
}

test('ensureMlsDeviceId creates one base64 id and reuses it', async () => {
  const store = memoryStore();
  const first = await ensureMlsDeviceId(store, () => '11111111-2222-4333-8444-555555555555');
  const second = await ensureMlsDeviceId(store, () => 'other');
  assert.equal(first, second);
  assert.equal(await store.get(MLS_DEVICE_ID_KEY), first);
  assert.match(first, /^[A-Za-z0-9+/]+=*$/);
  assert.equal(utf8Decode(base64ToBytes(first)), '11111111-2222-4333-8444-555555555555');
});

test('createMlsRequest sends bearer token and keeps server error code', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith('/fail')) {
      return { ok: false, status: 409, async json() { return { success: false, code: 'EPOCH_MISMATCH', message: 'stale epoch' }; } };
    }
    return { ok: true, status: 200, async json() { return { success: true, data: { ok: 1 } }; } };
  };
  const request = createMlsRequest({ token: 't0ken', baseUrl: 'https://api.example.test', fetchImpl });
  const ok = await request('/api/mls/groups', { method: 'POST', body: { chatId: 'c1' } });
  assert.deepEqual(ok, { success: true, data: { ok: 1 } });
  assert.equal(calls[0].init.headers.Authorization, 'Bearer t0ken');
  assert.equal(calls[0].init.body, JSON.stringify({ chatId: 'c1' }));

  await assert.rejects(request('/fail'), (err) => {
    assert.equal(err.status, 409);
    assert.equal(err.code, 'EPOCH_MISMATCH');
    return true;
  });
});

test('createMlsService fails closed without native MLS engine', () => {
  assert.throws(
    () => createMlsService({ medcore: {}, request: () => {}, store: memoryStore(), userId: 'u1', deviceId: 'ZDI=' }),
    (err) => err.code === 'MLS_ENGINE_UNAVAILABLE',
  );
});
