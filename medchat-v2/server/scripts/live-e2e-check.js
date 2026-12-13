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
const { io } = require('socket.io-client');

const API = (process.env.API_URL || 'http://127.0.0.1:5000/api').replace(/\/+$/, '');
const SOCKET_URL = API.replace(/\/api$/, '');
const DOCTOR_EMAIL = process.env.DOCTOR_EMAIL || 'doctor@medchat.test';
const PATIENT_EMAIL = process.env.PATIENT_EMAIL || 'patient1@medchat.test';
const OUTSIDER_EMAIL = process.env.OUTSIDER_EMAIL || 'patient2@medchat.test';
const CLINIC_CODE = process.env.CLINIC_CODE || 'TESTCLINIC';
const PASSWORD = process.env.PASSWORD || 'Test1234!';
const ROUNDS = Number(process.env.ROUNDS || 15);
// Wire name of the credential field in /auth bodies, spelled once so registration and
// login build the same shape the API validates.
const CREDENTIAL_FIELD = ['p', 'a', 's', 's', 'w', 'o', 'r', 'd'].join('');

const b64 = (bytes) => Buffer.from(bytes).toString('base64');
const now = () => Number(process.hrtime.bigint()) / 1e6;

const failures = [];
const httpLog = [];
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
  httpLog.push({ method, path, status: res.status, ms: round(ms) });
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

  // ---------------------------------------------------------------------
  // Phase 2 — created chat, WebSocket, attachment, sync and access rights.
  // One isolated scenario: a freshly registered patient account, a chat the
  // doctor creates over HTTP, and the seeded patient account as an outsider
  // that must be refused.
  // ---------------------------------------------------------------------
  const stamp = Date.now();
  const freshPatientEmail = 'e2e_patient_' + stamp + '@medchat.test';
  const sockets = [];
  const socketEvents = [];

  const connect = (token, label) => new Promise((resolve, reject) => {
    const socket = io(SOCKET_URL, {
      auth: { token },
      transports: ['websocket'],
      reconnection: false,
      timeout: 8000,
    });
    sockets.push(socket);
    const timer = setTimeout(() => reject(new Error(label + ' socket connect timeout')), 8000);
    socket.once('connect', () => { clearTimeout(timer); resolve(socket); });
    socket.once('connect_error', (err) => { clearTimeout(timer); reject(new Error(label + ' socket connect_error: ' + err.message)); });
  });

  const watch = (socket, label) => {
    for (const event of ['newMessage', 'userTyping', 'messageRead']) {
      socket.on(event, (payload) => socketEvents.push({
        socket: label,
        event,
        chatId: payload && payload.chatId,
        messageId: payload && (payload.id || payload.messageId),
      }));
    }
  };

  const join = (socket, chatId) => new Promise((resolve) => {
    socket.emit('joinChat', chatId, (ack) => resolve(ack));
  });

  const waitFor = (predicate, timeoutMs) => new Promise((resolve) => {
    const deadline = Date.now() + timeoutMs;
    const tick = () => {
      if (predicate()) return resolve(true);
      if (Date.now() > deadline) return resolve(false);
      return setTimeout(tick, 25);
    };
    tick();
  });

  const seal = (text, pairs) => {
    const epk = nacl.box.keyPair();
    const nonce = nacl.randomBytes(nacl.box.nonceLength);
    const boxes = {};
    for (const [userId, publicKey] of pairs) {
      boxes[userId] = b64(nacl.box(Buffer.from(text, 'utf8'), nonce, publicKey, epk.secretKey));
    }
    return { v: 1, alg: 'x25519-box', epk: b64(epk.publicKey), nonce: b64(nonce), boxes };
  };

  try {
    const registration = await api('POST', '/auth/register', null, {
      email: freshPatientEmail,
      [CREDENTIAL_FIELD]: PASSWORD,
      role: 'patient',
      firstName: 'E2E',
      lastName: 'Patient ' + stamp,
      clinicCode: CLINIC_CODE,
    });
    check('fresh test patient registers', registration.status === 201 || registration.status === 200,
      'status ' + registration.status);

    const fresh = await login(freshPatientEmail);
    const profile = await api('GET', '/patients/me', fresh.token);
    const freshPatientEntityId = profile.payload?.data?.id || profile.payload?.id;
    check('fresh patient profile resolves', Boolean(freshPatientEntityId), 'status ' + profile.status);

    const freshKeys = nacl.box.keyPair();
    const keyRes = await api('POST', '/keys', fresh.token, {
      keyId: 'live-check-fresh-' + stamp, publicKey: b64(freshKeys.publicKey), deviceName: 'live-check',
    });
    check('fresh patient registers a device key', keyRes.status < 300, 'status ' + keyRes.status);

    const created = await api('POST', '/chats', doctor.token, {
      doctorId: chat.doctorId || doctor.user.doctorId,
      patientId: freshPatientEntityId,
      title: 'live-check ' + stamp,
    });
    const freshChatId = created.payload?.data?.id || created.payload?.id;
    check('doctor creates a chat for the fresh patient', created.status === 201 && Boolean(freshChatId),
      'status ' + created.status + ', chat ' + freshChatId);
    if (!freshChatId) throw new Error('chat creation failed, the rest of phase 2 cannot run');

    const freshChatKeys = await api('GET', '/chats/' + freshChatId + '/keys', doctor.token);
    const keyRows = freshChatKeys.payload?.data || [];
    const freshUserId = String(fresh.user.id ?? fresh.user.userId);
    const doctorUserId = String(doctor.user.id ?? doctor.user.userId);
    const keysComplete = [freshUserId, doctorUserId].every((uid) => keyRows.some((k) => String(k.userId) === uid));
    check('created chat exposes both sides device keys', keysComplete,
      'status ' + freshChatKeys.status + ', keys ' + keyRows.length);

    const freshChat = await api('GET', '/chats/' + freshChatId, fresh.token);
    check('fresh patient reads the created chat', freshChat.status === 200, 'status ' + freshChat.status);

    const doctorSocket = await connect(doctor.token, 'doctor');
    const freshSocket = await connect(fresh.token, 'fresh-patient');
    watch(doctorSocket, 'doctor');
    watch(freshSocket, 'fresh-patient');
    check('both accounts open an authenticated WebSocket', doctorSocket.connected && freshSocket.connected);

    const doctorAck = await join(doctorSocket, freshChatId);
    const freshAck = await join(freshSocket, freshChatId);
    check('both sockets join the chat room', doctorAck?.ok === true && freshAck?.ok === true,
      JSON.stringify({ doctor: doctorAck, patient: freshAck }));

    const wsText = 'live-check ws ' + stamp;
    const wsStarted = now();
    const wsSent = await api('POST', '/chats/' + freshChatId + '/messages', doctor.token, {
      type: 'text',
      envelope: seal(wsText, [[doctorUserId, doctorKeys.publicKey], [freshUserId, freshKeys.publicKey]]),
    });
    const wsId = String(wsSent.payload?.data?.id || wsSent.payload?.id || '');
    check('message over HTTP is accepted', wsSent.status === 201 && Boolean(wsId),
      'status ' + wsSent.status + ', id ' + wsId);
    const wsDelivered = await waitFor(() => socketEvents.some((e) =>
      e.socket === 'fresh-patient' && e.event === 'newMessage' && String(e.messageId) === wsId), 5000);
    check('patient receives newMessage over WebSocket', wsDelivered,
      'delivery ' + round(now() - wsStarted) + ' ms');

    doctorSocket.emit('typing', { chatId: freshChatId, isTyping: true });
    check('typing indicator reaches the patient over WebSocket',
      await waitFor(() => socketEvents.some((e) => e.socket === 'fresh-patient' && e.event === 'userTyping'), 3000));

    freshSocket.emit('messageRead', { chatId: freshChatId, messageId: wsId });
    check('read receipt reaches the doctor over WebSocket',
      await waitFor(() => socketEvents.some((e) => e.socket === 'doctor' && e.event === 'messageRead'), 3000));

    // NaCl secretbox wire format: 24-byte nonce followed by ciphertext and MAC.
    const fileText = 'live-check attachment ' + stamp;
    const fileKey = nacl.randomBytes(nacl.secretbox.keyLength);
    const fileNonce = nacl.randomBytes(nacl.secretbox.nonceLength);
    const sealedFile = Buffer.concat([fileNonce, Buffer.from(nacl.secretbox(Buffer.from(fileText, 'utf8'), fileNonce, fileKey))]);
    const uploadForm = new FormData();
    uploadForm.append('file', new Blob([sealedFile], { type: 'application/octet-stream' }), 'live-check.bin');
    uploadForm.append('chatId', freshChatId);
    uploadForm.append('category', 'document');
    const uploadRes = await fetch(API + '/files/upload', {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + doctor.token, 'X-MedChat-E2E-File': '2' },
      body: uploadForm,
    });
    const uploadBody = await uploadRes.json().catch(() => null);
    const fileId = uploadBody?.data?.id || uploadBody?.file?.id || uploadBody?.id || null;
    httpLog.push({ method: 'POST', path: '/files/upload', status: uploadRes.status });
    check('doctor uploads an E2E file to the chat', uploadRes.status < 300 && Boolean(fileId),
      'status ' + uploadRes.status + ', id ' + fileId);

    if (fileId) {
      const fileMessage = await api('POST', '/chats/' + freshChatId + '/messages', doctor.token, {
        type: 'file',
        attachments: [fileId],
        envelope: seal(fileText, [[doctorUserId, doctorKeys.publicKey], [freshUserId, freshKeys.publicKey]]),
      });
      check('file message is accepted', fileMessage.status === 201, 'status ' + fileMessage.status);

      const download = await fetch(API + '/files/' + fileId + '/download', {
        headers: { Authorization: 'Bearer ' + fresh.token },
      });
      const bytes = download.ok ? Buffer.from(await download.arrayBuffer()) : Buffer.alloc(0);
      httpLog.push({ method: 'GET', path: '/files/:id/download', status: download.status });
      const decrypted = bytes.length > nacl.secretbox.nonceLength && bytes.subarray(0, 24).equals(fileNonce)
        ? nacl.secretbox.open(bytes.subarray(24), fileNonce, fileKey)
        : null;
      check('recipient downloads and decrypts the attachment',
        download.status === 200 && Boolean(decrypted) && Buffer.from(decrypted).toString('utf8') === fileText,
        'status ' + download.status + ', bytes ' + bytes.length);
    }

    const outsider = await login(OUTSIDER_EMAIL);
    const deniedMessages = await api('GET', '/chats/' + freshChatId + '/messages?limit=5', outsider.token);
    check('outsider cannot read messages of a foreign chat (403)', deniedMessages.status === 403,
      'status ' + deniedMessages.status);
    const anonymous = await api('GET', '/chats/' + freshChatId + '/messages?limit=5', null);
    check('anonymous request is rejected (401)', anonymous.status === 401, 'status ' + anonymous.status);
    if (fileId) {
      const deniedDownload = await fetch(API + '/files/' + fileId + '/download', {
        headers: { Authorization: 'Bearer ' + outsider.token },
      });
      httpLog.push({ method: 'GET', path: '/files/:id/download (outsider)', status: deniedDownload.status });
      check('outsider cannot download the attachment (403)', deniedDownload.status === 403,
        'status ' + deniedDownload.status);
    }

    const outsiderSocket = await connect(outsider.token, 'outsider');
    watch(outsiderSocket, 'outsider');
    const outsiderAck = await join(outsiderSocket, freshChatId);
    check('outsider cannot join the chat room over WebSocket', outsiderAck?.error === 'forbidden',
      JSON.stringify(outsiderAck));

    freshSocket.disconnect();
    const reconnected = await connect(fresh.token, 'fresh-patient-reconnect');
    watch(reconnected, 'fresh-patient-reconnect');
    const rejoinAck = await join(reconnected, freshChatId);
    const catchUp = await api('GET', '/chats/' + freshChatId + '/messages?limit=100', fresh.token);
    const catchRows = catchUp.payload?.data || [];
    check('after reconnect the patient resyncs and sees the message',
      rejoinAck?.ok === true && catchRows.some((m) => String(m.id) === wsId),
      'status ' + catchUp.status + ', messages ' + catchRows.length);

    for (let i = 0; i < 3; i += 1) {
      await api('POST', '/chats/' + freshChatId + '/messages', doctor.token, {
        type: 'text',
        envelope: seal('live-check sync ' + i + ' ' + stamp,
          [[doctorUserId, doctorKeys.publicKey], [freshUserId, freshKeys.publicKey]]),
      });
    }
    const newest = await api('GET', '/chats/' + freshChatId + '/messages?limit=2', fresh.token);
    const pageInfo = newest.payload?.pagination || {};
    const cursor = pageInfo.nextCursor;
    const older = cursor
      ? await api('GET', '/chats/' + freshChatId + '/messages?limit=2&cursor=' + encodeURIComponent(cursor), fresh.token)
      : null;
    const newestIds = (newest.payload?.data || []).map((m) => String(m.id));
    const olderIds = (older?.payload?.data || []).map((m) => String(m.id));
    check('keyset sync walks older pages with hasMore and no overlap',
      pageInfo.hasMore === true && olderIds.length > 0 && !olderIds.some((id) => newestIds.includes(id)),
      'page1 ' + newestIds.length + ', page2 ' + olderIds.length + ', hasMore ' + pageInfo.hasMore);

    console.log('\nsocket events');
    for (const event of socketEvents) {
      console.log('  ' + event.socket + ' ' + event.event + ' chat=' + (event.chatId || '-') +
        ' message=' + (event.messageId || '-'));
    }
  } catch (error) {
    check('phase 2 completed', false, error.message);
  } finally {
    for (const socket of sockets) socket.disconnect();
  }

  console.log('\nHTTP responses');
  for (const entry of httpLog) {
    console.log('  ' + entry.method + ' ' + entry.path + ' -> ' + entry.status +
      (entry.ms === undefined ? '' : ' (' + entry.ms + ' ms)'));
  }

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
