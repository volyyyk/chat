import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  SelectionError,
  discoverPodsTargets,
  isApplicationTarget,
  main,
  parseBuildSettings,
  parseJsonPayload,
  parseProjectTargets,
  parseSchemeList,
  selectIosTarget,
} from '../ios-target-selection.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const fixturesDir = path.join(here, '..', 'fixtures', 'ios-target-selection');
const scenarios = JSON.parse(readFileSync(path.join(fixturesDir, 'scenarios.json'), 'utf8'));
const iosDir = '/repo/medchat-v2/mobile/ios';

function fakeRunner(scenario) {
  return {
    listSchemes(workspace) {
      const override = scenario.listByWorkspace?.[workspace];
      const payload = override ?? scenario.list ?? '';
      const error = scenario.listErrors?.[workspace];
      if (error) throw new SelectionError(error);
      if (typeof payload !== 'string') {
        throw new SelectionError(`no -list fixture for ${workspace}`);
      }
      return parseSchemeList(payload);
    },
    showBuildSettings(workspace, scheme) {
      const key = `${workspace}||${scheme}`;
      const error = scenario.buildSettingsErrors?.[key];
      if (error) throw new SelectionError(error);
      const payload = scenario.buildSettings?.[key];
      if (payload === undefined) {
        throw new SelectionError(`no -showBuildSettings fixture for ${key}`);
      }
      return parseBuildSettings(payload, `xcodebuild -showBuildSettings for ${workspace} scheme ${scheme}`);
    },
  };
}

