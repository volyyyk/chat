import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const read = (relative) => fs.readFileSync(path.join(root, relative), 'utf8');

test('browser API uses credentialed cookie transport and never persists JWTs', () => {
  const api = read('src/services/api.js');
  assert.match(api, /credentials:\s*'include'/);
  assert.match(api, /['\"]X-Requested-With['\"]:\s*'MedChat-Web'/);
  assert.match(api, /api\/auth\/refresh/);
  assert.match(api, /navigator\.locks\?\.request/);
  assert.match(api, /getDownloadUrl:\s*\(path\)\s*=>\s*API_URL\s*\+\s*path/);
  assert.doesNotMatch(api, /localStorage\.setItem\(['"](?:authToken|refreshToken)/);
  assert.doesNotMatch(api, /\?token=/);
});

test('web auth bootstrap restores user only through refresh cookie', () => {
  const auth = read('src/context/AuthContext.jsx');
  assert.match(auth, /api\.post\(['"]\/api\/auth\/refresh['"]/);
  assert.match(auth, /localStorage\.removeItem\(['"]userData['"]/);
  assert.doesNotMatch(auth, /localStorage\.setItem/);
});

test('OAuth and guest browser flows do not copy session tokens into JS storage', () => {
  for (const file of [
    'src/pages/LoginPage.jsx',
    'src/pages/VkCallbackPage.jsx',
    'src/pages/GuestConnectPage.jsx',
    'src/pages/SettingsPage.jsx',
  ]) {
    const source = read(file);
    assert.doesNotMatch(source, /localStorage\.setItem\(['"](?:authToken|refreshToken|userData)/, file);
    assert.doesNotMatch(source, /setToken\(data\.(?:token|accessToken)/, file);
  }
});

test('Socket.IO and file downloads rely on cookie credentials, not query JWTs', () => {
  const chat = read('src/pages/ChatPage.jsx');
  assert.match(chat, /withCredentials:\s*true/);
  assert.doesNotMatch(chat, /\?token=/);
});
