'use strict';

jest.mock('../src/models', () => {
  const state = { record: null };
  const DataTransfer = {
    findOne: jest.fn(async () => state.record),
    update: jest.fn(async () => {}),
  };
  return {
    __state: state,
    DataTransfer,
    User: {},
    Patient: {},
    sequelize: {},
  };
});

const crypto = require('crypto');
const models = require('../src/models');
const GuestController = require('../src/controllers/guestController');

function makeRecord(overrides = {}) {
  const record = {
    token: 'a'.repeat(64),
    userId: 'user-1',
    expiresAt: new Date(Date.now() + 60_000),
    consumedAt: null,
    payload: null,
    chunks: null,
    totalChunks: null,
    payloadSha512: null,
    manifest: null,
    ...overrides,
  };
  record.update = jest.fn(async (patch) => Object.assign(record, patch));
  return record;
}

function call(handler, req) {
  return new Promise((resolve) => {
    const res = {
      status: jest.fn(() => res),
      json: jest.fn((body) => resolve({ body })),
    };
    handler(req, res, (error) => resolve({ error }));
  });
}

describe('resumable encrypted device transfer', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    models.__state.record = makeRecord();
  });

  test('chunks are idempotent, conflicting rewrite is rejected and status resumes', async () => {
    const token = models.__state.record.token;
    const req = (body, params = { token }) => ({ params, body, user: { id: 'user-1' } });

    const first = await call(GuestController.transferChunk, req({ index: 0, totalChunks: 2, data: 'QUJD' }));
    expect(first.body).toMatchObject({ ok: true, complete: false, received: [0] });

    const repeat = await call(GuestController.transferChunk, req({ index: 0, totalChunks: 2, data: 'QUJD' }));
    expect(repeat.body).toMatchObject({ ok: true, received: [0] });

    const conflict = await call(GuestController.transferChunk, req({ index: 0, totalChunks: 2, data: 'WFla' }));
    expect(conflict.error).toMatchObject({ code: 'TRANSFER_CHUNK_CONFLICT', statusCode: 409 });

    const status = await call(GuestController.transferStatus, { params: { token }, user: { id: 'user-1' } });
    expect(status.body).toMatchObject({ totalChunks: 2, received: [0], complete: false, finalized: false });

    const second = await call(GuestController.transferChunk, req({ index: 1, totalChunks: 2, data: 'REVG' }));
    expect(second.body).toMatchObject({ ok: true, complete: true, received: [0, 1] });
  });

  test('finalize verifies SHA-512 and stores only count-only manifest', async () => {
    const token = models.__state.record.token;
    const parts = [Buffer.from('hello '), Buffer.from('loomed')];
    const payload = Buffer.concat(parts);
    const sha512 = crypto.createHash('sha512').update(payload).digest('hex');

    await call(GuestController.transferChunk, {
      params: { token }, user: { id: 'user-1' },
      body: { index: 0, totalChunks: 2, data: parts[0].toString('base64') },
    });
    await call(GuestController.transferChunk, {
      params: { token }, user: { id: 'user-1' },
      body: { index: 1, totalChunks: 2, data: parts[1].toString('base64') },
    });

    const bad = await call(GuestController.transferFinalize, {
      params: { token }, user: { id: 'user-1' },
      body: { sha512: '0'.repeat(128), totalBytes: payload.length, manifest: { chats: 1 } },
    });
    expect(bad.error).toMatchObject({ code: 'TRANSFER_INTEGRITY_ERROR', statusCode: 400 });

    const ok = await call(GuestController.transferFinalize, {
      params: { token }, user: { id: 'user-1' },
      body: {
        sha512,
        totalBytes: payload.length,
        manifest: { chats: 2, messages: 10, files: 1, secretKey: 'leak', chatsRaw: 'content' },
      },
    });
    expect(ok.body).toMatchObject({ ok: true, sha512, totalBytes: payload.length });
    expect(ok.body.manifest).toEqual({
      chats: 2, messages: 10, files: 1, fileBytes: 0, settings: 0,
      skippedFiles: 0, unavailableFiles: 0, leftOnOldDevice: 0, impossibleToRestore: 0,
    });
    expect(models.__state.record.payload).toBe(payload.toString('base64'));
    expect(models.__state.record.payloadSha512).toBe(sha512);
    expect(JSON.parse(models.__state.record.manifest)).not.toHaveProperty('secretKey');
  });

  test('finalize refuses incomplete upload and foreign token', async () => {
    const token = models.__state.record.token;
    const incomplete = await call(GuestController.transferFinalize, {
      params: { token }, user: { id: 'user-1' },
      body: { sha512: 'a'.repeat(128), totalBytes: 3 },
    });
    expect(incomplete.error).toMatchObject({ code: 'TRANSFER_NOT_READY' });

    const foreign = await call(GuestController.transferStatus, {
      params: { token }, user: { id: 'other-user' },
    });
    expect(foreign.error).toMatchObject({ code: 'NOT_FOUND' });
  });
});