for (const scenario of scenarios) {
  test(`scenario: ${scenario.name}`, () => {
    const runner = fakeRunner(scenario);
    const run = () => selectIosTarget({
      workspaceNames: scenario.workspaces,
      iosDir,
      expectedBundleIdentifier: scenario.expectedBundleIdentifier,
      listSchemes: runner.listSchemes,
      showBuildSettings: runner.showBuildSettings,
    });
    if (scenario.expect.ok) {
      const selection = run();
      assert.equal(selection.workspace, scenario.expect.workspace, 'workspace');
      assert.equal(selection.scheme, scenario.expect.scheme, 'scheme');
      assert.equal(selection.target, scenario.expect.target, 'target');
      assert.equal(selection.bundleIdentifier, scenario.expectedBundleIdentifier);
    } else {
      assert.throws(run, (error) => {
        assert.ok(error instanceof SelectionError, `expected SelectionError, got ${error}`);
        assert.match(error.message, new RegExp(scenario.expect.error.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
        return true;
      });
    }
  });
}

test('parseSchemeList accepts a workspace list and drops blanks and duplicates', () => {
  assert.deepEqual(
    parseSchemeList('{"workspace":{"schemes":["Loomed","Loomed","","  ","boost"]}}'),
    ['Loomed', 'boost'],
  );
});

test('parseSchemeList accepts a project list', () => {
  assert.deepEqual(
    parseSchemeList('{"project":{"configurations":["Debug"],"targets":["Loomed"],"schemes":["Loomed"]}}'),
    ['Loomed'],
  );
});

test('parseSchemeList ignores warnings printed around the payload', () => {
  const raw = 'warning: Run script build phase will be run during every build\n{"workspace":{"schemes":["Loomed"]}}\n';
  assert.deepEqual(parseSchemeList(raw), ['Loomed']);
});

test('parseJsonPayload rejects empty and truncated output', () => {
  assert.throws(() => parseJsonPayload('', 'xcodebuild'), /empty xcodebuild output/);
  assert.throws(() => parseJsonPayload('{"workspace":', 'xcodebuild'), /truncated JSON output/);
  assert.throws(() => parseJsonPayload('not json at all', 'xcodebuild'), /not JSON/);
});

test('parseBuildSettings reads the JSON array form', () => {
  const entries = parseBuildSettings(JSON.stringify([
    { action: 'build', target: 'Loomed', buildSettings: { PRODUCT_TYPE: 'com.apple.product-type.application' } },
  ]));
  assert.equal(entries.length, 1);
  assert.equal(entries[0].target, 'Loomed');
  assert.equal(entries[0].settings.PRODUCT_TYPE, 'com.apple.product-type.application');
});

test('parseBuildSettings reads the single-object form and falls back to TARGET_NAME', () => {
  const entries = parseBuildSettings(JSON.stringify({
    action: 'build',
    buildSettings: { TARGET_NAME: 'Loomed', PRODUCT_TYPE: 'com.apple.product-type.application' },
  }));
  assert.equal(entries[0].target, 'Loomed');
});

test('parseBuildSettings reads the text form with several targets', () => {
  const raw = [
    'Build settings for action build and target Loomed:',
    '    PRODUCT_TYPE = com.apple.product-type.application',
    '    PRODUCT_BUNDLE_IDENTIFIER = medchat.rn',
    'Build settings for action build and target LoomedTests:',
    '    PRODUCT_TYPE = com.apple.product-type.bundle.unit-test',
    '',
  ].join('\n');
  const entries = parseBuildSettings(raw);
  assert.deepEqual(entries.map((entry) => entry.target), ['Loomed', 'LoomedTests']);
  assert.equal(entries[0].settings.PRODUCT_BUNDLE_IDENTIFIER, 'medchat.rn');
});

test('parseBuildSettings rejects empty and meaningless output', () => {
  assert.throws(() => parseBuildSettings(''), /empty xcodebuild output/);
  assert.throws(() => parseBuildSettings('xcodebuild: error: boom'), /no build settings for any target/);
  assert.throws(() => parseBuildSettings('[]'), /no target build settings/);
});

test('isApplicationTarget accepts only the application product type', () => {
  assert.equal(isApplicationTarget({ PRODUCT_TYPE: 'com.apple.product-type.application' }), true);
  assert.equal(isApplicationTarget({ PRODUCT_TYPE: 'com.apple.product-type.application', WRAPPER_EXTENSION: 'app' }), true);
  assert.equal(isApplicationTarget({ PRODUCT_TYPE: 'com.apple.product-type.application', WRAPPER_EXTENSION: 'appex' }), false);
  assert.equal(isApplicationTarget({ PRODUCT_TYPE: 'com.apple.product-type.app-extension' }), false);
  assert.equal(isApplicationTarget({ PRODUCT_TYPE: 'com.apple.product-type.bundle.unit-test' }), false);
  assert.equal(isApplicationTarget({ PRODUCT_TYPE: 'com.apple.product-type.framework' }), false);
  assert.equal(isApplicationTarget({ PRODUCT_TYPE: 'com.apple.product-type.library.static' }), false);
  assert.equal(isApplicationTarget({ PRODUCT_TYPE: 'com.apple.product-type.application.on-demand-install-capable' }), false);
  assert.equal(isApplicationTarget(undefined), false);
});

test('selectIosTarget requires a bundle identifier to compare against', () => {
  assert.throws(
    () => selectIosTarget({ workspaceNames: ['Loomed.xcworkspace'], iosDir, expectedBundleIdentifier: '' }),
    /expected bundle identifier is empty/,
  );
});

test('selectIosTarget reports an empty ios directory as missing workspaces', () => {
  assert.throws(
    () => selectIosTarget({ workspaceNames: [], iosDir, expectedBundleIdentifier: 'medchat.rn' }),
    /no \.xcworkspace found in \/repo\/medchat-v2\/mobile\/ios/,
  );
});

function writeFakeXcodebuild(file, fixtureDir) {
  const script = `#!${process.execPath}
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const dir = ${JSON.stringify(fixtureDir)};
const value = (flag) => {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
};
// Real xcodebuild resolves -workspace against its cwd and fails when the
// directory is missing; the fake must do the same so the runner's cwd is
// actually exercised.
const workspaceArg = value('-workspace');
if (workspaceArg && !fs.existsSync(workspaceArg)) {
  process.stderr.write("xcodebuild: error: '" + workspaceArg + "' does not exist.\\n");
  process.exit(1);
}
const projectArg = value('-project');
if (projectArg && !fs.existsSync(projectArg)) {
  process.stderr.write("xcodebuild: error: '" + projectArg + "' does not exist.\\n");
  process.exit(1);
}
if (args.includes('-list') && projectArg) {
  const file = path.join(dir, 'project-list.json');
  if (!fs.existsSync(file)) {
    process.stderr.write('xcodebuild: error: no project target fixture\\n');
    process.exit(1);
  }
  process.stdout.write(fs.readFileSync(file, 'utf8'));
  process.exit(0);
}
if (args.includes('-list')) {
  process.stdout.write(fs.readFileSync(path.join(dir, 'list.json'), 'utf8'));
  process.exit(0);
}
if (args.includes('-showBuildSettings')) {
  const scheme = value('-scheme');
  const file = path.join(dir, 'show-' + scheme + '.json');
  if (!fs.existsSync(file)) {
    process.stderr.write('xcodebuild: error: unknown scheme ' + scheme + '\\n');
    process.exit(1);
  }
  process.stdout.write(fs.readFileSync(file, 'utf8'));
  process.exit(0);
}
process.stderr.write('xcodebuild: error: unsupported invocation ' + args.join(' ') + '\\n');
process.exit(2);
`;
  writeFileSync(file, script, 'utf8');
  chmodSync(file, 0o755);
}

function appTarget(target, bundle) {
  return JSON.stringify([{
    action: 'build',
    target,
    buildSettings: {
      PRODUCT_NAME: target,
      PRODUCT_TYPE: 'com.apple.product-type.application',
      PRODUCT_BUNDLE_IDENTIFIER: bundle,
      WRAPPER_EXTENSION: 'app',
      PROJECT_DIR: '',
    },
  }]);
}

test('main writes GITHUB_OUTPUT from a real xcodebuild invocation', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'ios-cli-'));
  const ios = path.join(root, 'mobile', 'ios');
  mkdirSync(path.join(ios, 'Loomed.xcworkspace'), { recursive: true });
  const binDir = path.join(root, 'bin');
  const fixtureDir = path.join(root, 'xcodebuild-output');
  mkdirSync(binDir);
  mkdirSync(fixtureDir);
  writeFileSync(path.join(fixtureDir, 'list.json'), '{"workspace":{"schemes":["boost","Loomed"]}}', 'utf8');
  writeFileSync(path.join(fixtureDir, 'show-Loomed.json'), appTarget('Loomed', 'medchat.rn').replace('"PROJECT_DIR":""', `"PROJECT_DIR":${JSON.stringify(ios)}`), 'utf8');
  writeFileSync(path.join(fixtureDir, 'show-boost.json'), JSON.stringify([{
    target: 'boost',
    buildSettings: { PRODUCT_TYPE: 'com.apple.product-type.library.static', PROJECT_DIR: path.join(ios, 'Pods') },
  }]), 'utf8');
  const fakeXcodebuild = path.join(binDir, 'xcodebuild');
  writeFakeXcodebuild(fakeXcodebuild, fixtureDir);
  const appJson = path.join(root, 'app.json');
  writeFileSync(appJson, JSON.stringify({ expo: { name: 'Loomed', ios: { bundleIdentifier: 'medchat.rn' } } }), 'utf8');
  const githubOutput = path.join(root, 'github-output.txt');
  const originalPath = process.env.PATH;
  const originalWrite = process.stdout.write;
  process.stdout.write = () => true;
  try {
    process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ''}`;
    const code = main(['--ios-dir', ios, '--app-json', appJson, '--github-output', githubOutput]);
    assert.equal(code, 0);
  } finally {
    process.env.PATH = originalPath;
    process.stdout.write = originalWrite;
  }
  const written = readFileSync(githubOutput, 'utf8').trim().split('\n');
  assert.deepEqual(written, [
    'workspace=Loomed.xcworkspace',
    'scheme=Loomed',
    'target=Loomed',
    'bundle_identifier=medchat.rn',
  ]);
});

test('main fails with a clear message when xcodebuild reports no application', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'ios-cli-fail-'));
  const ios = path.join(root, 'mobile', 'ios');
  mkdirSync(path.join(ios, 'Loomed.xcworkspace'), { recursive: true });
  const binDir = path.join(root, 'bin');
  const fixtureDir = path.join(root, 'xcodebuild-output');
  mkdirSync(binDir);
  mkdirSync(fixtureDir);
  writeFileSync(path.join(fixtureDir, 'list.json'), '{"workspace":{"schemes":["boost"]}}', 'utf8');
  writeFileSync(path.join(fixtureDir, 'show-boost.json'), JSON.stringify([{
    target: 'boost',
    buildSettings: { PRODUCT_TYPE: 'com.apple.product-type.library.static', PROJECT_DIR: path.join(ios, 'Pods') },
  }]), 'utf8');
  writeFakeXcodebuild(path.join(binDir, 'xcodebuild'), fixtureDir);
  const appJson = path.join(root, 'app.json');
  writeFileSync(appJson, JSON.stringify({ expo: { name: 'Loomed', ios: { bundleIdentifier: 'medchat.rn' } } }), 'utf8');
  const githubOutput = path.join(root, 'github-output.txt');
  const originalPath = process.env.PATH;
  const originalWrite = process.stdout.write;
  process.stdout.write = () => true;
  try {
    process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ''}`;
    assert.throws(
      () => main(['--ios-dir', ios, '--app-json', appJson, '--github-output', githubOutput]),
      /no iOS application target/,
    );
  } finally {
    process.env.PATH = originalPath;
    process.stdout.write = originalWrite;
  }
  assert.throws(() => readFileSync(githubOutput, 'utf8'), /ENOENT/);
});

