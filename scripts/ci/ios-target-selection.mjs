#!/usr/bin/env node
// Selects the single iOS application target of the Expo-generated project.
//
// The compile gate must build the app itself, not whichever scheme
// `xcodebuild -list` happened to print first: CocoaPods adds its own schemes
// (a pod named `boost` produces a `boost` scheme), test bundles and extensions
// are schemes too, and the workspace/scheme names follow `expo.name`, so a
// product rename moves them. Selection therefore reads real build settings and
// requires exactly one `com.apple.product-type.application` target inside the
// generated `ios/` directory whose bundle identifier matches `app.json`.
//
// Any ambiguous or inconsistent situation is a hard failure: the gate must not
// guess. See scripts/ci/fixtures/ios-target-selection/scenarios.json for the
// covered layouts.

import { execFileSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const APPLICATION_PRODUCT_TYPE = 'com.apple.product-type.application';
const WORKSPACE_SUFFIX = '.xcworkspace';

export class SelectionError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SelectionError';
  }
}

function describeError(error) {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\s+/g, ' ').trim().slice(0, 300);
}

// xcodebuild prints warnings around its JSON payload, so the payload is cut
// from the first bracket to the last one before parsing.
export function parseJsonPayload(raw, label) {
  const text = typeof raw === 'string' ? raw : '';
  if (text.trim() === '') {
    throw new SelectionError(`${label}: empty xcodebuild output`);
  }
  const firstObject = text.indexOf('{');
  const firstArray = text.indexOf('[');
  const starts = [firstObject, firstArray].filter((index) => index >= 0);
  if (starts.length === 0) {
    throw new SelectionError(`${label}: output is not JSON: ${describeError(text)}`);
  }
  const start = Math.min(...starts);
  const open = text[start];
  const close = open === '{' ? '}' : ']';
  const end = text.lastIndexOf(close);
  if (end <= start) {
    throw new SelectionError(`${label}: truncated JSON output`);
  }
  try {
    return JSON.parse(text.slice(start, end + 1));
  } catch (error) {
    throw new SelectionError(`${label}: cannot parse JSON (${describeError(error)})`);
  }
}

export function parseSchemeList(raw) {
  const data = parseJsonPayload(raw, 'xcodebuild -list');
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new SelectionError('xcodebuild -list: unexpected JSON shape');
  }
  const schemes = data.workspace?.schemes ?? data.project?.schemes;
  if (!Array.isArray(schemes)) {
    throw new SelectionError('xcodebuild -list: no scheme list in output');
  }
  const unique = new Set();
  for (const scheme of schemes) {
    if (typeof scheme === 'string' && scheme.trim() !== '') {
      unique.add(scheme.trim());
    }
  }
  return [...unique];
}

// `xcodebuild -list -json -project` names the targets of one project without
// building anything. The pods project's target names are exactly the names of
// the schemes CocoaPods injects into the workspace, so one cheap call replaces
// a per-scheme `-showBuildSettings` probe for every pod (30-60 s each).
export function parseProjectTargets(raw) {
  const data = parseJsonPayload(raw, 'xcodebuild -list -project');
  if (data === null || typeof data !== 'object' || Array.isArray(data)) {
    throw new SelectionError('xcodebuild -list -project: unexpected JSON shape');
  }
  const project = data.project;
  if (project === null || typeof project !== 'object' || Array.isArray(project)) {
    throw new SelectionError('xcodebuild -list -project: no project section in output');
  }
  const targets = Array.isArray(project.targets) ? project.targets : project.schemes;
  if (!Array.isArray(targets)) {
    throw new SelectionError('xcodebuild -list -project: no target list in output');
  }
  const unique = new Set();
  for (const target of targets) {
    if (typeof target === 'string' && target.trim() !== '') {
      unique.add(target.trim());
    }
  }
  return [...unique];
}

