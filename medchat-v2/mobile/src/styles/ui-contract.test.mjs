import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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