test('main fails when app.json exists but has no ios bundle identifier', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'ios-cli-bundle-'));
  const ios = path.join(root, 'mobile', 'ios');
  mkdirSync(path.join(ios, 'Loomed.xcworkspace'), { recursive: true });
  const appJson = path.join(root, 'app.json');
  writeFileSync(appJson, JSON.stringify({ expo: { name: 'Loomed' } }), 'utf8');
  assert.throws(
    () => main(['--ios-dir', ios, '--app-json', appJson]),
    /expected bundle identifier is empty/,
  );
});

test('main fails when the generated ios directory is absent', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'ios-cli-missing-'));
  assert.throws(
    () => main(['--ios-dir', path.join(root, 'missing'), '--app-json', path.join(here, '..', 'fixtures', 'ios-target-selection', 'scenarios.json')]),
    /generated ios directory not found/,
  );
});

test('the CLI exits non-zero through the module entry point', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'ios-entry-'));
  const script = path.join(here, '..', 'ios-target-selection.mjs');
  const result = (() => {
    try {
      execFileSync(process.execPath, [script, '--ios-dir', path.join(root, 'missing')], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      return { status: 0, stderr: '' };
    } catch (error) {
      return { status: error.status ?? 1, stderr: String(error.stderr ?? '') };
    }
  })();
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /ios target selection failed: generated ios directory not found/);
});

