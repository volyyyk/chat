'use strict';

process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'chunked-file-test-secret';

jest.mock('../src/utils/logger', () => ({
  error: jest.fn(),
  warn: jest.fn(),
  info: jest.fn(),
}));

const mockChunkStore = new Map();
jest.mock('../src/config/minio', () => ({
  minioClient: {
    putObject: jest.fn(async ({ Bucket, Key, Body }) => {
      mockChunkStore.set(`${Bucket}/${Key}`, Buffer.from(Body));
      return {};
    }),
    getObject: jest.fn(({ Bucket, Key }, callback) => {
      const value = mockChunkStore.get(`${Bucket}/${Key}`);
      if (!value) {
        callback(Object.assign(new Error('NotFound'), { name: 'NotFound' }));
        return;
      }
      callback(null, require('node:stream').Readable.from([value]));
    }),
    removeObject: jest.fn(async (bucket, key) => {
      if (typeof bucket === 'object') {
        mockChunkStore.delete(`${bucket.Bucket}/${bucket.Key}`);
      } else {
        mockChunkStore.delete(`${bucket}/${key}`);
      }
    }),
    listObjects: jest.fn(async (Bucket, Prefix) => [...mockChunkStore.keys()]
      .filter((fullKey) => fullKey.startsWith(`${Bucket}/${Prefix}`))
      .map((fullKey) => ({ Key: fullKey.slice(Bucket.length + 1), Size: mockChunkStore.get(fullKey).length }))),
  },
  bucketName: 'test-bucket',
  FILE_TYPES: {},
}));

jest.mock('../src/models', () => ({
  Chat: { findByPk: jest.fn(), findAll: jest.fn() },
  ChatParticipant: { findOne: jest.fn(), findAll: jest.fn() },
  File: { findByPk: jest.fn(), create: jest.fn() },
  User: { findByPk: jest.fn() },
  Patient: { findOne: jest.fn(), findByPk: jest.fn() },
  Doctor: { findByPk: jest.fn() },
  Sequelize: { Op: { or: 'or', and: 'and' } },
}));

const request = require('supertest');
const express = require('express');
const models = require('../src/models');
const FileController = require('../src/controllers/fileController');
const { minioClient } = require('../src/config/minio');
const { notFound, errorHandler } = require('../src/middleware/errorHandler');
const chunkedFileService = require('../src/services/chunkedFileService');

let currentUser = null;
const app = express();
app.use(express.json());
app.use((req, res, next) => { req.user = currentUser; next(); });
app.post('/api/files/chunked', (req, res, next) => FileController.initChunkedUpload(req, res, next));
app.put(
  '/api/files/:id/chunks/:index',
  express.raw({ type: 'application/octet-stream', limit: 1024 * 1024 + 16 }),
  (req, res, next) => FileController.uploadChunk(req, res, next)
);
app.post('/api/files/:id/chunks/complete', (req, res, next) => FileController.completeChunkedUpload(req, res, next));
app.get('/api/files/:id/chunks', (req, res, next) => FileController.listChunks(req, res, next));
app.get('/api/files/:id/chunks/:index', (req, res, next) => FileController.downloadChunk(req, res, next));
app.use(notFound);
app.use(errorHandler);

const doctorUser = { id: 'user-doc', role: 'doctor', doctorId: 'doc-1', patientId: null, jurisdiction: 'ru' };
const patientUser = { id: 'user-pat', role: 'patient', patientId: 'pat-1', doctorId: null, jurisdiction: 'ru' };
const strangerUser = { id: 'user-other', role: 'patient', patientId: 'pat-2', doctorId: null, jurisdiction: 'ru' };
const chat = { id: 'chat-1', doctorId: 'doc-1', patientId: 'pat-1', clinicId: null };

function makeManifest(plainSize, chunkSize = 1000) {
  return {
    v: 2,
    chunkSize,
    totalChunks: Math.ceil(plainSize / chunkSize),
    plainSize,
    wrappedKeys: [{ keyId: 'key-1', alg: 'x25519-box', wrappedKey: 'opaque-wrapped-key' }],
  };
}

