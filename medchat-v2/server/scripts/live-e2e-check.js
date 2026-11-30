/**
 * Live end-to-end check against a running MedChat API.
 *
 * Proves, on the real server and real database:
 *   1. two accounts (doctor + patient) exchange E2E messages;
 *   2. the payload is NaCl box ciphertext, decrypted only on the client side
 *      with the recipient's private key;
 *   3. the server stores no plaintext (content is empty, envelope is ciphertext);
 *   4. send latency and delivery latency are measured, not guessed.
 *
 * Usage: node scripts/live-e2e-check.js
 * Env: API_URL (default http://127.0.0.1:5000/api), DOCTOR_EMAIL,
 *      PATIENT_EMAIL, PASSWORD (default Test1234!).
 *
 * Exit code 0 only when every assertion passes.
 */

const nacl = require('tweetnacl');

const API = (process.env.API_URL || 'http://127.0.0.1:5000/api').replace(/\/+$/, '');
const DOCTOR_EMAIL = process.env.DOCTOR_EMAIL || 'doctor@medchat.test';
const PATIENT_EMAIL = process.env.PATIENT_EMAIL || 'patient1@medchat.test';
const PASSWORD = process.env.PASSWORD || 'Test1234!';
const ROUNDS = Number(process.env.ROUNDS || 15);

const b64 = (bytes) => Buffer.from(bytes).toString('base64');
const now = () => Number(process.hrtime.bigint()) / 1e6;

const failures = [];
function check(name, ok, detail) {
  const line = (ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' — ' + detail : '');
  console.log(line);
  if (!ok) failures.push(line);
}

