import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';

const here = new URL('.', import.meta.url);
const read = (relative) => fs.readFileSync(new URL(relative, here), 'utf8');

test('mobile runtime config parses as valid JavaScript', () => {
  const configPath = new URL('../config/config.js', here);
  const result = spawnSync(process.execPath, ['--check', configPath.pathname], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr || result.stdout || 'config.js syntax check failed');
});

test('mobile file URLs never contain bearer tokens', () => {
  const service = read('./fileService.js');
  assert.match(service, /\/api\/files\/.*\/download/);
  assert.doesNotMatch(service, /\?token=/);
});

test('mobile release builds can target the deployed API without source edits', () => {
  const config = read('../config/config.js');
  assert.ok(config.includes('process.env.EXPO_PUBLIC_API_URL'));
  assert.ok(config.includes('process.env.EXPO_PUBLIC_WS_URL'));
  assert.ok(config.includes("process.env.EXPO_PUBLIC_TEST_BALANCE_ENABLED === 'true'"));
});

test('backup UI only exposes implemented cloud backup actions', () => {
  const screen = read('../screens/BackupScreen.js');
  const service = read('./backupService.js');
  // The server writes backups with authenticated encryption (AES-256-GCM), so
  // the screen must not advertise a different cipher.
  assert.ok(screen.includes('AES-256-GCM'));
  assert.ok(screen.includes('Пароль для новой копии'));
  assert.ok(screen.includes('Подтвердите пароль'));
  // Local export/import and per-backup passwords reached the client later; each
  // visible action must still be backed by a real endpoint in the service.
  assert.ok(screen.includes('Экспорт на устройство'));
  assert.ok(screen.includes('Импорт из файла'));
  assert.ok(service.includes('/api/backups/export'));
  assert.ok(service.includes('/api/backups/import'));
  assert.ok(service.includes('/api/backups/settings'));
  assert.ok(service.includes('permanent: true'));
  assert.ok(service.includes('confirmPassword'));
  assert.ok(service.includes("name: type === 'auto'"));
  assert.equal(service.includes('?token='), false);
});

test('multipart uploads let fetch generate the boundary header', () => {
  const service = read('./fileService.js');
  assert.ok(service.includes("method: 'POST'"));
  assert.ok(service.includes('body: formData'));
  assert.equal(service.includes("'Content-Type': 'multipart/form-data'"), false);
});

test('native file downloads send Authorization as a request header', () => {
  const screen = read('../screens/PatientFilesScreen.js');
  const crypto = read('./e2eCryptoService.js');

  assert.match(screen, /fetchAndDecryptFile\([\s\S]*?\{ Authorization: 'Bearer ' \+ token \}/);
  assert.match(crypto, /fetch\(fileUrl, \{ headers: headers \|\| \{\} \}\)/);
});
