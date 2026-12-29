import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const MOBILE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const read = (file) => readFileSync(resolve(MOBILE_ROOT, file), 'utf8');
const commonStyles = read('src/styles/commonStyles.js');

test('shared button variants have consistent minimum height', () => {
  for (const name of ['buttonPrimary', 'buttonSecondary', 'buttonOutline', 'buttonGhost', 'buttonDanger']) {
    const match = commonStyles.match(new RegExp(name + ':\\s*\\{([^}]*)\\}'));
    assert.ok(match, name + ' style exists');
    assert.match(match[1], /minHeight:\s*spacing\[12\]/, name + ' uses the shared 48px token');
  }
});

test('small buttons retain a usable 44px touch target and wrapping text', () => {
  assert.match(commonStyles, /buttonSmall:\s*\{[^}]*minHeight:\s*spacing\[11\]/);
  assert.match(commonStyles, /buttonPrimaryText:\s*\{[^}]*flexShrink:\s*1/);
  assert.match(commonStyles, /buttonPrimaryText:\s*\{[^}]*textAlign:\s*'center'/);
});

test('doctor login remains scrollable when the keyboard or large text reduces space', () => {
  const source = read('src/screens/DoctorLoginScreen.js');
  assert.match(source, /<ScrollView contentContainerStyle=\{styles\.content\}/);
  assert.match(source, /keyboardShouldPersistTaps="handled"/);
});

