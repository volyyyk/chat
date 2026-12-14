#!/usr/bin/env node
/**
 * `pod install` with a bounded retry for the CocoaPods CDN spec repo.
 *
 * The first `pod install` on a fresh macOS runner clones the CDN spec repo
 * (`trunk`) from cdn.cocoapods.org, and that clone intermittently fails with
 * "Unable to add a source with url https://cdn.cocoapods.org/ named trunk",
 * which failed the Expo iOS compile job on 86fa427 while the same code passed
 * elsewhere. A bare retry would also retry a broken Podfile or podspec three
 * times and would drop a healthy spec repo between attempts, so the retry is
 * limited to failures that are recognisably network/CDN problems; anything
 * else fails on the first attempt with the original pod output.
 */

import { spawn } from 'node:child_process';
import { rm } from 'node:fs/promises';
import path from 'node:path';
import { parseArgs } from 'node:util';

const { values } = parseArgs({
  options: {
    'project-directory': { type: 'string', default: 'ios' },
    attempts: { type: 'string', default: '3' },
    'delay-seconds': { type: 'string', default: '15' },
    pod: { type: 'string', default: 'pod' },
  },
});

const projectDirectory = values['project-directory'];
const attempts = Number(values.attempts);
const delaySeconds = Number(values['delay-seconds']);
const podBinary = values.pod;

if (!Number.isInteger(attempts) || attempts < 1) {
  console.error('::error::--attempts must be a positive integer');
  process.exit(2);
}
if (!Number.isFinite(delaySeconds) || delaySeconds < 0) {
  console.error('::error::--delay-seconds must be zero or positive');
  process.exit(2);
}

// Failures that a second attempt can plausibly fix: the CDN spec repo clone and
// transport-level errors on the way to it. Everything else (a missing pod, a
// broken podspec, a compile error) is deterministic and must not be retried.
const TRANSIENT_PATTERNS = [
  /Unable to add a source with url \S+ named trunk/i,
  /cdn\.cocoapods\.org/i,
  /Could not resolve host/i,
  /Failed to connect to /i,
  /Connection (?:reset|refused|closed|timed out)/i,
  /Operation timed out|request timed out|timed out after/i,
  /RPC failed|early EOF|remote end hung up unexpectedly/i,
  /(?:TLS|SSL) (?:error|handshake|connect)/i,
  /unexpected disconnect while reading sideband packet/i,
];

// The spec repo is only deleted when the failure came from adding/cloning it:
// a half-cloned `trunk` makes the next attempt report the source as present and
// fail the same way, while a healthy `trunk` must survive an unrelated error.
const TRUNK_RESET_PATTERN = /Unable to add a source with url \S+ named trunk|cdn\.cocoapods\.org/i;

const OUTPUT_LIMIT = 256 * 1024;

function isTransient(output) {
  return TRANSIENT_PATTERNS.some((pattern) => pattern.test(output));
}

function trunkPath() {
  const home = process.env.HOME || process.env.USERPROFILE || '';
  return home ? path.join(home, '.cocoapods', 'repos', 'trunk') : '';
}

function sleep(seconds) {
  return new Promise((resolve) => setTimeout(resolve, seconds * 1000));
}

function runPod() {
  return new Promise((resolve) => {
    const child = spawn(podBinary, ['install', `--project-directory=${projectDirectory}`], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let output = '';
    const forward = (stream, destination) => {
      stream.on('data', (chunk) => {
        destination.write(chunk);
        if (output.length < OUTPUT_LIMIT) output += chunk.toString();
      });
    };
    forward(child.stdout, process.stdout);
    forward(child.stderr, process.stderr);

    const forwardSignal = (signal) => {
      // Give pod the same signal and let the runner's cancellation through
      // instead of swallowing it until the next attempt.
      child.kill(signal);
    };
    const signals = ['SIGINT', 'SIGTERM'];
    for (const signal of signals) process.once(signal, forwardSignal);

    child.on('error', (error) => {
      for (const signal of signals) process.removeListener(signal, forwardSignal);
      resolve({ code: 1, output: `${output}\n${error.message}` });
    });
    child.on('close', (code, signal) => {
      for (const sig of signals) process.removeListener(sig, forwardSignal);
      resolve({ code: signal ? 128 : code === null ? 1 : code, output });
    });
  });
}

let lastOutput = '';
for (let attempt = 1; attempt <= attempts; attempt += 1) {
  const { code, output } = await runPod();
  if (code === 0) {
    if (attempt > 1) console.log(`pod install succeeded on attempt ${attempt}/${attempts}`);
    process.exit(0);
  }
  lastOutput = output;

  if (!isTransient(output)) {
    console.error(
      '::error::pod install failed with an error that is not a transient CocoaPods CDN failure; not retrying'
    );
    process.exit(1);
  }

  if (attempt === attempts) break;

  console.error(`::warning::pod install failed (attempt ${attempt}/${attempts}), retrying`);

  if (TRUNK_RESET_PATTERN.test(output)) {
    const trunk = trunkPath();
    if (trunk) {
      // Only the CDN spec repo; never other repos or anything outside it.
      await rm(trunk, { recursive: true, force: true });
      console.log(`removed the partial CocoaPods spec repo at ${trunk}`);
    }
  }

  await sleep(delaySeconds * attempt);
}

console.error(`::error::pod install failed after ${attempts} attempts (transient CocoaPods CDN error)`);
process.exit(1);
