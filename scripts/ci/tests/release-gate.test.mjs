import assert from 'node:assert/strict';
import { readFileSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  GateError,
  evaluateCondition,
  evaluateReleaseGate,
  main,
  parseWorkflowJobs,
  readNeeds,
} from '../release-gate.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, '..', '..', '..');
const scenarios = JSON.parse(
  readFileSync(path.join(here, '..', 'fixtures', 'release-gate', 'scenarios.json'), 'utf8'),
);

function contextOf(scenario) {
  return {
    'github.event_name': scenario.context.eventName,
    'github.ref': scenario.context.ref,
    'github.ref_name': scenario.context.refName,
  };
}

for (const scenario of scenarios) {
  test(`scenario: ${scenario.name}`, () => {
    const jobs = parseWorkflowJobs(scenario.workflow);
    if (scenario.expect.error) {
      assert.throws(
        () => evaluateReleaseGate({ jobs, needs: scenario.needs, context: contextOf(scenario) }),
        (error) => {
          assert.ok(error instanceof GateError, `expected GateError, got ${error}`);
          assert.match(error.message, new RegExp(scenario.expect.error));
          return true;
        },
      );
      return;
    }
    const outcome = evaluateReleaseGate({ jobs, needs: scenario.needs, context: contextOf(scenario) });
    assert.equal(outcome.ok, scenario.expect.ok, `failures: ${outcome.failures.join('; ')}`);
    for (const expected of scenario.expect.failureIncludes ?? []) {
      assert.ok(
        outcome.failures.some((failure) => failure.includes(expected)),
        `expected a failure containing "${expected}", got: ${outcome.failures.join('; ')}`,
      );
    }
  });
}

test('evaluateCondition handles comparison, negation, conjunction and parentheses', () => {
  const context = {
    'github.event_name': 'push',
    'github.ref': 'refs/heads/main',
    'github.ref_name': 'main',
  };
  assert.equal(evaluateCondition('', context), true);
  assert.equal(evaluateCondition('${{ always() }}', context), true);
  assert.equal(evaluateCondition("github.ref == 'refs/heads/main'", context), true);
  assert.equal(evaluateCondition("github.ref != 'refs/heads/main'", context), false);
  assert.equal(evaluateCondition("!(github.ref == 'refs/heads/main')", context), false);
  assert.equal(evaluateCondition("startsWith(github.ref, 'refs/tags/')", context), false);
  assert.equal(evaluateCondition("github.event_name == 'push' && github.ref == 'refs/heads/main'", context), true);
  assert.equal(evaluateCondition("github.event_name == 'pull_request' || github.ref == 'refs/heads/main'", context), true);
  assert.equal(
    evaluateCondition("(github.event_name == 'pull_request' || github.ref == 'refs/heads/main') && startsWith(github.ref, 'refs/heads/')", context),
    true,
  );
});

test('evaluateCondition rejects values and syntax it cannot evaluate', () => {
  const context = { 'github.event_name': 'push', 'github.ref': 'refs/heads/main', 'github.ref_name': 'main' };
  assert.throws(() => evaluateCondition('secrets.TOKEN', context), /cannot evaluate/);
  assert.throws(() => evaluateCondition("github.ref == 'refs/heads/main' &&", context), /cannot parse|unexpected end/);
  assert.throws(() => evaluateCondition("github.ref = 'refs/heads/main'", context), /unexpected character/);
  assert.throws(() => evaluateCondition("success()", context), /cannot evaluate/);
});

test('parseWorkflowJobs reads job names and one-line conditions', () => {
  const jobs = parseWorkflowJobs([
    'name: CI',
    'on:',
    '  push:',
    'jobs:',
    '  alpha:',
    '    name: Alpha',
    '    runs-on: ubuntu-latest',
    '  beta:',
    "    if: ${{ github.event_name == 'pull_request' }}",
    '    runs-on: ubuntu-latest',
    '  gamma:',
    '    if: always()',
    '    runs-on: ubuntu-latest',
  ].join('\n'));
  assert.deepEqual([...jobs.keys()], ['alpha', 'beta', 'gamma']);
  assert.equal(jobs.get('alpha').condition, '');
  assert.equal(jobs.get('beta').condition, "github.event_name == 'pull_request'");
  assert.equal(jobs.get('gamma').condition, 'always()');
});

