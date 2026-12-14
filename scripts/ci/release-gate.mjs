#!/usr/bin/env node
// Release gate: decides whether every CI job that was supposed to run has run
// and passed.
//
// GitHub reports `skipped` for a job whose `if:` was false, exactly like a job
// that never got to run, so the gate reads each job's own `if:` from the
// workflow and derives whether a skip was expected on this ref. A job that was
// expected to run and is missing, skipped, cancelled or failed always fails the
// gate; a job whose condition is false never blocks it. The workflow file is
// also the source of truth for the job list: a job that exists but is absent
// from `needs:` is invisible to the gate and therefore a failure.
//
// Failed runs of a job that "would have been skipped" still fail: an unexpected
// failure is never acceptable.
//
// A job may also be skipped because a change detector said the native surface
// was not touched: that condition reads `needs.changes.outputs.ios`, which the
// gate resolves from the same `toJSON(needs)` payload. The read is strict, so a
// detector that reported nothing fails the gate instead of excusing the skips.
//
// Usage (inside the release-gate job):
//   NEEDS_JSON='${{ toJSON(needs) }}' GITHUB_EVENT_NAME=pull_request \
//     GITHUB_REF=refs/pull/7/merge node scripts/ci/release-gate.mjs

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const GATE_JOB = 'release-gate';
const DEFAULT_WORKFLOW = '.github/workflows/ci.yml';

export class GateError extends Error {
  constructor(message) {
    super(message);
    this.name = 'GateError';
  }
}

// --- minimal workflow parser -------------------------------------------------