function makeFileRecord(overrides = {}) {
  const record = {
    id: 'file-1',
    filename: 'enc.mcf2',
    originalFilename: 'record.pdf',
    storagePath: 'user-doc/enc.mcf2',
    storageBucket: 'test-bucket',
    ownerType: 'doctor',
    ownerId: 'doc-1',
    uploaderId: 'user-doc',
    chatId: 'chat-1',
    visibility: 'shared',
    status: 'uploading',
    metadata: { chunked: makeManifest(2500, 1000), originalMimeType: 'application/octet-stream' },
    deleteAt: null,
    downloadCount: 0,
    ...overrides,
  };
  record.update = jest.fn(async (patch) => {
    Object.assign(record, patch);
    return record;
  });
  return record;
}

const originalE2E = process.env.E2E_REQUIRED;

beforeEach(() => {
  process.env.E2E_REQUIRED = 'false';
  mockChunkStore.clear();
  jest.clearAllMocks();
  currentUser = doctorUser;
  models.Chat.findByPk.mockResolvedValue(chat);
  models.ChatParticipant.findOne.mockResolvedValue(null);
});

afterAll(() => {
  if (originalE2E === undefined) delete process.env.E2E_REQUIRED;
  else process.env.E2E_REQUIRED = originalE2E;
});

describe('chunkedFileService manifest rules', () => {
  test('canonical manifest round-trips and expected chunk lengths include the AEAD tag', () => {
    const manifest = makeManifest(2500, 1000);
    expect(chunkedFileService.normalizeChunkManifest(manifest)).toMatchObject({
      v: 2, chunkSize: 1000, totalChunks: 3, plainSize: 2500,
    });
    expect(chunkedFileService.expectedChunkLen(manifest, 0)).toBe(1016);
    expect(chunkedFileService.expectedChunkLen(manifest, 1)).toBe(1016);
    expect(chunkedFileService.expectedChunkLen(manifest, 2)).toBe(516);
    expect(chunkedFileService.totalCipherSize(manifest)).toBe(2548);
    expect(chunkedFileService.downloadPlan(3, [2, 0])).toEqual({ complete: false, missing: [1] });
    expect(chunkedFileService.downloadPlan(3, [0, 1, 2])).toEqual({ complete: true, missing: [] });
  });

  test.each([
    ['version', (m) => ({ ...m, v: 1 })],
    ['chunkSize', (m) => ({ ...m, chunkSize: 2 * 1024 * 1024 })],
    ['totalChunks mismatch', (m) => ({ ...m, totalChunks: 4 })],
    ['wrappedKeys empty', (m) => ({ ...m, wrappedKeys: [] })],
    ['plainSize zero', (m) => ({ ...m, plainSize: 0, totalChunks: 0 })],
  ])('rejects malformed manifest: %s', (_label, mutate) => {
    const manifest = mutate(makeManifest(2500, 1000));
    expect(() => chunkedFileService.validateChunkManifest(manifest)).toThrow();
  });
});

