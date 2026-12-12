import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';

const read = (file) => readFileSync(resolve(process.cwd(), file), 'utf8');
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
  const route = read('../server/src/routes/auth.js');
  const validator = read('../server/src/validators/auth.js');
  assert.match(auth, /api\.post\('\/api\/auth\/register'/);
  assert.match(auth, /role:\s*'doctor'/);
  assert.match(auth, /delete payload\.confirmPassword/);
  assert.match(page, /category:\s*SPECIALTIES\[0\]\.value/);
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
  readdirSync(resolve(process.cwd(), dir), { recursive: true }).map((file) => dir + '/' + file);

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

test('colours come from the shared palette, never from inline hex values', () => {
  const offenders = [];
  for (const file of readdir('src')) {
    if (!file.endsWith('.js') || file === 'src/styles/colors.js') continue;
    const source = read(file);
    const hexes = [...source.matchAll(/'#[0-9a-fA-F]{3,8}'/g)].map((match) => match[0]);
    if (hexes.length > 0) offenders.push(file + ': ' + hexes.join(', '));
  }
  assert.deepEqual(offenders, [], 'use src/styles/colors.js tokens instead of raw hex values');
});

test('every screen with a text input keeps the field above the keyboard', () => {
  // Screens whose only text field sits at the very top of the list, where the keyboard cannot cover it.
  const keyboardGaps = new Map([['ChatListScreen.js', 'search field is pinned above the chat list']]);
  const problems = [];
  for (const file of readdir('src/screens')) {
    if (!file.endsWith('.js')) continue;
    const source = read(file);
    if (!source.includes('<TextInput')) continue;
    const name = file.split('/').pop();
    const handlesKeyboard =
      source.includes('<KeyboardAvoidingView') || source.includes('automaticallyAdjustKeyboardInsets');
    if (keyboardGaps.has(name)) {
      if (handlesKeyboard) problems.push(name + ' is listed as a keyboard gap but already handles the keyboard');
      continue;
    }
    if (!handlesKeyboard) problems.push(name + ' renders a TextInput without keyboard handling');
  }
  assert.deepEqual(problems, []);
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

  const failures = [];
  for (const [name, foreground, behind] of pairs) {
    assert.ok(foreground && behind, name + ' uses tokens that exist in the palette');
    const ratio = contrastRatio(foreground, behind);
    if (ratio < 4.5) failures.push(name + ' = ' + ratio.toFixed(2) + ':1');
  }
  assert.deepEqual(failures, [], 'text contrast must stay at or above 4.5:1');
});
