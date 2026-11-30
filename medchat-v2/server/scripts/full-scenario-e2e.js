/**
 * Full product scenario against a running MedChat API and the real database.
 *
 * Covers, in order:
 *   1. clinic creation by the system administrator
 *   2. clinic administrator account, created by the system administrator
 *   3. doctor self-registration with the clinic code (pending)
 *   4. the pending doctor is denied chat access until approved
 *   5. clinic administrator approves the doctor
 *   6. the doctor creates a QR invite, a guest patient redeems it
 *   7. messages in both directions (patient→doctor, doctor→patient)
 *   8. a second doctor of the same clinic, isolation between the two chats
 *   9. the patient moves the account to another device and keeps talking
 *  10. the database stores ciphertext only, and the server never sees plaintext
 *
 * Usage (inside the server container):
 *   API_URL=http://127.0.0.1:3000/api node scripts/full-scenario-e2e.js
 * Exit code 0 only when every assertion passes.
 */
const crypto = require('crypto');
const nacl = require('tweetnacl');

const API = (process.env.API_URL || 'http://127.0.0.1:5000/api').replace(/\/+$/, '');
const PASSWORD = 'E2ePassw0rd!';
const RUN = Date.now().toString(36);

const failures = [];
function check(name, ok, detail) {
  const line = (ok ? 'PASS ' : 'FAIL ') + name + (detail ? ' — ' + detail : '');
  console.log(line);
  if (!ok) failures.push(line);
  return ok;
}

const b64 = (bytes) => Buffer.from(bytes).toString('base64');
const unb64 = (str) => Buffer.from(str, 'base64');
const now = () => Number(process.hrtime.bigint()) / 1e6;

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

async function register(email, extra) {
  const r = await api('POST', '/auth/register', null, {
    email,
    password: PASSWORD,
    firstName: 'Тест',
    lastName: 'Сценарий',
    ...extra,
  });
  if (r.status >= 300) throw new Error('register ' + email + ': ' + r.status + ' ' + JSON.stringify(r.payload));
  return r.payload;
}

async function login(email) {
  const r = await api('POST', '/auth/login', null, { email, password: PASSWORD });
  if (r.status !== 200 || !(r.payload?.token || r.payload?.accessToken)) {
    throw new Error('login ' + email + ': ' + r.status + ' ' + JSON.stringify(r.payload));
  }
  return { token: r.payload.accessToken || r.payload.token, user: r.payload.user };
}

function sealFor(text, recipients) {
  const epk = nacl.box.keyPair();
  const nonce = nacl.randomBytes(nacl.box.nonceLength);
  const boxes = {};
  for (const [userId, publicKey] of Object.entries(recipients)) {
    boxes[userId] = b64(nacl.box(Buffer.from(text, 'utf8'), nonce, publicKey, epk.secretKey));
  }
  return { v: 1, alg: 'x25519-box', epk: b64(epk.publicKey), nonce: b64(nonce), boxes };
}

function openFrom(envelope, myKeys) {
  const epk = unb64(envelope.epk);
  const nonce = unb64(envelope.nonce);
  const out = {};
  for (const [userId, ct] of Object.entries(envelope.boxes)) {
    try {
      const plain = nacl.box.open(unb64(ct), nonce, epk, myKeys.secretKey);
      if (plain) out[userId] = Buffer.from(plain).toString('utf8');
    } catch (_) {
      // not for this key
    }
  }
  return out;
}

function messageEnvelopeOf(message) {
  if (message.envelope) return message.envelope;
  if (message.metadata && message.metadata.e2e) return message.metadata.e2e;
  if (message.payload && message.payload.envelope) return message.payload.envelope;
  return null;
}

