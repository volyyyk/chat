import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = new URL('.', import.meta.url);
const read = (relative) => fs.readFileSync(new URL(relative, here), 'utf8');

test('mobile file URLs never contain bearer tokens', () => {
  const service = read('./fileService.js');
  assert.match(service, /\/api\/files\/.*\/download/);
  assert.doesNotMatch(service, /\?token=/);
  assert.match(service, /Authorization.*Bearer/);
});

test('native file downloads send Authorization as a request header', () => {
  const screen = read('../screens/PatientFilesScreen.js');
  assert.match(screen, /downloadAsync\(url, target, \{ headers: \{ Authorization: 'Bearer ' \+ token \} \}\)/);
});