test('parseWorkflowJobs refuses conditions it cannot read instead of guessing', () => {
  assert.throws(
    () => parseWorkflowJobs('jobs:\n  alpha:\n    if: >\n      github.event_name == \'push\'\n    runs-on: ubuntu-latest\n'),
    /multi-line "if:" is not supported/,
  );
  assert.throws(() => parseWorkflowJobs('name: CI\non: [push]\n'), /no top-level "jobs:"/);
  assert.throws(() => parseWorkflowJobs('jobs:\n'), /empty/);
});

test('readNeeds validates NEEDS_JSON', () => {
  assert.deepEqual(readNeeds({ NEEDS_JSON: '{"a":{"result":"success"}}' }), { a: { result: 'success' } });
  assert.throws(() => readNeeds({}), /NEEDS_JSON is empty/);
  assert.throws(() => readNeeds({ NEEDS_JSON: '[' }), /cannot parse NEEDS_JSON/);
  assert.throws(() => readNeeds({ NEEDS_JSON: '[]' }), /not an object/);
});

// A native compile job is path-filtered by the `changes` job, so its `if:` reads
// an output. These three cases are the whole safety property of that filter: the
// skip is legitimate only when the detector ran and said the surface is untouched.
const FILTERED_WORKFLOW = [
  'name: CI',
  'jobs:',
  '  changes:',
  '    runs-on: ubuntu-latest',
  '    outputs:',
  '      ios: ${{ steps.changed.outputs.ios }}',
  '  ios-build:',
  "    if: needs.changes.outputs.ios == 'true'",
  '    needs: changes',
  '    runs-on: macos-latest',
  '  release-gate:',
  '    if: always()',
  '    runs-on: ubuntu-latest',
].join('\n');

const FILTERED_CONTEXT = {
  'github.event_name': 'pull_request',
  'github.ref': 'refs/pull/42/merge',
  'github.ref_name': '42/merge',
};

test('a native job skipped because its area was untouched passes the gate', () => {
  const jobs = parseWorkflowJobs(FILTERED_WORKFLOW);
  const needs = {
    changes: { result: 'success', outputs: { ios: 'false' } },
    'ios-build': { result: 'skipped' },
  };
  const outcome = evaluateReleaseGate({ jobs, needs, context: FILTERED_CONTEXT });
  assert.equal(outcome.ok, true, outcome.failures.join('; '));
  assert.ok(outcome.notes.some((note) => note.includes('ios-build: skipped')));
});

test('a native job skipped although its area changed fails the gate', () => {
  const jobs = parseWorkflowJobs(FILTERED_WORKFLOW);
  const needs = {
    changes: { result: 'success', outputs: { ios: 'true' } },
    'ios-build': { result: 'skipped' },
  };
  const outcome = evaluateReleaseGate({ jobs, needs, context: FILTERED_CONTEXT });
  assert.equal(outcome.ok, false);
  assert.ok(outcome.failures.some((failure) => failure.includes('ios-build: expected to run')));
});

test('a change detector that reported nothing fails the gate instead of excusing skips', () => {
  const jobs = parseWorkflowJobs(FILTERED_WORKFLOW);
  const needs = {
    changes: { result: 'success' },
    'ios-build': { result: 'skipped' },
  };
  assert.throws(
    () => evaluateReleaseGate({ jobs, needs, context: FILTERED_CONTEXT }),
    /reported no such output/,
  );
});

test('a change detector outside the needs list cannot excuse a skip', () => {
  const jobs = parseWorkflowJobs(FILTERED_WORKFLOW);
  const needs = { 'ios-build': { result: 'skipped' } };
  assert.throws(
    () => evaluateReleaseGate({ jobs, needs, context: FILTERED_CONTEXT }),
    /not in the release gate needs list/,
  );
});


function runMain(env) {
  const out = [];
  const err = [];
  const code = main({
    env,
    stdout: { write: (chunk) => out.push(String(chunk)) },
    stderr: { write: (chunk) => err.push(String(chunk)) },
  });
  return { code, stdout: out.join(''), stderr: err.join('') };
}

