#!/usr/bin/env node
// Decides whether a change can affect the native iOS or Android build at all.
//
// The two native compile gates are the slowest jobs in CI (the iOS simulator
// compile took 37 minutes on 2026-12), and most changes — server, web, docs —
// cannot break them. This job answers one question per platform, so those jobs
// can carry `if: needs.changes.outputs.ios == 'true'` and be skipped with a real
// SKIPPED status instead of being reported as passed or dropped from the run.
//
// Fail-safe direction: whenever the change set cannot be computed, both flags
// are true. An unnecessary native build costs runner minutes; a native build
// that should have run and did not ships a broken app. The release gate cannot
// tell those two apart on its own, because all it sees is this job's output, so
// the conservative answer has to be produced here.

import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

// A change under one of these paths can change the iOS app or the Rust
// framework it links: the Expo project with its native modules and config, the
// Swift client, the core crate that produces the XCFramework and UniFFI
// bindings, the CI helpers the job runs, and the workflow that defines the job.
export const IOS_PATHS = [
  'medchat-v2/mobile/',
  'medchat-v2/ios/',
  'medchat-v2/core/',
  'scripts/ci/',
  '.github/workflows/ci.yml',
];

// The same surface for Android, with the Kotlin/Compose client instead of the
// Swift one; the `.so` libraries and Kotlin bindings also come from medchat-v2/core.
export const ANDROID_PATHS = [
  'medchat-v2/mobile/',
  'medchat-v2/android/',
  'medchat-v2/core/',
  'scripts/ci/',
  '.github/workflows/ci.yml',
];

const NULL_SHA = /^0+$/;

export function classifyChangedFiles(files) {
  const changed = files.map((file) => file.trim()).filter((file) => file !== '');
  const touches = (paths) => changed.some(
    (file) => paths.some((prefix) => file === prefix || file.startsWith(prefix)),
  );
  return { ios: touches(IOS_PATHS), android: touches(ANDROID_PATHS) };
}

// The commit to diff against. A push carries `before`; a pull request carries
// the base commit. A null SHA (first push of a branch) and a missing value both
// mean "unknown", which is answered conservatively rather than guessed.
export function resolveBaseSha(env = process.env) {
  for (const candidate of [env.CI_BASE_SHA, env.CI_BEFORE_SHA]) {
    if (typeof candidate !== 'string') continue;
    const value = candidate.trim();
    if (value === '' || NULL_SHA.test(value)) continue;
    return value;
  }
  return '';
}

export function decide(baseSha, listChangedFiles) {
  if (!baseSha) {
    return {
      flags: { ios: true, android: true },
      reason: 'no base commit for this event; running both native builds',
      files: [],
    };
  }
  try {
    const files = listChangedFiles(baseSha);
    return { flags: classifyChangedFiles(files), reason: `diff against ${baseSha}`, files };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      flags: { ios: true, android: true },
      reason: `cannot diff against ${baseSha} (${message}); running both native builds`,
      files: [],
    };
  }
}

export function listChangedFiles(baseSha, head = 'HEAD') {
  const output = execFileSync('git', ['diff', '--name-only', `${baseSha}...${head}`], {
    encoding: 'utf8',
    maxBuffer: 32 * 1024 * 1024,
  });
  return output.split('\n').filter((line) => line.trim() !== '');
}

function writeOutputs(flags, stdout = process.stdout, env = process.env) {
  const lines = `ios=${flags.ios}\nandroid=${flags.android}\n`;
  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, lines);
  }
  stdout.write(lines);
}

export function main({ env = process.env, stdout = process.stdout } = {}) {
  const baseSha = resolveBaseSha(env);
  const outcome = decide(baseSha, (base) => listChangedFiles(base));
  stdout.write(`native change detection: ${outcome.reason}\n`);
  if (outcome.files.length > 0) {
    stdout.write(`changed files: ${outcome.files.length}\n`);
    for (const file of outcome.files.slice(0, 100)) stdout.write(`  ${file}\n`);
  }
  writeOutputs(outcome.flags, stdout, env);
  return 0;
}

const invokedDirectly = process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(process.argv[1]).href;
if (invokedDirectly) {
  process.exitCode = main();
}