async function api(method, path, token, body) {
  const started = now();
  const res = await fetch(API + path, {
    method,
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: 'Bearer ' + token } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const ms = now() - started;
  let payload = null;
  try {
    payload = await res.json();
  } catch (_) {
    payload = null;
  }
  return { status: res.status, ms, payload };
}

async function login(email) {
  const r = await api('POST', '/auth/login', null, { email, password: PASSWORD });
  if (r.status !== 200 || !(r.payload?.token || r.payload?.accessToken)) {
    throw new Error('login ' + email + ' failed: ' + r.status + ' ' + JSON.stringify(r.payload));
  }
  return { token: r.payload.accessToken || r.payload.token, user: r.payload.user };
}

function percentile(values, p) {
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

function round(n) {
  return Math.round(n * 10) / 10;
}

async function main() {
  console.log('API:', API);

  const doctor = await login(DOCTOR_EMAIL);
  const patient = await login(PATIENT_EMAIL);
  console.log('accounts:', DOCTOR_EMAIL, 'and', PATIENT_EMAIL);

  // Each client install owns a device key; the private half never leaves the client.
  const doctorKeys = nacl.box.keyPair();
  const patientKeys = nacl.box.keyPair();
  const doctorKeyId = 'live-check-doctor-' + Date.now();
  const patientKeyId = 'live-check-patient-' + Date.now();

  check('register doctor device key',
    (await api('POST', '/keys', doctor.token, {
      keyId: doctorKeyId, publicKey: b64(doctorKeys.publicKey), deviceName: 'live-check',
    })).status < 300);
  check('register patient device key',
    (await api('POST', '/keys', patient.token, {
      keyId: patientKeyId, publicKey: b64(patientKeys.publicKey), deviceName: 'live-check',
    })).status < 300);

  // Find the doctor/patient chat (the seed creates one).
  const chats = await api('GET', '/chats?limit=50', doctor.token);
  const list = chats.payload?.data || chats.payload?.chats || [];
  const chat = list.find((c) => {
    const ids = [c.doctor?.userId, c.patient?.userId, c.participants?.map?.((p) => p.userId)]
      .flat().filter(Boolean).map(String);
    return ids.includes(String(patient.user.id)) || ids.includes(String(patient.user.userId));
  });
  if (!chat) throw new Error('no chat between the two accounts; run npm run seed:test first');
  console.log('chat:', chat.id);

  const keysRes = await api('GET', '/chats/' + chat.id + '/keys', doctor.token);
  const deviceKeys = keysRes.payload?.data || [];
  const doctorUserIds = deviceKeys.filter((k) => String(k.userId) === String(doctor.user.id ?? doctor.user.userId))
    .map((k) => String(k.userId));
  const patientUserId = deviceKeys.filter((k) => String(k.userId) !== String(doctor.user.id ?? doctor.user.userId))
    .map((k) => String(k.userId))[0];
  check('chat key registry returns both sides', Boolean(patientUserId && doctorUserIds.length), 'recipients: ' + deviceKeys.length);

  const senderId = doctorUserIds[0] || String(doctor.user.id ?? doctor.user.userId);
  const recipientId = patientUserId;

  const sendLatencies = [];
  const sentAt = new Map();
  const sentTexts = new Map();

  for (let i = 0; i < ROUNDS; i += 1) {
    const text = 'live-check ' + (i + 1) + ' ' + Math.random().toString(36).slice(2, 10);
    const epk = nacl.box.keyPair();
    const nonce = nacl.randomBytes(nacl.box.nonceLength);
    const boxes = {};
    for (const [uid, publicKey] of [
      [senderId, doctorKeys.publicKey],
      [recipientId, patientKeys.publicKey],
    ]) {
      boxes[uid] = b64(nacl.box(Buffer.from(text, 'utf8'), nonce, publicKey, epk.secretKey));
    }
    const started = now();
    const res = await api('POST', '/chats/' + chat.id + '/messages', doctor.token, {
      type: 'text',
      envelope: { v: 1, alg: 'x25519-box', epk: b64(epk.publicKey), nonce: b64(nonce), boxes },
    });
    sendLatencies.push(now() - started);
    if (res.status >= 300) {
      check('send message ' + (i + 1), false, res.status + ' ' + JSON.stringify(res.payload).slice(0, 200));
      break;
    }
    const id = res.payload?.data?.id || res.payload?.id;
    const createdAt = res.payload?.data?.createdAt || res.payload?.createdAt;
    if (id) sentAt.set(String(id), Date.parse(createdAt || new Date().toISOString()));
    if (id) sentTexts.set(String(id), text);
    // The server must not echo plaintext back.
    if (i === 0) {
      const stored = res.payload?.data || res.payload;
      check('server response carries no plaintext content',
        String(stored?.content || '') === '', 'content=' + JSON.stringify(stored?.content));
    }
  }
  check('all ' + ROUNDS + ' messages accepted', sendLatencies.length === ROUNDS,
    sendLatencies.length + ' sent');

  // Delivery: the recipient polls and must see every message, decryptable.
  let delivered = [];
  let deliveryMs = [];
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    const inbox = await api('GET', '/chats/' + chat.id + '/messages?limit=100', patient.token);
    delivered = inbox.payload?.data || inbox.payload?.messages || [];
    const mine = delivered.filter((m) => sentTexts.has(String(m.id)));
    deliveryMs = mine.map((m) => Date.now() - (sentAt.get(String(m.id)) || Date.now()));
    if (mine.length >= ROUNDS) break;
    await new Promise((r) => setTimeout(r, 150));
  }

  const received = delivered.filter((m) => sentTexts.has(String(m.id)));
  check('recipient sees every message', received.length === ROUNDS, received.length + '/' + ROUNDS);

  let decryptedOk = 0;
  let plaintextOnServer = 0;
  for (const message of received) {
    const env = message.envelope || message.metadata?.e2e;
    if (String(message.content || '') !== '') plaintextOnServer += 1;
    if (!env || !env.boxes || !env.boxes[recipientId]) continue;
    try {
      const opened = nacl.box.open(
        Buffer.from(env.boxes[recipientId], 'base64'),
        Buffer.from(env.nonce, 'base64'),
        Buffer.from(env.epk, 'base64'),
        patientKeys.secretKey);
      const text = opened ? Buffer.from(opened).toString('utf8') : '';
      if (text === sentTexts.get(String(message.id))) decryptedOk += 1;
    } catch (_) {
      // counted as a failure below
    }
  }
  check('every message decrypts on the recipient with its private key', decryptedOk === ROUNDS,
    decryptedOk + '/' + ROUNDS);
  check('no plaintext stored in message rows', plaintextOnServer === 0,
    plaintextOnServer + ' rows with content');

  const reply = await api('POST', '/chats/' + chat.id + '/messages', patient.token, (() => {
    const text = 'reply from patient';
    const epk = nacl.box.keyPair();
    const nonce = nacl.randomBytes(nacl.box.nonceLength);
    const boxes = {};
    boxes[senderId] = b64(nacl.box(Buffer.from(text), nonce, doctorKeys.publicKey, epk.secretKey));
    boxes[recipientId] = b64(nacl.box(Buffer.from(text), nonce, patientKeys.publicKey, epk.secretKey));
    return { type: 'text', envelope: { v: 1, alg: 'x25519-box', epk: b64(epk.publicKey), nonce: b64(nonce), boxes } };
  })());
  check('patient can answer the doctor', reply.status < 300, 'status ' + reply.status);

  console.log('\nlatency (ms)');
  console.log('  send  p50 ' + round(percentile(sendLatencies, 50)) +
    '  p95 ' + round(percentile(sendLatencies, 95)) +
    '  max ' + round(Math.max(...sendLatencies)));
  if (deliveryMs.length) {
    console.log('  delivery p50 ' + round(percentile(deliveryMs, 50)) +
      '  p95 ' + round(percentile(deliveryMs, 95)) +
      '  max ' + round(Math.max(...deliveryMs)));
  }

  console.log(failures.length ? '\nFAILED: ' + failures.length : '\nALL CHECKS PASSED');
  process.exit(failures.length ? 1 : 0);
}

main().catch((error) => {
  console.error('ERROR:', error.message);
  process.exit(2);
});