test('main passes with a real workflow file and exits 0', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'release-gate-'));
  const workflow = path.join(dir, 'ci.yml');
  writeFileSync(workflow, [
    'name: CI',
    'jobs:',
    '  build:',
    '    runs-on: ubuntu-latest',
    '  mock:',
    "    if: github.ref != 'refs/heads/main'",
    '    runs-on: ubuntu-latest',
    '  release-gate:',
    '    if: always()',
    '    runs-on: ubuntu-latest',
  ].join('\n'), 'utf8');
  const result = runMain({
    CI_WORKFLOW_FILE: workflow,
    NEEDS_JSON: JSON.stringify({ build: { result: 'success' }, mock: { result: 'skipped' } }),
    GITHUB_EVENT_NAME: 'push',
    GITHUB_REF: 'refs/heads/main',
    GITHUB_REF_NAME: 'main',
  });
  assert.equal(result.code, 0, result.stderr);
  assert.match(result.stdout, /Release gate passed: 2 required jobs accounted for\./);
  assert.match(result.stdout, /skipped\* {2}mock/);
});

test('main exits 1 and names the failing job', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'release-gate-fail-'));
  const workflow = path.join(dir, 'ci.yml');
  writeFileSync(workflow, [
    'name: CI',
    'jobs:',
    '  build:',
    '    runs-on: ubuntu-latest',
    '  release-gate:',
    '    if: always()',
    '    runs-on: ubuntu-latest',
  ].join('\n'), 'utf8');
  const result = runMain({
    CI_WORKFLOW_FILE: workflow,
    NEEDS_JSON: JSON.stringify({ build: { result: 'failure' } }),
    GITHUB_EVENT_NAME: 'pull_request',
    GITHUB_REF: 'refs/pull/3/merge',
    GITHUB_REF_NAME: '3/merge',
  });
  assert.equal(result.code, 1);
  assert.match(result.stderr, /Release gate failed: build: expected to run/);
});

test('main fails when the workflow file is missing', () => {
  assert.throws(
    () => runMain({ CI_WORKFLOW_FILE: path.join(tmpdir(), 'does-not-exist.yml'), NEEDS_JSON: '{}' }),
    /workflow file not found/,
  );
});

// Guards the repository itself: every job must be part of the gate, every
// condition must be evaluable, and the gate must run the helper after checkout.
test('the real workflow keeps every job inside the release gate', () => {
  const workflowPath = path.join(repoRoot, '.github', 'workflows', 'ci.yml');
  const text = readFileSync(workflowPath, 'utf8');
  const jobs = parseWorkflowJobs(text);
  const gateBlock = text.slice(text.indexOf('\n  release-gate:'));
  assert.ok(gateBlock.length > 0, 'release-gate job present');
  const listedNeeds = [...gateBlock.matchAll(/^ {6}- ([A-Za-z0-9_-]+)$/gm)].map((match) => match[1]);
  assert.ok(listedNeeds.length > 0, 'release gate lists its needs');
  const declared = [...jobs.keys()].filter((name) => name !== 'release-gate');
  assert.deepEqual(
    [...listedNeeds].sort(),
    [...declared].sort(),
    'release gate needs must match the jobs declared in ci.yml',
  );
  const contexts = [
    { 'github.event_name': 'pull_request', 'github.ref': 'refs/pull/1/merge', 'github.ref_name': '1/merge' },
    { 'github.event_name': 'push', 'github.ref': 'refs/heads/main', 'github.ref_name': 'main' },
    { 'github.event_name': 'push', 'github.ref': 'refs/tags/v1.0.0', 'github.ref_name': 'v1.0.0' },
    { 'github.event_name': 'workflow_dispatch', 'github.ref': 'refs/heads/chore/full-stack-modernization-2026-12', 'github.ref_name': 'chore/full-stack-modernization-2026-12' },
  ];
  const needsFor = (ios, android) => ({ changes: { result: 'success', outputs: { ios, android } } });
  const filtered = [];
  for (const [name, job] of jobs) {
    if (job.condition.includes('needs.')) filtered.push(name);
    for (const context of contexts) {
      for (const needs of [needsFor('true', 'true'), needsFor('false', 'false')]) {
        assert.doesNotThrow(
          () => evaluateCondition(job.condition, context, needs),
          `job ${name} has an unevaluable condition`,
        );
      }
    }
  }
  // Pin the filtered set: the three native compile jobs are the only ones a
  // server- or web-only change may skip. A new `needs.` condition elsewhere
  // would quietly become skippable, so it has to be a deliberate edit here too.
  assert.deepEqual(
    filtered.sort(),
    ['android-build', 'expo-ios-native-check', 'expo-mobile-native-check'],
    'only the native compile jobs are path-filtered',
  );
  assert.match(gateBlock, /uses: actions\/checkout@/, 'the release gate must check out the workflow file');
  assert.match(gateBlock, /node scripts\/ci\/release-gate\.mjs/, 'the release gate must run the helper');
});
