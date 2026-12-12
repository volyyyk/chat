import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

// Проверяем сам конфиг, который читает Vite: модуль импортируется из ../vite.config.mjs,
// значения не переписываются вручную. Кэш ES-модулей обходим уникальным query,
// чтобы каждый случай видел свой process.env.
const CONFIG_URL = new URL('../vite.config.mjs', import.meta.url);
const CONFIG_PATH = fileURLToPath(CONFIG_URL);
const HTTPS_FIXTURE = fileURLToPath(new URL('../package.json', import.meta.url));

const ENV_KEYS = ['VITE_ALLOWED_HOSTS', 'VITE_HTTPS_KEY', 'VITE_HTTPS_CERT', 'PORT'];

let caseId = 0;

async function loadConfig(env = {}) {
  const saved = ENV_KEYS.map((key) => [key, process.env[key]]);
  for (const key of ENV_KEYS) delete process.env[key];
  Object.assign(process.env, env);
  caseId += 1;
  try {
    const module = await import(`${CONFIG_PATH}?case=${caseId}`);
    return module.default;
  } finally {
    for (const key of ENV_KEYS) delete process.env[key];
    for (const [key, value] of saved) if (value !== undefined) process.env[key] = value;
  }
}

test('allowedHosts is an explicit list, never allow-everything', async () => {
  const config = await loadConfig();

  assert.ok(Array.isArray(config.server.allowedHosts), 'allowedHosts must be a list');
  assert.notEqual(config.server.allowedHosts, true);
  assert.ok(config.server.allowedHosts.includes('.vercel.run'), 'preview domain must be allowed');
  assert.ok(config.server.allowedHosts.includes('localhost'));
  assert.ok(config.server.allowedHosts.includes('127.0.0.1'));
  // Список — именно allow-list: чужого Host в нём нет, иначе DNS rebinding
  // с произвольного домена получает доступ к проксированному API.
  for (const foreign of ['evil.example', 'app.vercel.run.evil.example', '.vercel.run.evil.example']) {
    assert.ok(!config.server.allowedHosts.includes(foreign), `${foreign} must not be allowed`);
  }
});

test('VITE_ALLOWED_HOSTS replaces the default list for one environment', async () => {
  const config = await loadConfig({ VITE_ALLOWED_HOSTS: 'preview.example.com, app.example.com' });

  assert.deepEqual(config.server.allowedHosts, ['preview.example.com', 'app.example.com']);
  // Переопределение заменяет список по умолчанию, а не дополняет его молча.
  assert.ok(!config.server.allowedHosts.includes('localhost'));
  assert.ok(!config.server.allowedHosts.includes('evil.example'));
});

test('empty HTTPS keys leave the dev server on HTTP', async () => {
  const config = await loadConfig({ VITE_HTTPS_KEY: '', VITE_HTTPS_CERT: '' });

  assert.equal(config.server.https, undefined);
});

test('both HTTPS keys switch the dev server to TLS', async () => {
  const config = await loadConfig({ VITE_HTTPS_KEY: HTTPS_FIXTURE, VITE_HTTPS_CERT: HTTPS_FIXTURE });

  assert.ok(config.server.https, 'https must be set when both key files are configured');
  assert.ok(config.server.https.key);
  assert.ok(config.server.https.cert);
});

test('the dev proxy keeps the browser Host for API, Socket.IO and uploads', async () => {
  const config = await loadConfig();

  for (const path of ['/api', '/socket.io', '/uploads']) {
    assert.equal(config.server.proxy[path].changeOrigin, false, `${path} must keep Host`);
    assert.ok(config.server.proxy[path].target, `${path} must have a target`);
  }
});
