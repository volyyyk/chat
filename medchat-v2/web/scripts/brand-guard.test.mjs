/**
 * Brand guard: the product is LOOMED.
 *
 * The old name may survive only as a technical identifier — the HTTP headers
 * the API already understands (`MedChat-Web`, `X-MedChat-E2E-File`) and code
 * comments. Anywhere a person can read it, the name is wrong.
 *
 * Scans the web and mobile sources, the HTML shell, the PWA manifest, the Expo
 * app config, and — when a build is present — the production bundle, because
 * the built files are what the user actually opens.
 */
import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const webRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const appRoot = resolve(webRoot, '..');
const repoRoot = resolve(appRoot, '..');

// Identifiers the server and the old clients already speak. Removing them is a
// protocol or storage change, not a rename, so they keep the old spelling.
const TECHNICAL_ALLOWLIST = [
  'MedChat-Web',            // request header the API authenticates
  'X-MedChat-E2E-File',     // file transport header
  'X-MedChat',
  'MedChatApp',
  'MedChatDesktop',
  'medchat_olm_wasm',       // compiled crypto module file name
  'medchat/envelope/v3',    // envelope format id, shared with other devices
  'medchat/file/v2',        // file crypto AAD prefix, shared with core/src/file_crypto.rs
  'medchat/pq-hybrid/v1',   // hybrid PQ format id
  'medchat/aad/v3',         // associated-data format id
  'medchat-e2e',            // local storage keys: renaming loses users' keys
  'medchat-e2e-ratchet',
  'medchat.ratchet.',
  'medchat.v3.replay.',
  'medchat.theme',          // theme preference key
  'medchat-auth-refresh',   // Web Locks name shared by open tabs
  'medchat:session-expired',// window event name
  'onMedchatTelegramAuth',  // OAuth callback global the provider calls back
  '@guest.medchat.local',   // synthetic domain of guests created before Loomed
  '@guest\\.(?:loomed|medchat)\\.local', // the same check, written as a regex
];

// Technical identifiers that carry the old spelling as an address, a file name
// or a scheme. They are matched as patterns because they sit inside longer
// strings (hosts, URLs, package ids) that must stay byte-identical.
const TECHNICAL_PATTERNS = [
  /(?:[a-z0-9-]+\.)*medchat\.ru/gi,      // API, storage and site hosts of the deployed environment
  /medchat\.db/gi,                        // on-device SQLite file, holds the user's history
  /medchat\.v3\./gi,                      // local storage prefix of message envelopes
  /medchat-olm/gi,                        // IndexedDB name of the crypto store
  /medchat:diagnostics:v1/gi,             // diagnostics storage key
  /medchat-transfer:\/\/t\//gi,           // transfer QR payload prefix
  /medchat-direct:\/\/v1/gi,              // direct-transfer QR payload prefix (wire id, read by older builds)
  /medchat:\\?\/\\?\//gi,                // deep link scheme, also written escaped inside a RegExp literal
  /medchat_doctor/gi,                     // QR payload type read by older builds
  /medchat_backup_/gi,                    // backup file name, must stay readable by older builds
  /"slug": "medchat"/gi,                  // Expo project slug
  /medchat\.rn/gi,                        // Android package and iOS bundle id
];

const stripComments = (source) => source
  .replace(/\/\*[\s\S]*?\*\//g, ' ')
  .replace(/(^|[^:])\/\/[^\n]*/g, '$1');

const visibleLeaks = (source) => {
  let text = stripComments(source);
  for (const token of TECHNICAL_ALLOWLIST) text = text.split(token).join(' ');
  for (const pattern of TECHNICAL_PATTERNS) text = text.replace(pattern, ' ');
  return /MedChat|Med ?Chat|МедЧат|МЕДЧАТ/i.test(text);
};

function walk(dir, extensions, acc = []) {
  if (!existsSync(dir)) return acc;
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'build' || entry === 'dist') continue;
    const full = join(dir, entry);
    const info = statSync(full);
    if (info.isDirectory()) walk(full, extensions, acc);
    else if (extensions.some((ext) => entry.endsWith(ext))) acc.push(full);
  }
  return acc;
}

const relative = (file) => file.replace(`${repoRoot}/`, '');

test('no user-facing source file shows the old name', () => {
  const files = [
    ...walk(join(webRoot, 'src'), ['.js', '.jsx', '.css']),
    ...walk(join(appRoot, 'mobile', 'src'), ['.js']),
    join(webRoot, 'index.html'),
    join(webRoot, 'public', 'manifest.webmanifest'),
    join(appRoot, 'mobile', 'app.json'),
  ].filter((file) => existsSync(file));

  assert.ok(files.length > 20, `expected the app sources, found ${files.length} files`);
  const leaks = files.filter((file) => visibleLeaks(readFileSync(file, 'utf8'))).map(relative);
  assert.deepEqual(leaks, [], `old brand name still visible in: ${leaks.join(', ')}`);
});

test('the HTML shell and the PWA manifest name the product LOOMED', () => {
  const html = readFileSync(join(webRoot, 'index.html'), 'utf8');
  assert.match(html, /<title>[^<]*Loomed/i);
  assert.match(html, /apple-mobile-web-app-title"[^>]*content="Loomed"/i);

  const manifest = JSON.parse(readFileSync(join(webRoot, 'public', 'manifest.webmanifest'), 'utf8'));
  assert.equal(manifest.name, 'Loomed');
  assert.equal(manifest.short_name, 'Loomed');
});

test('the mobile app is presented as Loomed', () => {
  const app = JSON.parse(readFileSync(join(appRoot, 'mobile', 'app.json'), 'utf8'));
  const expo = app.expo || app;
  assert.equal(expo.name, 'Loomed');
  assert.ok(expo.icon, 'app icon is declared');
  assert.ok(expo.splash, 'splash screen is declared');
});

test('the production bundle carries no old brand text', () => {
  const buildDir = join(webRoot, 'build');
  if (!existsSync(buildDir)) {
    // Nothing built yet: the source checks above still ran. Build before a
    // release so this guard also covers the shipped files.
    return;
  }
  const files = walk(buildDir, ['.js', '.css', '.html', '.webmanifest']);
  assert.ok(files.length > 0);
  const leaks = files.filter((file) => visibleLeaks(readFileSync(file, 'utf8'))).map(relative);
  assert.deepEqual(leaks, [], `old brand name still shipped in: ${leaks.join(', ')}`);

  const html = readFileSync(join(buildDir, 'index.html'), 'utf8');
  assert.match(html, /<title>[^<]*Loomed/i);
});
