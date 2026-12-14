import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, '..', 'pod-install.mjs');

const TRUNK_FAILURE = '[!] Unable to add a source with url https://cdn.cocoapods.org/ named trunk.\n';
const PODFILE_FAILURE = '[!] Unable to find a specification for `React-Core` depended upon by `MedChat`\n';

/**
 * A fake `pod` that fails according to `behaviour` and counts its invocations.
 * The failure text lives in a file so no shell quoting has to survive JavaScript.
 * `behaviour` is one of: ok, transient-then-ok, always-transient, podfile-error.
 */
function makeSandbox(behaviour) {
  const root = mkdtempSync(path.join(tmpdir(), 'pod-install-'));
  const bin = path.join(root, 'bin');
  const home = path.join(root, 'home');
  const trunk = path.join(home, '.cocoapods', 'repos', 'trunk');
  mkdirSync(bin, { recursive: true });
  mkdirSync(trunk, { recursive: true });
  writeFileSync(path.join(trunk, 'README.md'), 'spec repo\n');
  writeFileSync(path.join(root, 'failure.txt'), behaviour === 'podfile-error' ? PODFILE_FAILURE : TRUNK_FAILURE);

  const pod = path.join(bin, 'pod');
  writeFileSync(
    pod,
    `#!/bin/sh
count_file="${root}/count"
n=$(( $(cat "$count_file" 2>/dev/null || echo 0) + 1 ))
echo "$n" > "$count_file"
fail() {
  cat "${root}/failure.txt" >&2
  exit 1
}
case "${behaviour}" in
  ok) echo "Pod installation complete!"; exit 0 ;;
  transient-then-ok) if [ "$n" -lt 3 ]; then fail; fi; echo "Pod installation complete!"; exit 0 ;;
  always-transient) fail ;;
  podfile-error) fail ;;
  *) echo "unknown behaviour" >&2; exit 2 ;;
esac
`
  );
  chmodSync(pod, 0o755);

  const run = () =>
    spawnSync(process.execPath, [script, '--project-directory', 'ios', '--delay-seconds', '0'], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, HOME: home, PATH: `${bin}${path.delimiter}${process.env.PATH}` },
    });

  const invocations = () => Number(readFileSync(path.join(root, 'count'), 'utf8').trim());

  return { run, invocations, exists: () => existsSync(trunk) };
}

test('a transient CDN failure is retried and the third attempt succeeds', () => {
  const sandbox = makeSandbox('transient-then-ok');
  const result = sandbox.run();

  assert.equal(result.status, 0, result.stderr);
  assert.equal(sandbox.invocations(), 3);
  assert.match(result.stdout + result.stderr, /attempt 1\/3/);
  // The half-cloned spec repo is dropped so the next attempt clones again.
  assert.equal(sandbox.exists(), false);
});

test('a broken Podfile fails on the first attempt and keeps the spec repo', () => {
  const sandbox = makeSandbox('podfile-error');
  const result = sandbox.run();

  assert.equal(result.status, 1);
  assert.equal(sandbox.invocations(), 1);
  assert.match(result.stderr, /not a transient CocoaPods CDN failure/);
  // The real CocoaPods error stays in the log for the reader.
  assert.match(result.stderr, /Unable to find a specification for `React-Core`/);
  assert.equal(sandbox.exists(), true);
});

test('a CDN failure on every attempt fails the step after three attempts', () => {
  const sandbox = makeSandbox('always-transient');
  const result = sandbox.run();

  assert.equal(result.status, 1);
  assert.equal(sandbox.invocations(), 3);
  assert.match(result.stderr, /failed after 3 attempts/);
});

test('a successful install is not retried and leaves the spec repo alone', () => {
  const sandbox = makeSandbox('ok');
  const result = sandbox.run();

  assert.equal(result.status, 0, result.stderr);
  assert.equal(sandbox.invocations(), 1);
  assert.equal(sandbox.exists(), true);
  assert.doesNotMatch(result.stdout + result.stderr, /retrying/);
});
