import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const source = fs.readFileSync(path.resolve(here, '../src/services/e2eCrypto.js'), 'utf8');
const functionBody = (name, nextName) => {
  const start = source.indexOf(`async function ${name}`);
  const end = source.indexOf(`async function ${nextName}`, start + 1);
  assert.notEqual(start, -1, `${name} must exist`);
  return source.slice(start, end === -1 ? source.length : end);
};

test('existing encrypted identity requires its original wrapping key', () => {
  const body = functionBody('getLocalKeyPair', 'migrateLegacyKey');
  assert.match(body, /getOrCreateWrappingKey\(\{\s*mustExist:\s*true\s*\}\)/);
  assert.match(body, /await unwrapKey\(wrappingKey, stored\.wrappedSecretKey\)/);
  assert.match(body, /secretKeyBytes\.length !== nacl\.box\.secretKeyLength/);
  assert.doesNotMatch(body, /catch\s*\([^)]*\)\s*\{[\s\S]*?return null/);
});

test('missing or damaged wrapping keys never get silently regenerated', () => {
  const start = source.indexOf('async function getOrCreateWrappingKey');
  const end = source.indexOf('async function wrapKey', start);
  const body = source.slice(start, end);
  assert.match(body, /if \(mustExist\)/);
  assert.match(body, /Ключ защиты E2E-хранилища отсутствует/);
  assert.match(body, /Ключ защиты E2E-хранилища повреждён/);
  assert.doesNotMatch(body, /will regenerate|Corrupted, will regenerate/);
});

test('keypair generation happens only after existing identity lookup succeeds', () => {
  const start = source.indexOf('async function getOrCreateKeyPair');
  const end = source.indexOf('function randomKeyId', start);
  const body = source.slice(start, end);
  assert.ok(body.indexOf('await getLocalKeyPair(userId)') < body.indexOf('nacl.box.keyPair()'));
});

test('legacy key is removed only after encrypted migration succeeds', () => {
  const body = functionBody('getLocalKeyPair', 'migrateLegacyKey');
  assert.ok(body.indexOf('await migrateLegacyKey(userId, parsed)') < body.indexOf('localStorage.removeItem'));
});
