import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerHooks } from 'node:module';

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

// --- Behaviour of the protected download path ------------------------------

// src/config.js is imported without a file extension, which Vite resolves and
// plain Node ESM does not; the hook lets these tests load the real module.
registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('.') && !/\.[cm]?js$/.test(specifier)) {
      return next(specifier + '.js', context);
    }
    return next(specifier, context);
  },
});

const browserStubs = () => {
  const clicked = [];
  const revoked = [];
  const events = [];
  const realCreate = globalThis.URL.createObjectURL;
  const realRevoke = globalThis.URL.revokeObjectURL;

  globalThis.localStorage = {
    removeItem() {},
    setItem() {},
    getItem() {
      return null;
    },
  };
  globalThis.window = { dispatchEvent: (event) => events.push(event.type) };
  globalThis.document = {
    createElement: () => {
      const link = {
        click: () => clicked.push({ href: link.href, name: link.download }),
        remove() {},
      };
      return link;
    },
    body: { appendChild() {}, removeChild() {} },
  };
  globalThis.URL.createObjectURL = () => 'blob:download';
  globalThis.URL.revokeObjectURL = (url) => revoked.push(url);

  return {
    clicked,
    revoked,
    events,
    restore() {
      delete globalThis.localStorage;
      delete globalThis.window;
      delete globalThis.document;
      globalThis.URL.createObjectURL = realCreate;
      globalThis.URL.revokeObjectURL = realRevoke;
    },
  };
};

const jsonResponse = (status, body) => ({
  status,
  ok: status >= 200 && status < 300,
  headers: new Map([['content-type', 'application/json']]).get
    ? { get: (name) => new Map([['content-type', 'application/json']]).get(name.toLowerCase()) }
    : { get: () => null },
  json: async () => body,
});

test('downloadFile sends the web header, saves the server filename and revokes the blob URL', async () => {
  const stubs = browserStubs();
  const originalFetch = globalThis.fetch;
  const requests = [];
  const payload = new Uint8Array([1, 2, 3, 4]);
  globalThis.fetch = async (url, init) => {
    requests.push({ url, init });
    return {
      status: 200,
      ok: true,
      headers: {
        get: (name) =>
          name.toLowerCase() === 'content-disposition'
            ? "attachment; filename*=UTF-8''%D0%B1%D1%8D%D0%BA%D0%B0%D0%BF.json"
            : null,
      },
      blob: async () => new Blob([payload], { type: 'application/json' }),
    };
  };

  try {
    const { downloadFile, setToken } = await import('../src/services/api.js');
    setToken('fresh-token');
    const result = await downloadFile('/api/backups/b-1/download', 'fallback.json');

    assert.equal(result.filename, 'бэкап.json');
    assert.equal(result.size, payload.length);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].init.credentials, 'include');
    assert.equal(requests[0].init.headers['X-Requested-With'], 'MedChat-Web');
    assert.equal(stubs.clicked.length, 1);
    assert.equal(stubs.clicked[0].name, 'бэкап.json');
    assert.equal(stubs.clicked[0].href, 'blob:download');
    // The object URL is released on the next tick.
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.deepEqual(stubs.revoked, ['blob:download']);
  } finally {
    globalThis.fetch = originalFetch;
    stubs.restore();
  }
});

test('an expired session refreshes once, retries the download, and logs out once on a second 401', async () => {
  const stubs = browserStubs();
  const originalFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push(`${init.method || 'GET'} ${url}`);
    if (url.endsWith('/api/auth/refresh')) return jsonResponse(200, { success: true });
    return jsonResponse(401, { message: 'Unauthorized' });
  };

  try {
    const { downloadFile, setToken } = await import('../src/services/api.js');
    setToken('token-1');

    await assert.rejects(
      () => downloadFile('/api/backups/b-1/download'),
      (error) => error.status === 401
    );

    assert.deepEqual(seen, [
      'GET /api/backups/b-1/download',
      'POST /api/auth/refresh',
      'GET /api/backups/b-1/download',
    ]);
    assert.deepEqual(stubs.events, ['medchat:session-expired']);
    assert.deepEqual(stubs.clicked, []);
  } finally {
    globalThis.fetch = originalFetch;
    stubs.restore();
  }
});