function parseTextBuildSettings(text, label) {
  const entries = [];
  let current = null;
  for (const line of text.split(/\r?\n/)) {
    const header = line.match(/^Build settings for action \S+ and target (.+):$/);
    if (header) {
      current = { target: header[1].trim(), settings: {} };
      entries.push(current);
      continue;
    }
    const assignment = current && line.match(/^\s{2,}([A-Z0-9_]+) = (.*)$/);
    if (assignment) {
      current.settings[assignment[1]] = assignment[2].trim();
    }
  }
  if (entries.length === 0) {
    throw new SelectionError(`${label}: no build settings for any target`);
  }
  return entries;
}

// `-showBuildSettings -json` returns an array of {target, buildSettings} (one
// entry per target of the scheme). Older Xcode answers in a text format that is
// parsed as a fallback instead of failing the gate on the runner's Xcode build.
export function parseBuildSettings(raw, label = 'xcodebuild -showBuildSettings') {
  const text = typeof raw === 'string' ? raw : '';
  if (text.trim() === '') {
    throw new SelectionError(`${label}: empty xcodebuild output`);
  }
  const trimmed = text.trimStart();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    const data = parseJsonPayload(text, label);
    const items = Array.isArray(data) ? data : [data];
    const entries = [];
    for (const item of items) {
      if (item === null || typeof item !== 'object' || Array.isArray(item)) continue;
      const settings = item.buildSettings;
      if (settings === null || typeof settings !== 'object' || Array.isArray(settings)) continue;
      const target = typeof item.target === 'string' && item.target.trim() !== ''
        ? item.target.trim()
        : String(settings.TARGET_NAME ?? '').trim();
      if (target === '') continue;
      entries.push({ target, settings });
    }
    if (entries.length === 0) {
      throw new SelectionError(`${label}: no target build settings in JSON output`);
    }
    return entries;
  }
  return parseTextBuildSettings(text, label);
}

export function isApplicationTarget(settings) {
  if (settings === null || typeof settings !== 'object') return false;
  if (settings.PRODUCT_TYPE !== APPLICATION_PRODUCT_TYPE) return false;
  const wrapper = settings.WRAPPER_EXTENSION;
  if (typeof wrapper === 'string' && wrapper.trim() !== '' && wrapper.trim() !== 'app') {
    return false;
  }
  return true;
}