describe('MCF2 chunked upload API', () => {
  test('init stores the normalized manifest and never plaintext, with status uploading', async () => {
    models.File.create.mockImplementation(async (values) => ({ id: 'file-1', status: values.status, ...values }));
    const res = await request(app)
      .post('/api/files/chunked')
      .send({
        chatId: 'chat-1',
        originalFilename: 'record.pdf',
        mimeType: 'application/pdf',
        autoDelete: true,
        deleteAfterDays: 3,
        manifest: makeManifest(2500, 1000),
      });
    expect(res.status).toBe(201);
    expect(res.body).toEqual(expect.objectContaining({
      id: 'file-1',
      status: 'uploading',
      cipherSize: 2548,
      uploadedChunks: [],
    }));
    const created = models.File.create.mock.calls[0][0];
    expect(created.status).toBe('uploading');
    expect(created.isEncrypted).toBe(true);
    expect(created.size).toBe(2548);
    expect(created.metadata.chunked).toMatchObject({ v: 2, chunkSize: 1000, totalChunks: 3, plainSize: 2500 });
    expect(created.metadata.originalMimeType).toBe('application/pdf');
    expect(created.metadata.chunked.plaintext).toBeUndefined();
  });

  test('init preserves epk of x25519-box wrapped keys in the stored manifest', async () => {
    models.File.create.mockImplementation(async (values) => ({ id: 'file-1', status: values.status, ...values }));
    const res = await request(app)
      .post('/api/files/chunked')
      .send({
        chatId: 'chat-1',
        originalFilename: 'record.pdf',
        mimeType: 'application/pdf',
        manifest: {
          ...makeManifest(1000, 1000),
          wrappedKeys: [{ keyId: 'device-1', alg: 'x25519-box', epk: 'ZXBr', wrappedKey: 'd3JhcA==' }],
        },
      });
    expect(res.status).toBe(201);
    expect(res.body.manifest.wrappedKeys[0]).toEqual({
      keyId: 'device-1',
      alg: 'x25519-box',
      epk: 'ZXBr',
      wrappedKey: 'd3JhcA==',
    });
  });

  test('init rejects a non-canonical manifest and a non-participant chat', async () => {
    const bad = await request(app)
      .post('/api/files/chunked')
      .send({
        chatId: 'chat-1',
        originalFilename: 'record.pdf',
        mimeType: 'application/pdf',
        manifest: { ...makeManifest(2500, 1000), totalChunks: 4 },
      });
    expect(bad.status).toBe(400);
    expect(models.File.create).not.toHaveBeenCalled();

    currentUser = strangerUser;
    const denied = await request(app)
      .post('/api/files/chunked')
      .send({
        chatId: 'chat-1',
        originalFilename: 'record.pdf',
        mimeType: 'application/pdf',
        manifest: makeManifest(2500, 1000),
      });
    expect(denied.status).toBe(403);
    expect(models.File.create).not.toHaveBeenCalled();
  });

  test('E2E mode rejects public visibility for chunked uploads', async () => {
    process.env.E2E_REQUIRED = 'true';
    const res = await request(app)
      .post('/api/files/chunked')
      .send({
        chatId: 'chat-1',
        visibility: 'public',
        originalFilename: 'record.pdf',
        mimeType: 'application/pdf',
        manifest: makeManifest(2500, 1000),
      });
    expect(res.status).toBe(400);
    expect(res.body.error?.code || res.body.code).toBe('PUBLIC_FILE_VISIBILITY_DISABLED');
  });

  test('upload, resume, complete and download round-trip across three chunks', async () => {
    const record = makeFileRecord();
    models.File.findByPk.mockResolvedValue(record);
    const chunks = [Buffer.alloc(1016, 1), Buffer.alloc(1016, 2), Buffer.alloc(516, 3)];

    // Out-of-order upload, then resume: chunk 1 missing.
    await request(app).put('/api/files/file-1/chunks/2').set('Content-Type', 'application/octet-stream').send(chunks[2]).expect(200);
    await request(app).put('/api/files/file-1/chunks/0').set('Content-Type', 'application/octet-stream').send(chunks[0]).expect(200);

    const list = await request(app).get('/api/files/file-1/chunks').expect(200);
    expect(list.body.chunks).toEqual([0, 2]);
    expect(list.body.missing).toEqual([1]);
    expect(list.body.complete).toBe(false);

    const incomplete = await request(app).post('/api/files/file-1/chunks/complete').expect(409);
    expect(incomplete.body).toEqual({ id: 'file-1', complete: false, missing: [1] });
    expect(record.status).toBe('uploading');

    await request(app).put('/api/files/file-1/chunks/1').set('Content-Type', 'application/octet-stream').send(chunks[1]).expect(200);
    const complete = await request(app).post('/api/files/file-1/chunks/complete').expect(200);
    expect(complete.body).toEqual({ id: 'file-1', complete: true, chunks: 3 });
    expect(record.status).toBe('active');

    const downloaded = await request(app).get('/api/files/file-1/chunks/1').expect(200);
    expect(downloaded.headers['content-type']).toMatch(/application\/octet-stream/);
    expect(downloaded.headers['x-loomed-chunk-index']).toBe('1');
    expect(Buffer.compare(downloaded.body, chunks[1])).toBe(0);

    // Participants can fetch chunks of an active shared file; strangers cannot.
    currentUser = patientUser;
    await request(app).get('/api/files/file-1/chunks/2').expect(200);
    currentUser = strangerUser;
    const stranger = await request(app).get('/api/files/file-1/chunks/2');
    expect(stranger.status).toBe(403);

    // The stored object stays opaque ciphertext: same bytes were uploaded.
    expect(mockChunkStore.get('test-bucket/user-doc/enc.mcf2.chunks/000001')).toEqual(chunks[1]);
  });

  test('upload rejects wrong chunk length, out-of-range index and non-owners', async () => {
    const record = makeFileRecord();
    models.File.findByPk.mockResolvedValue(record);

    const wrongLength = await request(app)
      .put('/api/files/file-1/chunks/0')
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.alloc(1000, 1));
    expect(wrongLength.status).toBe(400);
    expect(wrongLength.body.error?.code || wrongLength.body.code).toBe('CHUNK_LENGTH_MISMATCH');

    const outOfRange = await request(app)
      .put('/api/files/file-1/chunks/9')
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.alloc(516, 1));
    expect(outOfRange.status).toBe(400);

    currentUser = patientUser;
    const notOwner = await request(app)
      .put('/api/files/file-1/chunks/0')
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.alloc(1016, 1));
    expect(notOwner.status).toBe(403);
    expect(minioClient.putObject).not.toHaveBeenCalled();
  });

  test('non-participants cannot list chunks of an in-progress upload and non-chunked files are rejected', async () => {
    const record = makeFileRecord();
    models.File.findByPk.mockResolvedValueOnce(record);
    currentUser = patientUser;
    const hidden = await request(app).get('/api/files/file-1/chunks');
    expect(hidden.status).toBe(404);

    models.File.findByPk.mockResolvedValueOnce(makeFileRecord({
      metadata: {},
      status: 'active',
    }));
    currentUser = doctorUser;
    const notChunked = await request(app).get('/api/files/file-1/chunks');
    expect(notChunked.status).toBe(400);
    expect(notChunked.body.error?.code || notChunked.body.code).toBe('NOT_CHUNKED_FILE');
  });

  test('removeChunkObjects deletes every stored chunk for a file', async () => {
    const record = makeFileRecord();
    models.File.findByPk.mockResolvedValue(record);
    await request(app).put('/api/files/file-1/chunks/0').set('Content-Type', 'application/octet-stream').send(Buffer.alloc(1016, 1)).expect(200);
    await request(app).put('/api/files/file-1/chunks/1').set('Content-Type', 'application/octet-stream').send(Buffer.alloc(1016, 2)).expect(200);
    expect(mockChunkStore.size).toBe(2);
    const removed = await chunkedFileService.removeChunkObjects(minioClient, 'test-bucket', record.storagePath);
    expect(removed).toBe(2);
    expect(mockChunkStore.size).toBe(0);
  });

  test('relay purge removes the chunk objects together with the file row', async () => {
    const relayService = require('../src/services/relayService');
    const record = makeFileRecord({
      destroy: jest.fn(async () => {}),
    });
    models.File.findByPk.mockResolvedValue(record);
    await request(app).put('/api/files/file-1/chunks/0').set('Content-Type', 'application/octet-stream').send(Buffer.alloc(1016, 1)).expect(200);
    await request(app).put('/api/files/file-1/chunks/1').set('Content-Type', 'application/octet-stream').send(Buffer.alloc(1016, 2)).expect(200);
    record.status = 'active';
    mockChunkStore.set('test-bucket/user-doc/enc.mcf2', Buffer.alloc(10));
    expect(mockChunkStore.size).toBe(3);

    const purged = await relayService.purgeFile('file-1');

    expect(purged).toBe(true);
    expect(record.destroy).toHaveBeenCalledTimes(1);
    expect(mockChunkStore.size).toBe(0);
  });
});