async function main() {
  const db = require('../src/models');
  const models = db;
  const sequelize = db.sequelize;
  const AuthService = require('../src/services/authService');

  console.log('API:', API);
  console.log('run:', RUN);

  // --- 0. Bootstrap the system administrator (no API exists for that role) ---
  const sysEmail = 'sysadmin-' + RUN + '@medchat.test';
  await models.User.create({
    email: sysEmail,
    passwordHash: await AuthService.hashPassword(PASSWORD),
    firstName: 'Системный',
    lastName: 'Администратор',
    role: 'system_admin',
    status: 'active',
    emailVerified: true,
  });
  const sys = await login(sysEmail);
  check('системный администратор входит', Boolean(sys.token), 'role=' + sys.user.role);

  // --- 1. Clinic creation ---
  const clinicCode = ('E2E' + RUN).toUpperCase().slice(0, 20);
  const clinicRes = await api('POST', '/clinics', sys.token, {
    name: 'Клиника сценария ' + RUN,
    code: clinicCode,
    city: 'Москва',
  });
  const clinic = clinicRes.payload;
  check('системный админ создаёт клинику', clinicRes.status === 201 && Boolean(clinic.id), 'code=' + clinicCode + ', status=' + clinicRes.status);

  // --- 2. Clinic administrator account ---
  const adminEmail = 'clinicadmin-' + RUN + '@medchat.test';
  const digits = String(Date.now()).slice(-8);
  const adminRes = await api('POST', '/clinics/' + clinic.id + '/admin', sys.token, {
    email: adminEmail,
    password: PASSWORD,
    firstName: 'Админ',
    lastName: 'Клиники',
    phone: '+7999' + digits,
  });
  check('системный админ создаёт админа клиники', adminRes.status === 201 && adminRes.payload.role === 'clinic_admin', 'status=' + adminRes.status + ' ' + JSON.stringify(adminRes.payload).slice(0, 160));

  const again = await api('POST', '/clinics/' + clinic.id + '/admin', sys.token, {
    email: adminEmail, password: PASSWORD, firstName: 'Админ', lastName: 'Клиники',
  });
  check('повторный админ с тем же email отклоняется', again.status === 409, 'status=' + again.status);

  const admin = await login(adminEmail);
  check('админ клиники входит', Boolean(admin.token), 'clinicId=' + admin.user.clinicId);

  // --- 3. Doctor self-registration (pending) ---
  const doctorEmail = 'doctor-' + RUN + '@medchat.test';
  await register(doctorEmail, { role: 'doctor', clinicCode, category: 'therapist' });

  const preApprovalLogin = await api('POST', '/auth/login', null, { email: doctorEmail, password: PASSWORD });
  check('неодобренный врач не может войти', preApprovalLogin.status === 401 && /not verified/i.test(JSON.stringify(preApprovalLogin.payload)), 'status=' + preApprovalLogin.status);

  // --- 4. Approval ---
  const doctorUser = await models.User.findOne({ where: { email: doctorEmail } });
  const profile = await models.Doctor.findOne({ where: { userId: doctorUser.id } });
  const approve = await api('POST', '/clinics/' + clinic.id + '/doctors/' + profile.id + '/verify', admin.token, {
    doctorId: profile.id,
    verified: true,
  });
  check('админ клиники одобряет врача', approve.status < 300, 'status=' + approve.status);

  const doctorLogin = await login(doctorEmail);
  const chatsAfter = await api('GET', '/chats', doctorLogin.token);
  check('одобренный врач получает доступ к чатам', chatsAfter.status === 200, 'status=' + chatsAfter.status);

  // --- 5. QR invite and guest join ---
  const invite = await api('POST', '/chats/invites', doctorLogin.token, {});
  const token = invite.payload && (invite.payload.token || invite.payload.inviteToken);
  check('врач создаёт QR-приглашение', invite.status < 300 && Boolean(token), 'status=' + invite.status);

  const preview = await api('GET', '/guest/invites/' + token, null);
  check('публичный предпросмотр приглашения', preview.status === 200, 'status=' + preview.status);

  const join = await api('POST', '/guest/join', null, {
    token,
    consent: true,
    firstName: 'Пациент',
    lastName: 'Сценариев',
  });
  const guest = join.payload;
  const guestToken = guest && (guest.accessToken || guest.token);
  check('гость входит по приглашению', join.status === 201 && Boolean(guestToken), 'status=' + join.status);

  const reuse = await api('POST', '/guest/join', null, { token, consent: true, firstName: 'Второй', lastName: 'Гость' });
  check('повторное использование того же токена отклоняется', reuse.status === 410, 'status=' + reuse.status);

  const guestChatId = guest.chatId || guest.chat?.id || guest.chat;
  check('гостю выдан чат с врачом', Boolean(guestChatId), 'chat=' + guestChatId);

  // --- 6. Keys and messages both ways ---
  const patientKeys = nacl.box.keyPair();
  const patientKeyId = 'patient-' + RUN;
  const keyRes = await api('POST', '/keys', guestToken, { keyId: patientKeyId, publicKey: b64(patientKeys.publicKey), deviceName: 'scenario-patient' });
  check('гость регистрирует ключ устройства', keyRes.status < 300, 'status=' + keyRes.status);

  const doctorKeys = nacl.box.keyPair();
  const doctorKeyRes = await api('POST', '/keys', doctorLogin.token, { keyId: 'doctor-' + RUN, publicKey: b64(doctorKeys.publicKey), deviceName: 'scenario-doctor' });
  check('врач регистрирует ключ устройства', doctorKeyRes.status < 300, 'status=' + doctorKeyRes.status);

  const chatKeys = await api('GET', '/chats/' + guestChatId + '/keys', doctorLogin.token);
  const keyRows = chatKeys.payload?.data || [];
  const doctorUserId = String(doctorLogin.user.id);
  const patientUserId = String(guest.user ? guest.user.id : guest.userId);
  check('реестр ключей чата содержит обе стороны', keyRows.some((k) => String(k.userId) === doctorUserId) && keyRows.some((k) => String(k.userId) === patientUserId), 'keys=' + keyRows.length);

  const toDoctor = 'Здравствуйте, доктор. Это пациент, ' + RUN;
  const send1 = await api('POST', '/chats/' + guestChatId + '/messages', guestToken, {
    type: 'text',
    envelope: sealFor(toDoctor, { [doctorUserId]: doctorKeys.publicKey, [patientUserId]: patientKeys.publicKey }),
  });
  check('пациент отправляет сообщение врачу', send1.status < 300, 'status=' + send1.status + ', ' + Math.round(send1.ms) + ' мс');

  const doctorInbox = await api('GET', '/chats/' + guestChatId + '/messages?limit=50', doctorLogin.token);
  const doctorMsgs = doctorInbox.payload?.data || [];
  const doctorSeen = doctorMsgs.map(messageEnvelopeOf).filter(Boolean).map((e) => openFrom(e, doctorKeys)).map((o) => o[doctorUserId] || o[patientUserId] || '').filter(Boolean);
  check('врач расшифровывает сообщение пациента', doctorSeen.includes(toDoctor), 'msgs=' + doctorMsgs.length);

  const toPatient = 'Здравствуйте. Что вас беспокоит? ' + RUN;
  const send2 = await api('POST', '/chats/' + guestChatId + '/messages', doctorLogin.token, {
    type: 'text',
    envelope: sealFor(toPatient, { [doctorUserId]: doctorKeys.publicKey, [patientUserId]: patientKeys.publicKey }),
  });
  check('врач отвечает пациенту', send2.status < 300, 'status=' + send2.status + ', ' + Math.round(send2.ms) + ' мс');

  const patientInbox = await api('GET', '/chats/' + guestChatId + '/messages?limit=50', guestToken);
  const patientMsgs = patientInbox.payload?.data || [];
  const patientSeen = patientMsgs.map(messageEnvelopeOf).filter(Boolean).map((e) => openFrom(e, patientKeys)).map((o) => o[doctorUserId] || o[patientUserId] || '').filter(Boolean);
  check('пациент расшифровывает ответ врача', patientSeen.includes(toPatient), 'msgs=' + patientMsgs.length);

  // --- 6b. Chat list preview carries the envelope, never plaintext ---
  const doctorChats = await api('GET', '/chats?limit=50', doctorLogin.token);
  const previewChat = (doctorChats.payload?.data || []).find((c) => String(c.id) === String(guestChatId));
  const previewEnvelope = previewChat && previewChat.lastMessage && previewChat.lastMessage.metadata && previewChat.lastMessage.metadata.e2e;
  check('список чатов отдаёт конверт последнего сообщения', Boolean(previewEnvelope && previewEnvelope.boxes), 'status=' + doctorChats.status);
  check('список чатов не отдаёт открытый текст E2E-сообщений', Boolean(previewChat) && !JSON.stringify(doctorChats.payload).includes(toPatient), '');
  const previewOpened = previewEnvelope ? openFrom(previewEnvelope, doctorKeys) : {};
  check('превью последнего сообщения расшифровывается врачом', (previewOpened[doctorUserId] || '') === toPatient, '');

  // --- 7. Database stores ciphertext only ---
  const stored = await models.Message.findAll({ where: { chatId: guestChatId }, order: [['createdAt', 'ASC']] });
  const storedText = JSON.stringify(stored.map((m) => m.toJSON()));
  check('в БД нет открытого текста сообщений', !storedText.includes(toDoctor) && !storedText.includes(toPatient), 'rows=' + stored.length);
  check('в БД есть шифрованные конверты', stored.filter((m) => m.isEncrypted).every((m) => m.metadata && m.metadata.e2e && Object.keys(m.metadata.e2e.boxes || {}).length > 0), 'rows=' + stored.length);

  // --- 8. Second doctor and chat isolation ---
  const doctor2Email = 'doctor2-' + RUN + '@medchat.test';
  await register(doctor2Email, { role: 'doctor', clinicCode, category: 'therapist' });
  const profile2 = await models.Doctor.findOne({ where: { userId: (await models.User.findOne({ where: { email: doctor2Email } })).id } });
  await api('POST', '/clinics/' + clinic.id + '/doctors/' + profile2.id + '/verify', admin.token, { doctorId: profile2.id, verified: true });
  const doctor2 = await login(doctor2Email);
  const doctor2Keys = nacl.box.keyPair();
  await api('POST', '/keys', doctor2.token, { keyId: 'doctor2-' + RUN, publicKey: b64(doctor2Keys.publicKey), deviceName: 'scenario-doctor2' });

  const crossRead = await api('GET', '/chats/' + guestChatId + '/messages', doctor2.token);
  check('второй врач не читает чужой чат', crossRead.status === 403, 'status=' + crossRead.status);

  const guestPatientId = (await models.Patient.findOne({ where: { userId: patientUserId } })).id;
  const chat2 = await api('POST', '/chats', doctor2.token, { doctorId: profile2.id, patientId: guestPatientId, type: 'consultation' });
  const chat2Id = chat2.payload && chat2.payload.id;
  check('второй врач открывает чат с тем же пациентом', chat2.status < 300 && Boolean(chat2Id), 'status=' + chat2.status + ' ' + JSON.stringify(chat2.payload).slice(0, 120));

  if (chat2Id) {
    const msg2 = 'Второй врач, отдельный диалог ' + RUN;
    const chat2Keys = await api('GET', '/chats/' + chat2Id + '/keys', doctor2.token);
    const rows2 = chat2Keys.payload?.data || [];
    const doctor2UserId = String(doctor2.user.id);
    check('реестр ключей второго чата знает второго врача', rows2.some((k) => String(k.userId) === doctor2UserId), 'keys=' + rows2.length);

    const send3 = await api('POST', '/chats/' + chat2Id + '/messages', doctor2.token, {
      type: 'text',
      envelope: sealFor(msg2, { [doctor2UserId]: doctor2Keys.publicKey, [patientUserId]: patientKeys.publicKey }),
    });
    check('второй врач пишет пациенту', send3.status < 300, 'status=' + send3.status);

    const inbox2 = await api('GET', '/chats/' + chat2Id + '/messages?limit=50', guestToken);
    const msgs2 = (inbox2.payload?.data || []).map(messageEnvelopeOf).filter(Boolean).map((e) => openFrom(e, patientKeys)).map((o) => Object.values(o)[0] || '').filter(Boolean);
    check('пациент получает сообщение второго врача в отдельном чате', msgs2.includes(msg2), 'msgs=' + msgs2.length);

    const firstChatAfter = await api('GET', '/chats/' + guestChatId + '/messages?limit=50', guestToken);
    const firstMsgs = (firstChatAfter.payload?.data || []).map(messageEnvelopeOf).filter(Boolean).map((e) => openFrom(e, patientKeys)).map((o) => Object.values(o)[0] || '');
    check('первый чат не смешивается со вторым', !firstMsgs.includes(msg2) && firstMsgs.includes(toPatient), 'msgs=' + firstMsgs.length);
  }

  // --- 9. The patient moves the account to another device ---
  const init = await api('POST', '/guest/transfer/init', guestToken, {});
  const transferToken = init.payload && init.payload.token;
  check('старое устройство создаёт токен переноса', init.status === 201 && Boolean(transferToken), 'status=' + init.status);

  const blobSecret = nacl.randomBytes(32);
  const blobNonce = nacl.randomBytes(nacl.secretbox.nonceLength);
  const deviceBlob = b64(Buffer.concat([
    Buffer.from(blobNonce),
    Buffer.from(nacl.secretbox(Buffer.from(patientKeys.secretKey), blobNonce, blobSecret)),
  ]));
  const blobRes = await api('POST', '/guest/transfer/' + transferToken + '/blob', guestToken, { payload: deviceBlob });
  check('старое устройство выгружает шифрованный blob', blobRes.status === 200, 'status=' + blobRes.status);

  const consume = await api('POST', '/guest/transfer/consume', null, { token: transferToken });
  const newToken = consume.payload && (consume.payload.token || consume.payload.accessToken);
  check('новое устройство получает сессию по токену переноса', consume.status === 200 && Boolean(newToken), 'status=' + consume.status);
  check('blob переноса отдаётся один раз', Boolean(consume.payload && consume.payload.payload));

  const consumeAgain = await api('POST', '/guest/transfer/consume', null, { token: transferToken });
  check('повторный перенос по тому же токену отклоняется', consumeAgain.status === 410, 'status=' + consumeAgain.status);

  const unpacked = unb64(consume.payload.payload);
  const openedBlob = nacl.secretbox.open(unpacked.slice(nacl.secretbox.nonceLength), unpacked.slice(0, nacl.secretbox.nonceLength), blobSecret);
  check('blob расшифровывается на новом устройстве', Boolean(openedBlob) && Buffer.from(openedBlob).equals(Buffer.from(patientKeys.secretKey)));

  const history = await api('GET', '/chats/' + guestChatId + '/messages?limit=50', newToken);
  const historyMsgs = history.payload?.data || [];
  check('новое устройство видит историю диалога', history.status === 200 && historyMsgs.length >= 2, 'status=' + history.status + ', msgs=' + historyMsgs.length);

  const fromNewDevice = 'Пишу уже с нового телефона, ' + RUN;
  const send4 = await api('POST', '/chats/' + guestChatId + '/messages', newToken, {
    type: 'text',
    envelope: sealFor(fromNewDevice, { [doctorUserId]: doctorKeys.publicKey, [patientUserId]: patientKeys.publicKey }),
  });
  check('новое устройство продолжает диалог', send4.status < 300, 'status=' + send4.status);

  const doctorFinal = await api('GET', '/chats/' + guestChatId + '/messages?limit=50', doctorLogin.token);
  const finalSeen = (doctorFinal.payload?.data || []).map(messageEnvelopeOf).filter(Boolean).map((e) => openFrom(e, doctorKeys)).map((o) => o[doctorUserId] || '').filter(Boolean);
  check('врач получает сообщение с нового устройства', finalSeen.includes(fromNewDevice), 'msgs=' + finalSeen.length);

  console.log('');
  if (failures.length) {
    console.log('FAILURES: ' + failures.length);
    failures.forEach((f) => console.log('  ' + f));
    await sequelize.close();
    process.exit(1);
  }
  console.log('ALL CHECKS PASSED (' + (failures.length === 0 ? 'ok' : '') + ')');
  await sequelize.close();
  process.exit(0);
}

main().catch((error) => {
  console.error('SCENARIO ERROR:', error && error.stack ? error.stack : error);
  process.exit(2);
});