// Only the job table and each job's job-level `if:` are needed, so the parser is
// deliberately small and fails loudly instead of guessing.
export function parseWorkflowJobs(workflowText) {
  if (typeof workflowText !== 'string' || workflowText.trim() === '') {
    throw new GateError('workflow file is empty');
  }
  const lines = workflowText.split(/\r?\n/);
  const jobsStart = lines.findIndex((line) => /^jobs:\s*$/.test(line));
  if (jobsStart < 0) {
    throw new GateError('workflow has no top-level "jobs:" section');
  }
  const jobs = new Map();
  let current = null;
  for (let index = jobsStart + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (/^[A-Za-z0-9_.#-]/.test(line) && !/^\s*#/.test(line)) {
      break;
    }
    const jobMatch = line.match(/^ {2}([A-Za-z0-9_-]+):\s*$/);
    if (jobMatch) {
      current = { name: jobMatch[1], condition: '' };
      jobs.set(current.name, current);
      continue;
    }
    if (current === null) continue;
    const ifMatch = line.match(/^ {4}if:\s*(.*)$/);
    if (!ifMatch) continue;
    const value = ifMatch[1].trim();
    if (value === '' || /^[>|][+-]?$/.test(value)) {
      throw new GateError(
        `job ${current.name}: multi-line "if:" is not supported by the release gate; keep the condition on one line`,
      );
    }
    current.condition = stripExpression(value);
  }
  if (jobs.size === 0) {
    throw new GateError('workflow "jobs:" section is empty');
  }
  return jobs;
}

function stripExpression(value) {
  const trimmed = value.trim();
  const wrapped = trimmed.match(/^\$\{\{\s*([\s\S]*?)\s*\}\}$/);
  return (wrapped ? wrapped[1] : trimmed).trim();
}

// --- tiny expression evaluator ----------------------------------------------
//
// Supports the subset GitHub's `if:` uses here: comparison (==, !=), boolean
// operators (&&, ||, !), parentheses, startsWith(), always(), string and boolean
// literals, and a fixed set of github.* values. Anything else is an error: a
// condition the gate cannot evaluate must not silently pass.

const CONTEXT_KEYS = new Set([
  'github.event_name',
  'github.ref',
  'github.ref_name',
]);

function tokenize(expression) {
  const tokens = [];
  let index = 0;
  while (index < expression.length) {
    const character = expression[index];
    if (/\s/.test(character)) {
      index += 1;
      continue;
    }
    const twoChar = expression.slice(index, index + 2);
    if (['&&', '||', '==', '!='].includes(twoChar)) {
      tokens.push({ type: 'operator', value: twoChar });
      index += 2;
      continue;
    }
    if (character === '!' || character === '(' || character === ')' || character === ',') {
      tokens.push({ type: character, value: character });
      index += 1;
      continue;
    }
    if (character === "'") {
      let cursor = index + 1;
      let value = '';
      while (cursor < expression.length) {
        const current = expression[cursor];
        if (current === "'" && expression[cursor + 1] === "'") {
          value += "'";
          cursor += 2;
          continue;
        }
        if (current === "'") break;
        value += current;
        cursor += 1;
      }
      if (cursor >= expression.length) {
        throw new GateError(`unterminated string literal in condition: ${expression}`);
      }
      tokens.push({ type: 'literal', value });
      index = cursor + 1;
      continue;
    }
    const identifier = expression.slice(index).match(/^[A-Za-z_][A-Za-z0-9_.]*/);
    if (identifier) {
      tokens.push({ type: 'identifier', value: identifier[0] });
      index += identifier[0].length;
      continue;
    }
    throw new GateError(`unexpected character "${character}" in condition: ${expression}`);
  }
  return tokens;
}

function truthy(value) {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string') return value !== '';
  return Boolean(value);
}

// A path-filtered job carries `if: needs.changes.outputs.ios == 'true'`, so the
// gate has to read that output instead of refusing the condition. It is read
// strictly: an output that is missing, empty or belongs to a job outside the
// gate's own `needs:` list is an error, never a silent "false". A `changes` job
// that died before writing its outputs would otherwise turn every native build
// into an "expected skip" and hand back a green run in which nothing was built.
function resolveNeedsOutput(name, needs) {
  const parts = name.split('.');
  if (parts.length !== 4 || parts[0] !== 'needs' || parts[2] !== 'outputs') {
    throw new GateError(`the release gate only reads needs.<job>.outputs.<name>: ${name}`);
  }
  const jobName = parts[1];
  const key = parts[3];
  const entry = needs === null || typeof needs !== 'object' ? undefined : needs[jobName];
  if (entry === null || typeof entry !== 'object') {
    throw new GateError(`condition reads ${name} but job "${jobName}" is not in the release gate needs list`);
  }
  const outputs = entry.outputs;
  const value = outputs === null || typeof outputs !== 'object' ? undefined : outputs[key];
  if (typeof value !== 'string' || value === '') {
    throw new GateError(`condition reads ${name} but job "${jobName}" reported no such output`);
  }
  return value;
}

export function evaluateCondition(expression, context, needs = {}) {
  const source = stripExpression(expression ?? '');
  if (source === '') return true;
  const tokens = tokenize(source);
  let position = 0;

  const peek = () => tokens[position];
  const eat = (type, value) => {
    const token = peek();
    if (!token || token.type !== type || (value !== undefined && token.value !== value)) {
      throw new GateError(`cannot parse condition: ${source}`);
    }
    position += 1;
    return token;
  };

  const parsePrimary = () => {
    const token = peek();
    if (!token) throw new GateError(`unexpected end of condition: ${source}`);
    if (token.type === '(') {
      position += 1;
      const value = parseOr();
      eat(')');
      return value;
    }
    if (token.type === '!') {
      position += 1;
      return !truthy(parsePrimary());
    }
    if (token.type === 'literal') {
      position += 1;
      return token.value;
    }
    if (token.type === 'identifier') {
      position += 1;
      const name = token.value;
      if (name === 'always') {
        eat('(');
        eat(')');
        return true;
      }
      if (name === 'startsWith') {
        eat('(');
        const first = parseOr();
        eat(',');
        const second = parseOr();
        eat(')');
        if (typeof first !== 'string' || typeof second !== 'string') {
          throw new GateError(`startsWith() needs strings: ${source}`);
        }
        return first.startsWith(second);
      }
      if (name === 'true') return true;
      if (name === 'false') return false;
      if (name.startsWith('needs.')) {
        return resolveNeedsOutput(name, needs);
      }
      if (CONTEXT_KEYS.has(name)) {
        const value = context[name];
        return typeof value === 'string' ? value : '';
      }
      throw new GateError(`condition uses a value the release gate cannot evaluate: ${name}`);
    }
    throw new GateError(`cannot parse condition: ${source}`);
  };

  const parseComparison = () => {
    const left = parsePrimary();
    const token = peek();
    if (token && token.type === 'operator' && (token.value === '==' || token.value === '!=')) {
      position += 1;
      const right = parsePrimary();
      const equal = String(left) === String(right);
      return token.value === '==' ? equal : !equal;
    }
    return left;
  };

  const parseAnd = () => {
    let value = parseComparison();
    while (peek() && peek().type === 'operator' && peek().value === '&&') {
      position += 1;
      const right = parseComparison();
      value = truthy(value) && truthy(right);
    }
    return value;
  };

  function parseOr() {
    let value = parseAnd();
    while (peek() && peek().type === 'operator' && peek().value === '||') {
      position += 1;
      const right = parseAnd();
      value = truthy(value) || truthy(right);
    }
    return value;
  }

  const result = parseOr();
  if (position !== tokens.length) {
    throw new GateError(`condition has trailing tokens: ${source}`);
  }
  return truthy(result);
}

// --- gate --------------------------------------------------------------------

export function evaluateReleaseGate({ jobs, needs, context }) {
  if (!(jobs instanceof Map)) {
    throw new GateError('jobs must be a Map of job name to parsed condition');
  }
  if (needs === null || typeof needs !== 'object' || Array.isArray(needs)) {
    throw new GateError('needs JSON is not an object');
  }
  const failures = [];
  const notes = [];
  const rows = [];

  const declaredJobs = [...jobs.keys()].filter((name) => name !== GATE_JOB);
  for (const jobName of declaredJobs) {
    if (!(jobName in needs)) {
      failures.push(`${jobName}: declared in the workflow but missing from the release gate needs list`);
    }
  }
  for (const jobName of Object.keys(needs)) {
    if (!jobs.has(jobName) && jobName !== GATE_JOB) {
      failures.push(`${jobName}: in the release gate needs list but not declared in the workflow`);
    }
  }

  for (const jobName of Object.keys(needs).sort()) {
    const details = needs[jobName];
    const declaration = jobs.get(jobName);
    const result = details === null || typeof details !== 'object' ? undefined : details.result;
    const expectedToRun = declaration ? evaluateCondition(declaration.condition, context, needs) : true;
    if (expectedToRun) {
      if (result === 'success') {
        rows.push(`ok        ${jobName} (success)`);
      } else {
        const event = context['github.event_name'] || 'unknown event';
        const ref = context['github.ref'] || 'unknown ref';
        failures.push(`${jobName}: expected to run on ${event} ${ref} but reported ${result ?? 'no result'}`);
        rows.push(`FAIL      ${jobName} (${result ?? 'no result'}, expected to run)`);
      }
      continue;
    }
    if (result === 'skipped') {
      notes.push(
        `${jobName}: skipped as its "if:" condition is false on `
        + `${context['github.event_name'] || 'unknown event'} ${context['github.ref'] || 'unknown ref'}`,
      );
      rows.push(`skipped*  ${jobName} (condition false, as expected)`);
      continue;
    }
    if (result === 'success') {
      rows.push(`ok        ${jobName} (success)`);
      continue;
    }
    failures.push(`${jobName}: reported ${result ?? 'no result'} although its condition was false; a failed or cancelled job never passes the gate`);
    rows.push(`FAIL      ${jobName} (${result ?? 'no result'}, condition false)`);
  }

  return { ok: failures.length === 0, failures, notes, rows };
}

export function readNeeds(env = process.env) {
  const raw = env.NEEDS_JSON;
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw new GateError('NEEDS_JSON is empty; the gate needs toJSON(needs) from the workflow');
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (error) {
    throw new GateError(`cannot parse NEEDS_JSON: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new GateError('NEEDS_JSON is not an object');
  }
  return data;
}

export function main({ env = process.env, stdout = process.stdout, stderr = process.stderr } = {}) {
  const workflowFile = env.CI_WORKFLOW_FILE || DEFAULT_WORKFLOW;
  if (!existsSync(workflowFile)) {
    throw new GateError(`workflow file not found: ${workflowFile}`);
  }
  const jobs = parseWorkflowJobs(readFileSync(workflowFile, 'utf8'));
  const needs = readNeeds(env);
  const context = {
    'github.event_name': env.GITHUB_EVENT_NAME ?? '',
    'github.ref': env.GITHUB_REF ?? '',
    'github.ref_name': env.GITHUB_REF_NAME ?? '',
  };
  const outcome = evaluateReleaseGate({ jobs, needs, context });
  stdout.write(`release gate context: event=${context['github.event_name']} ref=${context['github.ref']}\n`);
  for (const row of outcome.rows) stdout.write(`  ${row}\n`);
  for (const note of outcome.notes) stdout.write(`note: ${note}\n`);
  if (!outcome.ok) {
    stderr.write(`Release gate failed: ${outcome.failures.join('; ')}\n`);
    return 1;
  }
  stdout.write(`Release gate passed: ${Object.keys(needs).length} required jobs accounted for.\n`);
  return 0;
}

const invokedDirectly = process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) {
  try {
    process.exitCode = main();
  } catch (error) {
    process.stderr.write(`release gate error: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
