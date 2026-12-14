import assert from 'node:assert/strict';
import test from 'node:test';

import {
  ANDROID_PATHS,
  IOS_PATHS,
  classifyChangedFiles,
  decide,
  resolveBaseSha,
} from '../changed-areas.mjs';

test('a server-only change needs neither native build', () => {
  const flags = classifyChangedFiles([
    'medchat-v2/server/src/controllers/chatController.js',
    'medchat-v2/server/tests/chat.test.js',
    'README.md',
  ]);
  assert.deepEqual(flags, { ios: false, android: false });
});

test('an Expo project or config change needs both native builds', () => {
  for (const file of ['medchat-v2/mobile/app.json', 'medchat-v2/mobile/App.js', 'medchat-v2/mobile/eas.json']) {
    assert.deepEqual(classifyChangedFiles([file]), { ios: true, android: true }, file);
  }
});

test('a Rust core change needs both native builds (XCFramework and .so come from it)', () => {
  assert.deepEqual(classifyChangedFiles(['medchat-v2/core/src/pq.rs']), { ios: true, android: true });
});

test('a change in only one native client skips the other platform', () => {
  assert.deepEqual(classifyChangedFiles(['medchat-v2/ios/ChatView.swift']), { ios: true, android: false });
  assert.deepEqual(
    classifyChangedFiles(['medchat-v2/android/app/build.gradle.kts']),
    { ios: false, android: true },
  );
});

test('CI helper scripts and the workflow file are native surface', () => {
  assert.deepEqual(classifyChangedFiles(['scripts/ci/pod-install.mjs']), { ios: true, android: true });
  assert.deepEqual(classifyChangedFiles(['.github/workflows/ci.yml']), { ios: true, android: true });
});

test('every declared pattern is matched by a path inside it', () => {
  for (const prefix of [...IOS_PATHS, ...ANDROID_PATHS]) {
    const probe = prefix.endsWith('/') ? `${prefix}probe.txt` : prefix;
    const flags = classifyChangedFiles([probe]);
    assert.ok(
      prefix === probe ? flags.ios && flags.android : flags.ios || flags.android,
      `pattern ${prefix} matches nothing`,
    );
  }
});

test('an unknown base commit runs both builds instead of guessing', () => {
  const outcome = decide('', () => ['medchat-v2/server/src/index.js']);
  assert.deepEqual(outcome.flags, { ios: true, android: true });
  assert.match(outcome.reason, /no base commit/);
});

test('a failing diff runs both builds instead of guessing', () => {
  const outcome = decide('deadbeef', () => {
    throw new Error('fatal: bad object');
  });
  assert.deepEqual(outcome.flags, { ios: true, android: true });
  assert.match(outcome.reason, /cannot diff against deadbeef/);
});

test('a known base with a server-only diff skips both builds', () => {
  const outcome = decide('abc123', () => ['medchat-v2/web/src/pages/LoginPage.jsx']);
  assert.deepEqual(outcome.flags, { ios: false, android: false });
  assert.match(outcome.reason, /diff against abc123/);
});

test('null and missing SHAs are treated as unknown', () => {
  assert.equal(resolveBaseSha({}), '');
  assert.equal(resolveBaseSha({ CI_BASE_SHA: '0'.repeat(40) }), '');
  assert.equal(resolveBaseSha({ CI_BASE_SHA: '  ' }), '');
  assert.equal(resolveBaseSha({ CI_BASE_SHA: '0'.repeat(40), CI_BEFORE_SHA: 'abc' }), 'abc');
  assert.equal(resolveBaseSha({ CI_BASE_SHA: 'def', CI_BEFORE_SHA: 'abc' }), 'def');
});