test('parseProjectTargets reads the pods project target list', () => {
  const raw = 'note: Using the new build system\n{"project":{"targets":["boost","Yoga"],"schemes":["boost"]}}\n';
  assert.deepEqual(parseProjectTargets(raw), ['boost', 'Yoga']);
  assert.deepEqual(parseProjectTargets('{"project":{"schemes":["Hermes"]}}'), ['Hermes']);
  assert.throws(() => parseProjectTargets('{"workspace":{"schemes":["A"]}}'), /no project section/);
  assert.throws(() => parseProjectTargets('{"project":{}}'), /no target list/);
});

const podsWorkspaceList = '{"workspace":{"schemes":["boost","Loomed"]}}';
const appBuildSettings = JSON.stringify([{
  action: 'build',
  target: 'Loomed',
  buildSettings: {
    PRODUCT_NAME: 'Loomed',
    PRODUCT_TYPE: 'com.apple.product-type.application',
    PRODUCT_BUNDLE_IDENTIFIER: 'medchat.rn',
    WRAPPER_EXTENSION: 'app',
    PROJECT_DIR: '/repo/medchat-v2/mobile/ios',
  },
}]);
const podBuildSettings = JSON.stringify([{
  action: 'build',
  target: 'boost',
  buildSettings: {
    PRODUCT_TYPE: 'com.apple.product-type.library.static',
    PROJECT_DIR: '/repo/medchat-v2/mobile/ios/Pods',
  },
}]);

function probeRecorder(probed) {
  return (workspace, scheme) => {
    probed.push(scheme);
    return parseBuildSettings(scheme === 'Loomed' ? appBuildSettings : podBuildSettings);
  };
}

test('selectIosTarget skips CocoaPods schemes instead of probing each one', () => {
  const probed = [];
  const selection = selectIosTarget({
    workspaceNames: ['Loomed.xcworkspace'],
    iosDir,
    expectedBundleIdentifier: 'medchat.rn',
    podsTargetNames: ['boost'],
    listSchemes: () => parseSchemeList(podsWorkspaceList),
    showBuildSettings: probeRecorder(probed),
  });
  assert.deepEqual(probed, ['Loomed']);
  assert.equal(selection.scheme, 'Loomed');
  assert.ok(
    selection.diagnostics.some((line) => /skipped CocoaPods scheme without probing it/.test(line)),
    'the skipped scheme is reported',
  );
});

test('a wrong pods hint still finds the app by probing every scheme', () => {
  const probed = [];
  const selection = selectIosTarget({
    workspaceNames: ['Loomed.xcworkspace'],
    iosDir,
    expectedBundleIdentifier: 'medchat.rn',
    podsTargetNames: ['Loomed'],
    listSchemes: () => parseSchemeList(podsWorkspaceList),
    showBuildSettings: probeRecorder(probed),
  });
  assert.equal(selection.scheme, 'Loomed');
  assert.equal(probed.at(-1), 'Loomed', 'the fallback scan probes the scheme the hint skipped');
  assert.ok(selection.diagnostics.some((line) => /probing every scheme/.test(line)));
});