test('doctor registration uses the doctor endpoint contract and sends specialty category', () => {
  const screen = read('src/screens/DoctorRegisterScreen.js');
  const service = read('src/services/authService.js');
  assert.match(screen, /registerDoctor\(data\)/);
  assert.match(screen, /category:\s*selectedSpecialty/);
  assert.doesNotMatch(screen, /verifyClinicCode\(/);
  assert.match(service, /body\.category = data\.category/);
});

test('web registration uses the supported endpoint and server category values', () => {
  const auth = read('../web/src/context/AuthContext.jsx');
  const page = read('../web/src/pages/RegisterPage.jsx');
  const specialty = read('../web/src/utils/doctorSpecialty.js');
  const route = read('../server/src/routes/auth.js');
  const validator = read('../server/src/validators/auth.js');
  assert.match(auth, /api\.post\('\/api\/auth\/register'/);
  assert.match(auth, /role:\s*'doctor'/);
  assert.match(auth, /delete payload\.confirmPassword/);
  assert.match(page, /buildDoctorRegistration\(/);
  assert.match(page, /SPECIALTIES\.map\(\(item\) => \(/);
  assert.match(page, /<option key=\{item\.value\} value=\{item\.value\}>/);
  assert.match(specialty, /category:\s*SPECIALTIES|category,\s*\n/);
  assert.match(route, /category:\s*category \|\| null/);
  assert.match(validator, /'cardiologist'/);
});

test('QR images fit narrow screens in both mobile clients', () => {
  const rn = read('src/screens/QRCodeScreen.js');
  const native = read('../android/app/src/main/java/medchat/android/MedchatApp.kt');
  assert.match(rn, /qrImage:\s*\{[^}]*width:\s*'100%'[^}]*aspectRatio:\s*1/);
  assert.match(native, /widthIn\(max = 260\.dp\)\.aspectRatio\(1f\)/);
});

test('clinic code validation matches the server 4–20 character contract', () => {
  const validators = read('src/utils/validators.js');
  const screen = read('src/screens/DoctorRegisterScreen.js');
  const web = read('../web/src/pages/RegisterPage.jsx');
  assert.match(validators, /code\.length >= 4 && code\.length <= 20/);
  assert.match(screen, /maxLength=\{20\}/);
  assert.match(web, /minLength=\{4\} maxLength=\{20\}/);
});

test('mobile authentication tokens use SecureStore with legacy migration', () => {
  const storage = read('src/services/secureStorage.js');
  const auth = read('src/context/AuthContext.js');
  const service = read('src/services/authService.js');
  assert.match(storage, /expo-secure-store/);
  assert.match(storage, /SecureStore\.getItemAsync/);
  assert.match(storage, /SecureStore\.setItemAsync/);
  assert.match(auth, /getSecret\('authToken'\)/);
  assert.match(auth, /setSecret\('authToken'/);
  assert.doesNotMatch(auth, /AsyncStorage\.(?:getItem|setItem)\('authToken'/);
  assert.doesNotMatch(service, /AsyncStorage\.(?:getItem|setItem)\('refreshToken'/);
});

test('no mobile source reads or writes auth tokens through AsyncStorage', () => {
  const root = resolve(MOBILE_ROOT, 'src');
  const files = readdirSync(root, { recursive: true })
    .filter((file) => /\.(?:js|jsx|mjs|ts|tsx)$/.test(file) && !/\.test\.mjs$/.test(file));
  assert.ok(files.length > 20, 'scanned mobile source files');
  for (const file of files) {
    const source = readFileSync(resolve(root, file), 'utf8');
    assert.doesNotMatch(
      source,
      /AsyncStorage\.(?:getItem|setItem|removeItem|multiGet|multiSet)\(\s*['"](?:authToken|refreshToken)['"]/,
      file
    );
  }
});

test('desktop Tauri shell defines a Content-Security-Policy', () => {
  const conf = JSON.parse(readFileSync(resolve(MOBILE_ROOT, '../desktop/src-tauri/tauri.conf.json'), 'utf8'));
  const csp = conf.app && conf.app.security && conf.app.security.csp;
  assert.equal(typeof csp, 'string');
  assert.match(csp, /default-src 'self'/);
  assert.match(csp, /object-src 'none'/);
  assert.match(csp, /base-uri 'none'/);
});

test('native credentials fail closed when Keychain or Keystore is unavailable', () => {
  const storage = read('src/services/secureStorage.js');
  assert.match(storage, /import \{ Platform \} from 'react-native'/);
  assert.match(storage, /const isWeb = Platform\.OS === 'web'/);
  assert.match(storage, /requireNativeSecureStore/);
  assert.match(storage, /Защищённое хранилище недоступно на этом устройстве/);
  assert.match(storage, /if \(isWeb\) \{[\s\S]*?AsyncStorage\.getItem\(key\)/);
  assert.doesNotMatch(storage, /return AsyncStorage\.getItem\(key\);\s*\n\};/);
});

test('web action controls meet minimum sizes and allow wrapped labels', () => {
  const css = read('../web/src/styles.css');
  assert.match(css, /\.btn-small \{ min-height: 44px/);
  assert.match(css, /\.auth-card \.btn \{ width: 100%; min-height: 48px/);
  assert.match(css, /\.auth-patient-entry \.btn \{[^}]*white-space: normal/);
});

const readdir = (dir) =>
  readdirSync(resolve(MOBILE_ROOT, dir), { recursive: true }).map((file) => dir + '/' + file);

// Reads one `const name = { ... }` block out of the palette and returns its literal hex tokens.
const paletteGroup = (source, name) => {
  const start = source.indexOf('const ' + name + ' = {');
  assert.notEqual(start, -1, name + ' colour group exists');
  let depth = 0;
  let end = -1;
  for (let i = source.indexOf('{', start); i < source.length; i += 1) {
    if (source[i] === '{') depth += 1;
    if (source[i] === '}') {
      depth -= 1;
      if (depth === 0) {
        end = i;
        break;
      }
    }
  }
  const tokens = {};
  for (const match of source.slice(start, end).matchAll(/([\w-]+):\s*'(#[0-9a-fA-F]{3,8})'/g)) {
    tokens[match[1]] = match[2];
  }
  return tokens;
};

const relativeLuminance = (hex) => {
  const channels = hex
    .replace('#', '')
    .match(/../g)
    .map((pair) => parseInt(pair, 16) / 255)
    .map((value) => (value <= 0.03928 ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4));
  return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2];
};

const contrastRatio = (foreground, background) => {
  const first = relativeLuminance(foreground);
  const second = relativeLuminance(background);
  const lighter = Math.max(first, second);
  const darker = Math.min(first, second);
  return (lighter + 0.05) / (darker + 0.05);
};

// Collects the full opening tag so props after an arrow function are still seen.
const openingTags = (source, elementName) => {
  const tags = [];
  const marker = '<' + elementName;
  for (let index = source.indexOf(marker); index !== -1; index = source.indexOf(marker, index + 1)) {
    let depth = 0;
    let quote = null;
    for (let i = index + marker.length; i < source.length; i += 1) {
      const char = source[i];
      if (quote) {
        if (char === quote && source[i - 1] !== '\\') quote = null;
      } else if (char === '"' || char === "'" || char === '`') {
        quote = char;
      } else if (char === '{') {
        depth += 1;
      } else if (char === '}') {
        depth -= 1;
      } else if (char === '>' && depth === 0) {
        tags.push(source.slice(index, i + 1));
        break;
      }
    }
  }
  return tags;
};

// Pure checkers: the guards are also exercised with synthetic input below, so a
// regression in the detector itself cannot hide behind a clean repository.
const rawHexOffenders = (files) => {
  const offenders = [];
  for (const { name, source } of files) {
    const hexes = [...source.matchAll(/'#[0-9a-fA-F]{3,8}'/g)].map((match) => match[0]);
    if (hexes.length > 0) offenders.push(name + ': ' + hexes.join(', '));
  }
  return offenders;
};

const keyboardProblems = (screens, keyboardGaps) => {
  const problems = [];
  for (const { name, source } of screens) {
    if (!source.includes('<TextInput')) continue;
    const handlesKeyboard =
      source.includes('<KeyboardAvoidingView') || source.includes('automaticallyAdjustKeyboardInsets');
    if (keyboardGaps.has(name)) {
      if (handlesKeyboard) problems.push(name + ' is listed as a keyboard gap but already handles the keyboard');
      continue;
    }
    if (!handlesKeyboard) problems.push(name + ' renders a TextInput without keyboard handling');
  }
  return problems;
};

const contrastFailures = (pairs) => {
  const failures = [];
  for (const [name, foreground, behind] of pairs) {
    assert.ok(foreground && behind, name + ' uses tokens that exist in the palette');
    const ratio = contrastRatio(foreground, behind);
    if (ratio < 4.5) failures.push(name + ' = ' + ratio.toFixed(2) + ':1');
  }
  return failures;
};

const sourceFiles = (dir, skip = []) =>
  readdir(dir)
    .filter((file) => file.endsWith('.js') && !skip.includes(file))
    .map((file) => ({ name: file, source: read(file) }));

const KEYBOARD_GAPS = new Map([['ChatListScreen.js', 'search field is pinned above the chat list']]);

test('colours come from the shared palette, never from inline hex values', () => {
  const offenders = rawHexOffenders(sourceFiles('src', ['src/styles/colors.js']));
  assert.deepEqual(offenders, [], 'use src/styles/colors.js tokens instead of raw hex values');
});

test('every screen with a text input keeps the field above the keyboard', () => {
  const screens = sourceFiles('src/screens').map((file) => ({
    name: file.name.split('/').pop(),
    source: file.source,
  }));
  assert.deepEqual(keyboardProblems(screens, KEYBOARD_GAPS), []);
});

test('composer and patient login expose roles on controls and labels on fields', () => {
  for (const file of ['src/components/InputBar.js', 'src/screens/PatientLoginScreen.js']) {
    const source = read(file);
    for (const tag of openingTags(source, 'TouchableOpacity')) {
      assert.match(tag, /accessibilityRole=|accessibilityLabel=/, file + ' control without a role: ' + tag.slice(0, 60));
    }
    for (const tag of openingTags(source, 'TextInput')) {
      assert.match(tag, /accessibilityLabel=/, file + ' field without a label: ' + tag.slice(0, 60));
    }
  }
});

test('text colours keep WCAG AA contrast on every surface they are used on', () => {
  const palette = read('src/styles/colors.js');
  const text = paletteGroup(palette, 'text');
  const background = paletteGroup(palette, 'background');
  const surface = paletteGroup(palette, 'surface');
  const primary = paletteGroup(palette, 'primary');
  const chat = paletteGroup(palette, 'chat');
  const night = paletteGroup(palette, 'night');

  const pairs = [
    ['text.primary on background.primary', text.primary, background.primary],
    ['text.primary on background.secondary', text.primary, background.secondary],
    ['text.primary on surface.primary', text.primary, surface.primary],
    ['text.secondary on surface.primary', text.secondary, surface.primary],
    ['text.secondary on background.primary', text.secondary, background.primary],
    ['text.tertiary on surface.primary', text.tertiary, surface.primary],
    ['text.tertiary on surface.secondary', text.tertiary, surface.secondary],
    ['text.primaryInverse on primary.600', text.primaryInverse, primary[600]],
    ['text.danger on surface.primary', text.danger, surface.primary],
    ['text.danger on background.primary', text.danger, background.primary],
    ['text.success on surface.primary', text.success, surface.primary],
    ['text.warning on surface.primary', text.warning, surface.primary],
    ['text.primary on chat.doctorBubble', text.primary, chat.doctorBubble],
    ['night text on night.surface', text.primaryDark, night.surface],
    ['night error text on night.background', night.errorText, night.background],
  ];

  assert.deepEqual(contrastFailures(pairs), [], 'text contrast must stay at or above 4.5:1');
});

test('the palette, keyboard and contrast guards reject bad input', () => {
  assert.equal(rawHexOffenders([{ name: 'Bad.js', source: "color: '#ff0000'," }]).length, 1);
  assert.deepEqual(rawHexOffenders([{ name: 'Good.js', source: 'color: colors.text.primary,' }]), []);

  assert.equal(keyboardProblems([{ name: 'Bad.js', source: '<TextInput' }], new Map()).length, 1);
  assert.deepEqual(keyboardProblems([{ name: 'Bad.js', source: '<TextInput' }], new Map([['Bad.js', 'why']])), []);
  assert.equal(
    keyboardProblems([{ name: 'Stale.js', source: '<TextInput <KeyboardAvoidingView' }], new Map([['Stale.js', 'why']]))
      .length,
    1,
    'a gap entry that no longer needs an exception is reported',
  );

  assert.equal(contrastFailures([['low', '#ef4444', '#ffffff']]).length, 1);
  assert.deepEqual(contrastFailures([['ok', '#101828', '#ffffff']]), []);
});

const workflowStep = (file, stepName, nextStepName) => {
  const source = read(file);
  const start = source.indexOf(stepName);
  assert.notEqual(start, -1, `${stepName} exists in ${file}`);
  const end = source.indexOf(nextStepName, start + stepName.length);
  assert.notEqual(end, -1, `${nextStepName} follows ${stepName}`);
  return source.slice(start, end);
};

test('desktop crate trace fails the job when cargo cannot resolve a crate', () => {
  const step = workflowStep(
    '../../.github/workflows/ci.yml',
    'Trace informational unmaintained crates',
    'Upload CI diagnostic logs',
  );
  assert.match(step, /set -euo pipefail/);
  assert.doesNotMatch(step, /\|\|\s*true/, 'a masked cargo tree hides real resolution errors');
});

test('EAS archive inspection fails when the native iOS files are missing', () => {
  const step = workflowStep(
    '../../.github/workflows/eas-build.yml',
    'Inspect EAS archive and verify native iOS artifacts',
    'Authenticate and build iOS Simulator app on EAS',
  );
  assert.doesNotMatch(step, /\|\|\s*true/, 'a masked grep never reports an empty archive');
  assert.doesNotMatch(step, /\|\s*head\b/, 'head in the pipe turns an empty match into SIGPIPE instead of a failure');
  assert.match(step, /find \/tmp\/eas-archive-ios -type f \\\n\s*\| grep -E 'medcore-crypto\|medchat_core\|MedchatCore'/);
  assert.match(step, /if ! archive_files="\$\(find/, 'an empty match set must fail the step, as on Android');
  assert.match(step, /exit 1/);
});

test('settings screen uses defined spacing and colour tokens throughout', () => {
  const spacingSource = read('src/styles/spacing.js');
  const colorsSource = read('src/styles/colors.js');
  const settings = read('src/screens/SettingsScreen.js');
  for (const match of settings.matchAll(/spacing\.([a-zA-Z]+)/g)) {
    const key = match[1];
    assert.ok(
      new RegExp('(^|\\s)' + key + ':').test(spacingSource),
      'spacing.' + key + ' is defined in spacing.js'
    );
  }
  for (const match of settings.matchAll(/colors\.border\.([a-zA-Z]+)/g)) {
    assert.ok(
      new RegExp('const border = \\{[\\s\\S]*?\\b' + match[1] + ':').test(colorsSource),
      'colors.border.' + match[1] + ' is defined in colors.js'
    );
  }
});

test('settings cards keep consistent padding and 44px touch targets', () => {
  const settings = read('src/screens/SettingsScreen.js');
  assert.match(settings, /settingItem: \{[\s\S]*?minHeight: spacing\[14\]/);
  assert.match(settings, /themeOption: \{[\s\S]*?minHeight: 44/);
  assert.match(settings, /themeOption: \{[\s\S]*?borderColor: colors\.border\.primary/);
  assert.match(settings, /themeCard: \{[\s\S]*?padding: spacing\[3\]/);
  assert.match(settings, /Diagnostics/);
});