test('a failed refresh does not retry the download and reports the server error', async () => {
  const stubs = browserStubs();
  const originalFetch = globalThis.fetch;
  const seen = [];
  globalThis.fetch = async (url, init) => {
    seen.push(`${init.method || 'GET'} ${url}`);
    if (url.endsWith('/api/auth/refresh')) return jsonResponse(401, { message: 'No session' });
    return jsonResponse(401, { message: 'Unauthorized' });
  };

  try {
    const { downloadFile, setToken } = await import('../src/services/api.js');
    setToken('fresh-token');
    await assert.rejects(
      () => downloadFile('/api/backups/b-2/download'),
      (error) => error.status === 401
    );
    assert.deepEqual(seen, [
      'GET /api/backups/b-2/download',
      'POST /api/auth/refresh',
    ]);
    assert.deepEqual(stubs.events, ['medchat:session-expired']);
  } finally {
    globalThis.fetch = originalFetch;
    stubs.restore();
  }
});

test('a network failure during refresh keeps the session and cannot leak a partial file', async () => {
  const stubs = browserStubs();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url) => {
    if (url.endsWith('/api/auth/refresh')) throw new Error('network down');
    return jsonResponse(401, { message: 'Unauthorized' });
  };

  try {
    const { downloadFile, setToken } = await import('../src/services/api.js');
    setToken('fresh-token');
    await assert.rejects(
      () => downloadFile('/api/backups/b-3/download'),
      (error) => error.status === 401
    );
    assert.deepEqual(stubs.events, []);
    assert.deepEqual(stubs.clicked, []);
  } finally {
    globalThis.fetch = originalFetch;
    stubs.restore();
  }
});

test('a server error keeps the JSON message and saves nothing', async () => {
  const stubs = browserStubs();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => jsonResponse(404, { message: 'Backup file not found on disk' });

  try {
    const { downloadFile, setToken } = await import('../src/services/api.js');
    setToken('fresh-token');
    await assert.rejects(
      () => downloadFile('/api/backups/b-4/download'),
      (error) => error.status === 404 && /not found/i.test(error.message)
    );
    assert.deepEqual(stubs.clicked, []);
  } finally {
    globalThis.fetch = originalFetch;
    stubs.restore();
  }
});

test('downloadFile streams large backups through a Blob without truncation', async () => {
  const stubs = browserStubs();
  const originalFetch = globalThis.fetch;
  const big = new Uint8Array(5 * 1024 * 1024).fill(7);
  globalThis.fetch = async () => ({
    status: 200,
    ok: true,
    headers: { get: () => 'attachment; filename="backup.json"' },
    blob: async () => new Blob([big]),
  });

  try {
    const { downloadFile, setToken } = await import('../src/services/api.js');
    setToken('fresh-token');
    const result = await downloadFile('/api/backups/b-5/download');
    assert.equal(result.size, big.length);
    assert.equal(result.filename, 'backup.json');
    assert.equal(stubs.clicked.length, 1);
  } finally {
    globalThis.fetch = originalFetch;
    stubs.restore();
  }
});

test('parallel requests share one refresh and each retries exactly once', async () => {
  const stubs = browserStubs();
  const originalFetch = globalThis.fetch;
  let refreshCalls = 0;
  const perPath = new Map();
  globalThis.fetch = async (url) => {
    if (url.endsWith('/api/auth/refresh')) {
      refreshCalls += 1;
      return jsonResponse(200, { success: true });
    }
    const attempt = (perPath.get(url) || 0) + 1;
    perPath.set(url, attempt);
    if (attempt === 1) return jsonResponse(401, { message: 'expired' });
    return {
      status: 200,
      ok: true,
      headers: { get: () => 'application/json' },
      json: async () => ({ path: url }),
    };
  };

  try {
    const { api, setToken } = await import('../src/services/api.js');
    setToken('fresh-token');

    const results = await Promise.all([api.get('/api/a'), api.get('/api/b'), api.get('/api/c')]);

    assert.deepEqual(results, [{ path: '/api/a' }, { path: '/api/b' }, { path: '/api/c' }]);
    assert.equal(refreshCalls, 1);
    assert.deepEqual(stubs.events, []);
  } finally {
    globalThis.fetch = originalFetch;
    stubs.restore();
  }
});