function isInsideDirectory(directory, root) {
  if (typeof directory !== 'string' || directory.trim() === '') return false;
  if (typeof root !== 'string' || root.trim() === '') return false;
  const child = path.resolve(directory);
  const parent = path.resolve(root);
  const relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function isPodsProject(projectDir) {
  return typeof projectDir === 'string' && /(^|[\\/])Pods([\\/]|$)/.test(projectDir);
}

// Prefers the app's own scheme over an alias that happens to build the same
// target; the target itself is already known to be unique.
function preferScheme(candidates) {
  const sorted = [...candidates].sort((left, right) =>
    left.scheme.localeCompare(right.scheme) || left.workspace.localeCompare(right.workspace));
  return sorted.find((candidate) => candidate.scheme === candidate.target)
    ?? sorted.find((candidate) => candidate.scheme === candidate.productName)
    ?? sorted[0];
}

function formatDiagnostics(diagnostics) {
  if (diagnostics.length === 0) return '';
  return `\nDiagnostics:\n${diagnostics.map((line) => `  - ${line}`).join('\n')}`;
}

export function selectIosTarget({
  workspaceNames,
  iosDir,
  expectedBundleIdentifier,
  expectedAppName,
  listSchemes,
  showBuildSettings,
  podsTargetNames = [],
}) {
  const workspaces = [...new Set(workspaceNames ?? [])].sort();
  if (workspaces.length === 0) {
    throw new SelectionError(`no ${WORKSPACE_SUFFIX} found in ${iosDir ?? 'the generated ios directory'}`);
  }
  if (typeof expectedBundleIdentifier !== 'string' || expectedBundleIdentifier.trim() === '') {
    throw new SelectionError('expected bundle identifier is empty; check app.json expo.ios.bundleIdentifier');
  }

  const diagnostics = [];
  const note = (line) => {
    if (!diagnostics.includes(line)) diagnostics.push(line);
  };

  // CocoaPods puts its own schemes into the workspace — the aggregate
  // `Pods-<app>` scheme and, in many projects, one scheme per pod — and every
  // probe of a scheme parses the whole generated project. On the run that
  // measured 37m35s this step spent 554 s probing `Loomed` and `Pods-Loomed`
  // alone, which is work that cannot find an application target: the pods
  // aggregate and pod targets are libraries by construction. Their names come
  // from the pods project itself, so those schemes are skipped without a probe.
  // The skip is only a hint that removes work, never changes the answer: if the
  // narrowed scan finds no application target, every scheme is probed as before.
  const podSchemes = new Set();
  if (Array.isArray(podsTargetNames)) {
    for (const name of podsTargetNames) {
      if (typeof name === 'string' && name.trim() !== '') podSchemes.add(name.trim());
    }
  }
  const isCocoaPodsScheme = (scheme) => podSchemes.has(scheme) || /^Pods([-_]|$)/.test(scheme);
  let skippedPodSchemes = 0;

  const scan = (skipPodSchemes) => {
    const found = [];
    for (const workspace of workspaces) {
      let schemes;
      try {
        schemes = listSchemes(workspace);
      } catch (error) {
        note(`${workspace}: ${describeError(error)}`);
        continue;
      }
      if (!Array.isArray(schemes) || schemes.length === 0) {
        note(`${workspace}: xcodebuild -list reported no schemes`);
        continue;
      }
      for (const scheme of schemes) {
        if (skipPodSchemes && isCocoaPodsScheme(scheme)) {
          note(`${workspace} scheme ${scheme}: skipped CocoaPods scheme without probing it`);
          skippedPodSchemes += 1;
          continue;
        }
        let entries;
        try {
          entries = showBuildSettings(workspace, scheme);
        } catch (error) {
          note(`${workspace} scheme ${scheme}: ${describeError(error)}`);
          continue;
        }
        for (const entry of entries) {
          if (!isApplicationTarget(entry.settings)) continue;
          const projectDir = String(entry.settings.PROJECT_DIR ?? '');
          if (isPodsProject(projectDir)) {
            note(`${workspace} scheme ${scheme}: skipped CocoaPods target ${entry.target}`);
            continue;
          }
          if (iosDir && !isInsideDirectory(projectDir, iosDir)) {
            note(
              `${workspace} scheme ${scheme}: target ${entry.target} belongs to ${projectDir || 'an unknown project'}, `
              + `outside ${iosDir}`,
            );
            continue;
          }
          found.push({
            workspace,
            scheme,
            target: entry.target,
            bundleIdentifier: String(entry.settings.PRODUCT_BUNDLE_IDENTIFIER ?? '').trim(),
            productName: String(entry.settings.PRODUCT_NAME ?? entry.target).trim(),
            projectDir,
          });
        }
      }
    }
    return found;
  };

  let applicationTargets = scan(true);
  if (applicationTargets.length === 0 && skippedPodSchemes > 0) {
    note('no application target after skipping CocoaPods schemes; probing every scheme');
    applicationTargets = scan(false);
  }

  if (applicationTargets.length === 0) {
    throw new SelectionError(
      `no iOS application target (${APPLICATION_PRODUCT_TYPE}) found in ${workspaces.join(', ')}${formatDiagnostics(diagnostics)}`,
    );
  }

  const distinctTargets = new Map();
  for (const candidate of applicationTargets) {
    const key = `${candidate.workspace}::${candidate.target}`;
    if (!distinctTargets.has(key)) distinctTargets.set(key, []);
    distinctTargets.get(key).push(candidate);
  }
  if (distinctTargets.size > 1) {
    const listed = [...distinctTargets.values()]
      .map((group) => group[0])
      .map((candidate) => `  - ${candidate.workspace} scheme ${candidate.scheme} -> target ${candidate.target} `
        + `(${candidate.bundleIdentifier || 'no bundle identifier'})`)
      .join('\n');
    throw new SelectionError(
      `more than one iOS application target found; refusing to guess which one is the app:\n${listed}`,
    );
  }

  const selected = preferScheme([...distinctTargets.values()][0]);
  const expected = expectedBundleIdentifier.trim();
  if (selected.bundleIdentifier === '') {
    throw new SelectionError(
      `target ${selected.target} (${selected.workspace}, scheme ${selected.scheme}) has no PRODUCT_BUNDLE_IDENTIFIER`,
    );
  }
  if (selected.bundleIdentifier !== expected) {
    throw new SelectionError(
      `target ${selected.target} (${selected.workspace}, scheme ${selected.scheme}) uses bundle identifier `
      + `"${selected.bundleIdentifier}", expected "${expected}" from app.json`,
    );
  }

  return {
    workspace: selected.workspace,
    scheme: selected.scheme,
    target: selected.target,
    bundleIdentifier: selected.bundleIdentifier,
    productName: selected.productName,
    expectedBundleIdentifier: expected,
    expectedAppName: expectedAppName ?? '',
    schemesConsidered: applicationTargets.length,
    skippedPodSchemes,
    diagnostics,
  };
}

export function discoverWorkspaces(iosDir) {
  let entries;
  try {
    entries = readdirSync(iosDir, { withFileTypes: true });
  } catch (error) {
    throw new SelectionError(`cannot read ${iosDir}: ${describeError(error)}`);
  }
  return entries
    .filter((entry) => entry.name.endsWith(WORKSPACE_SUFFIX))
    .map((entry) => entry.name)
    .sort();
}

export function createXcodebuildRunner({ cwd, exec = execFileSync } = {}) {
  const run = (args) => {
    try {
      return exec('xcodebuild', args, {
        cwd,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      const stderr = String(error?.stderr ?? '').trim().split(/\r?\n/).slice(-3).join(' | ');
      throw new SelectionError(`xcodebuild ${args.join(' ')} failed${stderr ? `: ${stderr}` : ''}`);
    }
  };
  return {
    listSchemes: (workspace) => parseSchemeList(run(['-workspace', workspace, '-list', '-json'])),
    listProjectTargets: (project) => parseProjectTargets(run(['-project', project, '-list', '-json'])),
    showBuildSettings: (workspace, scheme) => parseBuildSettings(
      run(['-workspace', workspace, '-scheme', scheme, '-showBuildSettings', '-json', '-sdk', 'iphonesimulator']),
      `xcodebuild -showBuildSettings for ${workspace} scheme ${scheme}`,
    ),
  };
}

// Target names of the CocoaPods projects under `Pods/`. Any problem here
// returns an empty list: the selector then probes every scheme exactly as it
// did before, so a missing or unreadable pods project costs time, not accuracy.
export function discoverPodsTargets(iosDir, runner) {
  const podsDir = path.join(iosDir, 'Pods');
  let entries;
  try {
    entries = readdirSync(podsDir, { withFileTypes: true });
  } catch {
    return [];
  }
  const projects = entries
    .filter((entry) => entry.name.endsWith('.xcodeproj'))
    .map((entry) => entry.name)
    .sort();
  const names = [];
  for (const project of projects) {
    try {
      names.push(...runner.listProjectTargets(path.join(podsDir, project)));
    } catch {
      return [];
    }
  }
  return names;
}


function readFileOrThrow(file, label) {
  if (!existsSync(file)) {
    throw new SelectionError(`${label} not found: ${file}`);
  }
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    throw new SelectionError(`cannot read ${label} ${file}: ${describeError(error)}`);
  }
}

export function readAppConfig(appJsonPath) {
  const raw = readFileOrThrow(appJsonPath, 'app.json');
  let data;
  try {
    data = JSON.parse(raw);
  } catch (error) {
    throw new SelectionError(`cannot parse ${appJsonPath}: ${describeError(error)}`);
  }
  const ios = data?.expo?.ios ?? {};
  return {
    name: typeof data?.expo?.name === 'string' ? data.expo.name.trim() : '',
    bundleIdentifier: typeof ios.bundleIdentifier === 'string' ? ios.bundleIdentifier.trim() : '',
  };
}

function parseArguments(argv) {
  const options = {
    iosDir: 'medchat-v2/mobile/ios',
    appJson: 'medchat-v2/mobile/app.json',
    githubOutput: process.env.GITHUB_OUTPUT ?? '',
    expectedBundleIdentifier: '',
  };
  for (let index = 0; index < argv.length; index += 1) {
    const argument = argv[index];
    const nextValue = () => {
      const value = argv[index + 1];
      if (value === undefined || value.startsWith('--')) {
        throw new SelectionError(`${argument} needs a value`);
      }
      index += 1;
      return value;
    };
    switch (argument) {
      case '--ios-dir':
        options.iosDir = nextValue();
        break;
      case '--app-json':
        options.appJson = nextValue();
        break;
      case '--github-output':
        options.githubOutput = nextValue();
        break;
      case '--expected-bundle-id':
        options.expectedBundleIdentifier = nextValue();
        break;
      case '--help':
        options.help = true;
        break;
      default:
        throw new SelectionError(`unknown argument: ${argument}`);
    }
  }
  return options;
}

function writeGithubOutputs(file, outputs) {
  if (!file) return;
  const lines = [];
  for (const [key, value] of Object.entries(outputs)) {
    const text = String(value ?? '');
    if (text === '' || /[\r\n]/.test(text)) {
      throw new SelectionError(`cannot write ${key} to GITHUB_OUTPUT: empty or multi-line value`);
    }
    lines.push(`${key}=${text}`);
  }
  appendFileSync(file, `${lines.join('\n')}\n`, 'utf8');
}

export function main(argv = process.argv.slice(2), env = process.env) {
  const options = parseArguments(argv);
  if (options.help) {
    process.stdout.write(
      'usage: node scripts/ci/ios-target-selection.mjs '
      + '[--ios-dir medchat-v2/mobile/ios] [--app-json medchat-v2/mobile/app.json] '
      + '[--github-output FILE] [--expected-bundle-id ID]\n',
    );
    return 0;
  }
  if (!existsSync(options.iosDir)) {
    throw new SelectionError(`generated ios directory not found: ${options.iosDir}`);
  }
  const appConfig = readAppConfig(options.appJson);
  const expectedBundleIdentifier = options.expectedBundleIdentifier.trim() || appConfig.bundleIdentifier;
  const runner = createXcodebuildRunner({ cwd: path.resolve(options.iosDir) });
  const selection = selectIosTarget({
    workspaceNames: discoverWorkspaces(options.iosDir),
    iosDir: options.iosDir,
    expectedBundleIdentifier,
    expectedAppName: appConfig.name,
    podsTargetNames: discoverPodsTargets(options.iosDir, runner),
    listSchemes: runner.listSchemes,
    showBuildSettings: runner.showBuildSettings,
  });
  writeGithubOutputs(options.githubOutput || env.GITHUB_OUTPUT || '', {
    workspace: selection.workspace,
    scheme: selection.scheme,
    target: selection.target,
    bundle_identifier: selection.bundleIdentifier,
  });
  for (const line of selection.diagnostics) {
    process.stdout.write(`note: ${line}\n`);
  }
  process.stdout.write(`${JSON.stringify(selection, null, 2)}\n`);
  process.stdout.write(
    `selected workspace=${selection.workspace} scheme=${selection.scheme} `
    + `target=${selection.target} bundle=${selection.bundleIdentifier} `
    + `skipped_pods_schemes=${selection.skippedPodSchemes}\n`,
  );
  return 0;
}

const invokedDirectly = process.argv[1] !== undefined
  && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (invokedDirectly) {
  try {
    process.exitCode = main();
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`ios target selection failed: ${message}\n`);
    process.exitCode = 1;
  }
}
