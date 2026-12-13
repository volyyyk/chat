'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { validate, validateMultiple } = require('../src/middleware/validation');

function invalidSchema() {
  return {
    validate: () => ({
      error: {
        details: [{ path: ['description'], message: '"description" is required', type: 'any.required' }],
      },
      value: undefined,
    }),
  };
}

async function expectRejectedUploadRemoved(runValidation) {
  const filePath = path.join(os.tmpdir(), `medchat-upload-${randomUUID()}.tmp`);
  fs.writeFileSync(filePath, 'synthetic upload');
  const req = {
    body: {},
    headers: {},
    file: { path: filePath },
    files: [],
  };
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
  const next = jest.fn();

  runValidation(req, res, next);
  await new Promise((resolve) => setImmediate(resolve));

  expect(res.status).toHaveBeenCalledWith(400);
  expect(next).not.toHaveBeenCalled();
  expect(fs.existsSync(filePath)).toBe(false);
}

describe('temporary upload cleanup on validation errors', () => {
  test('single-source validation removes Multer temp file', async () => {
    await expectRejectedUploadRemoved((req, res, next) => {
      validate(invalidSchema())(req, res, next);
    });
  });

  test('multi-source validation removes Multer temp file', async () => {
    await expectRejectedUploadRemoved((req, res, next) => {
      validateMultiple({ body: invalidSchema() })(req, res, next);
    });
  });

  test('removes the temp file before the 400 response is sent', () => {
    const filePath = path.join(os.tmpdir(), `medchat-upload-${randomUUID()}.tmp`);
    fs.writeFileSync(filePath, 'synthetic upload');
    const pendingAtResponse = [];
    const res = { json: jest.fn() };
    res.status = jest.fn(() => {
      pendingAtResponse.push(fs.existsSync(filePath));
      return res;
    });
    const req = { body: {}, headers: {}, file: { path: filePath }, files: [] };

    validate(invalidSchema())(req, res, jest.fn());

    expect(res.status).toHaveBeenCalledWith(400);
    expect(pendingAtResponse).toEqual([false]);
    expect(fs.existsSync(filePath)).toBe(false);
  });
});