test('a wrong pods hint cannot make an empty project look like a passing one', () => {
  assert.throws(
    () => selectIosTarget({
      workspaceNames: ['Loomed.xcworkspace'],
      iosDir,
      expectedBundleIdentifier: 'medchat.rn',
      podsTargetNames: ['boost', 'Loomed'],
      listSchemes: () => parseSchemeList(podsWorkspaceList),
      showBuildSettings: () => parseBuildSettings(podBuildSettings),
    }),
    /no iOS application target/,
  );
});

test('discoverPodsTargets returns nothing when there is no pods project', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'ios-pods-none-'));
  const runner = { listProjectTargets: () => { throw new SelectionError('must not be called'); } };
  assert.deepEqual(discoverPodsTargets(root, runner), []);
  assert.deepEqual(discoverPodsTargets(path.join(root, 'missing'), runner), []);
});

test('main skips CocoaPods schemes using the pods project target list', () => {
  const root = mkdtempSync(path.join(tmpdir(), 'ios-cli-pods-'));
  const ios = path.join(root, 'mobile', 'ios');
  mkdirSync(path.join(ios, 'Loomed.xcworkspace'), { recursive: true });
  mkdirSync(path.join(ios, 'Pods', 'Pods.xcodeproj'), { recursive: true });
  const binDir = path.join(root, 'bin');
  const fixtureDir = path.join(root, 'xcodebuild-output');
  mkdirSync(binDir);
  mkdirSync(fixtureDir);
  writeFileSync(path.join(fixtureDir, 'list.json'), podsWorkspaceList, 'utf8');
  writeFileSync(path.join(fixtureDir, 'project-list.json'), '{"project":{"targets":["boost"]}}', 'utf8');
  // No show-boost.json on purpose: probing the pod scheme would make the fake
  // xcodebuild fail, so a green run proves the scheme was never probed.
  writeFileSync(
    path.join(fixtureDir, 'show-Loomed.json'),
    appTarget('Loomed', 'medchat.rn').replace('"PROJECT_DIR":""', `"PROJECT_DIR":${JSON.stringify(ios)}`),
    'utf8',
  );
  writeFakeXcodebuild(path.join(binDir, 'xcodebuild'), fixtureDir);
  const appJson = path.join(root, 'app.json');
  writeFileSync(appJson, JSON.stringify({ expo: { name: 'Loomed', ios: { bundleIdentifier: 'medchat.rn' } } }), 'utf8');
  const githubOutput = path.join(root, 'github-output.txt');
  const originalPath = process.env.PATH;
  const originalWrite = process.stdout.write;
  process.stdout.write = () => true;
  try {
    process.env.PATH = `${binDir}${path.delimiter}${originalPath ?? ''}`;
    assert.equal(main(['--ios-dir', ios, '--app-json', appJson, '--github-output', githubOutput]), 0);
  } finally {
    process.env.PATH = originalPath;
    process.stdout.write = originalWrite;
  }
  assert.deepEqual(readFileSync(githubOutput, 'utf8').trim().split('\n'), [
    'workspace=Loomed.xcworkspace',
    'scheme=Loomed',
    'target=Loomed',
    'bundle_identifier=medchat.rn',
  ]);
});

test('CocoaPods aggregate schemes are skipped by name even without a pods target list', () => {
  const probed = [];
  const selection = selectIosTarget({
    workspaceNames: ['Loomed.xcworkspace'],
    iosDir,
    expectedBundleIdentifier: 'medchat.rn',
    listSchemes: () => parseSchemeList('{"workspace":{"schemes":["Loomed","Pods-Loomed","Pods"]}}'),
    showBuildSettings: probeRecorder(probed),
  });
  assert.deepEqual(probed, ['Loomed']);
  assert.equal(selection.skippedPodSchemes, 2);
  assert.equal(selection.scheme, 'Loomed');
});

test('a workspace with only CocoaPods schemes still reports the missing application', () => {
  assert.throws(
    () => selectIosTarget({
      workspaceNames: ['Loomed.xcworkspace'],
      iosDir,
      expectedBundleIdentifier: 'medchat.rn',
      listSchemes: () => parseSchemeList('{"workspace":{"schemes":["Pods-Loomed"]}}'),
      showBuildSettings: () => parseBuildSettings(podBuildSettings),
    }),
    /no iOS application target/,
  );
});