test('a 401 that survives the refresh ends the session once, even for parallel requests', async () => {
  const stubs = browserStubs();
  const originalFetch = globalThis.fetch;
  let refreshCalls = 0;
  globalThis.fetch = async (url) => {
    if (url.endsWith('/api/auth/refresh')) {
      refreshCalls += 1;
      return jsonResponse(401, { message: 'no session' });
    }
    return jsonResponse(401, { message: 'Unauthorized' });
  };

  try {
    const { api, setToken } = await import('../src/services/api.js');
    setToken('fresh-token');

    const settled = await Promise.allSettled([api.get('/api/a'), api.get('/api/b'), api.get('/api/c')]);

    assert.equal(settled.filter((r) => r.status === 'rejected').length, 3);
    for (const result of settled) {
      assert.equal(result.reason.status, 401);
    }
    assert.equal(refreshCalls, 1);
    assert.deepEqual(stubs.events, ['medchat:session-expired']);
  } finally {
    globalThis.fetch = originalFetch;
    stubs.restore();
  }
});

test('a malformed Content-Disposition falls back to the caller file name', async () => {
  const stubs = browserStubs();
  const originalFetch = globalThis.fetch;
  const originalCreate = globalThis.URL.createObjectURL;
  globalThis.URL.createObjectURL = () => 'blob:malformed';
  globalThis.fetch = async () => ({
    status: 200,
    ok: true,
    headers: { get: () => "attachment; filename*=UTF-8''%zz" },
    blob: async () => new Blob([new Uint8Array([9])]),
  });

  try {
    const { downloadFile, setToken } = await import('../src/services/api.js');
    setToken('fresh-token');
    const result = await downloadFile('/api/backups/b-6/download', 'loomed-backup.json');

    assert.equal(result.filename, 'loomed-backup.json');
    assert.equal(stubs.clicked.length, 1);
    assert.equal(stubs.clicked[0].name, 'loomed-backup.json');
    await new Promise((resolve) => setTimeout(resolve, 5));
    assert.ok(stubs.revoked.includes('blob:malformed'));
  } finally {
    globalThis.URL.createObjectURL = originalCreate;
    globalThis.fetch = originalFetch;
    stubs.restore();
  }
});

test('two downloads started together each save their own file and release their URL', async () => {
  const stubs = browserStubs();
  const originalFetch = globalThis.fetch;
  let counter = 0;
  globalThis.URL.createObjectURL = () => {
    counter += 1;
    return 'blob:' + counter;
  };
  globalThis.fetch = async (url) => ({
    status: 200,
    ok: true,
    headers: {
      get: () => (url.endsWith('/b-7/download')
        ? 'attachment; filename="first.json"'
        : 'attachment; filename="second.json"'),
    },
    blob: async () => new Blob([new Uint8Array([counter])]),
  });

  try {
    const { downloadFile, setToken } = await import('../src/services/api.js');
    setToken('fresh-token');

    await Promise.all([
      downloadFile('/api/backups/b-7/download', 'fallback-a.json'),
      downloadFile('/api/backups/b-8/download', 'fallback-b.json'),
    ]);
    await new Promise((resolve) => setTimeout(resolve, 5));

    assert.deepEqual(stubs.clicked.map((entry) => entry.name), ['first.json', 'second.json']);
    assert.equal(new Set(stubs.clicked.map((entry) => entry.href)).size, 2);
    const own = stubs.revoked.filter((url) => url === 'blob:1' || url === 'blob:2');
    assert.deepEqual(own.sort(), ['blob:1', 'blob:2']);
  } finally {
    globalThis.fetch = originalFetch;
    stubs.restore();
  }
});

test('a network failure during the download saves nothing and keeps the session', async () => {
  const stubs = browserStubs();
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => {
    throw new TypeError('Failed to fetch');
  };

  try {
    const { downloadFile, setToken } = await import('../src/services/api.js');
    setToken('fresh-token');

    await assert.rejects(() => downloadFile('/api/backups/b-9/download', 'backup.json'), /Failed to fetch/);
    assert.equal(stubs.clicked.length, 0);
    assert.deepEqual(stubs.events, []);
  } finally {
    globalThis.fetch = originalFetch;
    stubs.restore();
  }
});
