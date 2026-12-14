/**
 * Envelope v3 through the mobile service, end to end.
 *
 * The service functions the chat screen calls are exercised with real crypto:
 * a device identity is created and published, a message is sealed for every
 * device of both participants, and the peer device opens it. Storage and the
 * network are the only fakes. A regression here would be a delivery failure or
 * a downgrade, so the tests also pin replay rejection and tamper rejection.
 */

const mockStorage = new Map();
const mockSecure = new Map();

jest.mock('@react-native-async-storage/async-storage', () => ({
  __esModule: true,
  default: {
    getItem: jest.fn(async (key) => (mockStorage.has(key) ? mockStorage.get(key) : null)),
    setItem: jest.fn(async (key, value) => { mockStorage.set(key, String(value)); }),
    removeItem: jest.fn(async (key) => { mockStorage.delete(key); }),
  },
}));

jest.mock('expo-secure-store', () => ({
  __esModule: true,
  WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'WHEN_UNLOCKED_THIS_DEVICE_ONLY',
  isAvailableAsync: jest.fn(async () => true),
  getItemAsync: jest.fn(async (key) => (mockSecure.has(key) ? mockSecure.get(key) : null)),
  setItemAsync: jest.fn(async (key, value) => { mockSecure.set(key, String(value)); }),
  deleteItemAsync: jest.fn(async (key) => { mockSecure.delete(key); }),
}));

jest.mock('react-native', () => ({ Platform: { OS: 'ios' } }), { virtual: true });
jest.mock('expo/virtual/env', () => ({ env: {} }), { virtual: true });
jest.mock('../config/config', () => ({ API_BASE_URL: 'https://api.test' }));
jest.mock('./diagnosticsLogger', () => ({
  logDiagnostic: (event, details) => {
    global.__events = global.__events || [];
    global.__events.push([event, details]);
  },
}));

const svc = require('./e2eCryptoService');
const {
  ChatReplayGuard,
  buildDeviceBundle,
  createDeviceIdentity,
  openDeviceEnvelope,
  publishedIdentity,
} = require('../../modules/medcore-crypto/src/v3Chat.js');

const API = 'https://api.test/api';
const ME = 'user-me';
const PEER = 'user-2';

let registry = [];
let posted = [];
let CHAT = 'chat-1';
let chatCounter = 0;

function json(body, ok = true, status = 200) {
  return { ok, status, json: async () => body };
}

beforeEach(() => {
  mockStorage.clear();
  mockSecure.clear();
  registry = [];
  posted = [];
  // Свой чат на тест: кэш ключей чата в сервисе процессный, и общий chatId
  // подсовывал бы ключи предыдущего теста.
  chatCounter += 1;
  CHAT = 'chat-' + chatCounter;
  mockStorage.set('authToken', 'token');
  global.fetch = jest.fn(async (url, options = {}) => {
    if (url === API + '/keys' && options.method === 'POST') {
      const body = JSON.parse(options.body);
      posted.push(body);
      registry = registry.filter((key) => key.keyId !== body.keyId)
        .concat([{ ...body, userId: ME, active: true }]);
      return json({ data: body });
    }
    if (url.startsWith(API + '/chats/') && url.endsWith('/keys')) {
      return json({ data: registry });
    }
    return json({}, false, 404);
  });
});

async function registerMine() {
  await svc.ensureRegisteredKey('token', ME, 'jest');
  return posted[0];
}

function addPeer(peerIdentity) {
  const published = publishedIdentity(peerIdentity);
  registry = registry.filter((key) => key.keyId !== 'peer-dev').concat([{
    userId: PEER,
    keyId: 'peer-dev',
    publicKey: published.publicKey,
    signingPublicKey: published.signingPublicKey,
    pqPublicKey: published.pqPublicKey,
    algorithm: 'x25519-box',
    active: true,
  }]);
}

test('registration publishes signing and ML-KEM keys beside the device key', async () => {
  const mine = await registerMine();

  expect(mine.publicKey).toBeTruthy();
  expect(mine.signingPublicKey).toBeTruthy();
  expect(svc.base64ToBytes(mine.signingPublicKey)).toHaveLength(32);
  expect(svc.base64ToBytes(mine.pqPublicKey)).toHaveLength(32 + 1184);

  const identity = await svc.ensureV3Identity(ME);
  expect(identity.pq).toBeTruthy();
  expect(identity.pq.publicKey).toHaveLength(1184);
});

test('a v3 message sealed on this phone opens on the peer device', async () => {
  const mine = await registerMine();
  const peer = createDeviceIdentity({ withPq: true });
  addPeer(peer);

  const keys = await svc.getChatKeysAll('token', CHAT);
  const plan = svc.planChatEncryption([ME, PEER], keys);
  expect(plan.alg).toBe('x25519-box');

  const bundle = await svc.encryptWithPlan('привет, коллега', plan, {
    chatId: CHAT, myUserId: ME, keys,
  });

  expect(bundle.v).toBe(3);
  // Своё устройство-отправитель в bundle не входит: оно показывает текст
  // локально, а конверт нужен только остальным устройствам участников.
  expect(bundle.envelopes.map((e) => e.to).sort()).toEqual(['peer-dev']);

  const forPeer = bundle.envelopes.find((e) => e.to === 'peer-dev');
  const text = openDeviceEnvelope({
    envelope: forPeer,
    identity: peer,
    senderSigningPublicKey: mine.signingPublicKey,
    chatId: CHAT,
    guard: new ChatReplayGuard(),
  });
  expect(text).toBe('привет, коллега');
});

test('an incoming v3 message decrypts through the chat path', async () => {
  const mine = await registerMine();
  const peer = createDeviceIdentity({ withPq: true });
  addPeer(peer);

  const inbound = buildDeviceBundle({
    chatId: CHAT,
    sender: { userId: PEER, keyId: 'peer-dev', signingSecretKey: peer.signingSecretKey },
    devices: [{
      userId: ME,
      keyId: mine.keyId,
      publicKey: mine.publicKey,
      signingPublicKey: mine.signingPublicKey,
      pqPublicKey: mine.pqPublicKey,
    }],
    plaintext: 'from the peer',
    seq: 1,
  });
  const message = { id: 'm1', chatId: CHAT, senderId: PEER, metadata: { e2e: inbound } };

  const envelope = svc.getEnvelope(message);
  expect(envelope.v).toBe(3);
  await expect(svc.decryptAnyEnvelope(envelope, message, ME)).resolves.toBe('from the peer');
});

test('a replayed v3 message is refused after the first open', async () => {
  const mine = await registerMine();
  const peer = createDeviceIdentity();
  addPeer(peer);

  const inbound = buildDeviceBundle({
    chatId: CHAT,
    sender: { userId: PEER, keyId: 'peer-dev', signingSecretKey: peer.signingSecretKey },
    devices: [{
      userId: ME,
      keyId: mine.keyId,
      publicKey: mine.publicKey,
      signingPublicKey: mine.signingPublicKey,
      pqPublicKey: mine.pqPublicKey,
    }],
    plaintext: 'only once',
    seq: 7,
  });
  const message = { id: 'm2', chatId: CHAT, senderId: PEER, metadata: { e2e: inbound } };
  const envelope = svc.getEnvelope(message);

  await expect(svc.decryptAnyEnvelope(envelope, message, ME)).resolves.toBe('only once');
  await expect(svc.decryptAnyEnvelope(envelope, message, ME)).resolves.toBeNull();
});

test('a tampered v3 envelope does not decrypt', async () => {
  const mine = await registerMine();
  const peer = createDeviceIdentity();
  addPeer(peer);

  const inbound = buildDeviceBundle({
    chatId: CHAT,
    sender: { userId: PEER, keyId: 'peer-dev', signingSecretKey: peer.signingSecretKey },
    devices: [{
      userId: ME,
      keyId: mine.keyId,
      publicKey: mine.publicKey,
      signingPublicKey: mine.signingPublicKey,
      pqPublicKey: mine.pqPublicKey,
    }],
    plaintext: 'authentic',
    seq: 3,
  });
  const tampered = JSON.parse(JSON.stringify(inbound));
  const body = tampered.envelopes[0].ct;
  tampered.envelopes[0].ct = body.slice(0, -4) + (body.endsWith('AAAA') ? 'BBBB' : 'AAAA');
  const message = { id: 'm3', chatId: CHAT, senderId: PEER, metadata: { e2e: tampered } };

  await expect(svc.decryptAnyEnvelope(svc.getEnvelope(message), message, ME)).resolves.toBeNull();
});

// ---- Temporary relay: the phone must save before it acknowledges ----

const relayAck = require('./relayAck');

test('relayAck: a failed local write sends no ack at all', async () => {
  const calls = [];
  const outcome = await relayAck.saveThenAck({
    save: async () => {
      calls.push('save');
      throw new Error('disk full');
    },
    ack: async () => {
      calls.push('ack');
      return { purged: true };
    },
  });

  expect(calls).toEqual(['save']);
  expect(outcome).toMatchObject({ saved: false, acked: false, purged: false });
  expect(outcome.error.message).toBe('disk full');
});

test('relayAck: the SQLite write resolves before the ack leaves the phone', async () => {
  const calls = [];
  const outcome = await relayAck.saveThenAck({
    save: async () => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      calls.push('save');
    },
    ack: async () => {
      calls.push('ack');
      return { purged: true, remaining: 0 };
    },
  });

  expect(calls).toEqual(['save', 'ack']);
  expect(outcome).toMatchObject({ saved: true, acked: true, purged: true });
});

test('relayAck: an ack failure keeps the local copy for a retry', async () => {
  const outcome = await relayAck.saveThenAck({
    save: async () => {},
    ack: async () => {
      throw new Error('HTTP 503');
    },
  });

  expect(outcome).toMatchObject({ saved: true, acked: false });
  expect(outcome.error.message).toBe('HTTP 503');
});

test('relayAck: only v3 envelopes are acknowledged per device key', () => {
  expect(relayAck.deviceKeyForEnvelope({ alg: 'v3' }, 'device-bob-1')).toBe('device-bob-1');
  expect(relayAck.deviceKeyForEnvelope({ alg: 'olm-v1' }, 'device-bob-1')).toBe('');
  expect(relayAck.deviceKeyForEnvelope({ alg: 'v3' }, undefined)).toBe('');
});

test('relayAck: a file saved on the phone is acknowledged for this device', async () => {
  const calls = [];
  const request = async (path, body) => {
    calls.push({ path, body });
    return { purged: true };
  };

  const outcome = await relayAck.ackFileSaved({ request, fileId: 'file-1', deviceKeyId: 'device-bob-1' });

  expect(calls).toEqual([{ path: '/api/files/file-1/ack', body: { deviceKeyId: 'device-bob-1' } }]);
  expect(outcome).toMatchObject({ purged: true, error: null });
});

test('relayAck: a legacy file falls back to a user-level acknowledgement', async () => {
  const calls = [];
  const request = async (path, body) => {
    calls.push({ path, body });
    if (body.deviceKeyId) throw new Error('HTTP 403');
    return { purged: true };
  };

  const outcome = await relayAck.ackFileSaved({ request, fileId: 'file-2', deviceKeyId: 'device-bob-1' });

  expect(calls.map((c) => c.body)).toEqual([{ deviceKeyId: 'device-bob-1' }, {}]);
  expect(outcome).toMatchObject({ purged: true, error: null });
});

test('relayAck: a file acknowledgement that fails twice reports the error', async () => {
  const request = async () => {
    throw new Error('HTTP 503');
  };

  const outcome = await relayAck.ackFileSaved({ request, fileId: 'file-3', deviceKeyId: '' });

  expect(outcome.acked).toBe(false);
  expect(outcome.error.message).toBe('HTTP 503');
});

// ---- Delete for both: local delete first, ack after, per-device tombstones ----
const deletionCommands = require('./deletionCommands');

test('deletionCommands: no ack leaves when the local copy could not be deleted', async () => {
  const calls = [];
  const request = async (path) => { calls.push(path); return {}; };

  const outcome = await deletionCommands.applyDeletionCommand(
    request,
    { id: 'cmd-1', messageId: 'm-1' },
    { removeLocal: async () => { throw new Error('SQLite is locked'); }, deviceKeyId: 'device-bob-1' }
  );

  expect(outcome.applied).toBe(false);
  expect(outcome.acked).toBe(false);
  expect(calls).toEqual([]);
});

test('deletionCommands: ack names this device so its tombstone can be confirmed', async () => {
  const seen = [];
  const request = async (path, body) => { seen.push([path, body]); return {}; };

  const outcome = await deletionCommands.applyDeletionCommand(
    request,
    { id: 'cmd-7', messageId: 'm-7' },
    { removeLocal: async () => {}, deviceKeyId: 'device-bob-1' }
  );

  expect(outcome).toMatchObject({ applied: true, acked: true, error: null });
  expect(seen).toEqual([['/api/messages/deletions/cmd-7/ack', { deviceKeyId: 'device-bob-1' }]]);
});

test('deletionCommands: a failed ack keeps the local delete and reports the error', async () => {
  let removed = null;
  const request = async () => { throw new Error('HTTP 503'); };

  const outcome = await deletionCommands.applyDeletionCommand(
    request,
    { id: 'cmd-8', messageId: 'm-8' },
    { removeLocal: async (id) => { removed = id; }, deviceKeyId: 'device-bob-1' }
  );

  expect(removed).toBe('m-8');
  expect(outcome.applied).toBe(true);
  expect(outcome.acked).toBe(false);
  expect(outcome.error.message).toBe('HTTP 503');
});

test('deletionCommands: sync applies only the pending tombstones of this key', async () => {
  const acked = [];
  const request = async (path, body) => {
    if (path === '/api/messages/deletions/pending') {
      expect(body).toEqual({ deviceKeyId: 'device-bob-1' });
      return { commands: [{ id: 'cmd-a', messageId: 'm-a' }, { id: 'cmd-b', messageId: 'm-b' }] };
    }
    acked.push(path);
    if (path.includes('cmd-b')) throw new Error('HTTP 403');
    return {};
  };
  const removed = [];

  const result = await deletionCommands.syncPendingDeletions(request, 'device-bob-1', {
    removeLocal: async (id) => { removed.push(id); },
  });

  expect(removed).toEqual(['m-a', 'm-b']);
  expect(acked).toEqual(['/api/messages/deletions/cmd-a/ack', '/api/messages/deletions/cmd-b/ack']);
  expect(result.unacked.map((u) => u.command.id)).toEqual(['cmd-b']);
});

test('deletionCommands: delete-everywhere is signed by the device or not sent at all', async () => {
  const seen = [];
  const request = async (path, body) => { seen.push([path, body]); return {}; };

  // No key material: nothing is sent, so the server never sees an unsigned
  // command pretending to be authenticated.
  await expect(deletionCommands.requestDeleteEverywhere(request, 'm-1', null)).rejects.toThrow(
    /commandId, signingSecretKey and keyId/
  );
  expect(seen).toEqual([]);

  const { ed25519 } = require('@noble/curves/ed25519');
  const secret = ed25519.utils.randomPrivateKey();
  const publicKey = ed25519.getPublicKey(secret);
  const commandId = deletionCommands.randomCommandId();

  await deletionCommands.requestDeleteEverywhere(request, 'm-1', {
    commandId,
    keyId: 'device-a',
    userId: 'user-a',
    chatId: 'chat-a',
    signingSecretKey: secret,
  });

  const [path, body] = seen[0];
  expect(path).toBe('/api/messages/m-1/delete-everywhere');
  expect(body).toMatchObject({ commandId, initiatorDeviceKeyId: 'device-a' });
  expect(typeof body.signedAt).toBe('string');

  // The bytes the server will re-derive verify against the device's public key.
  const fields = {
    commandId,
    messageId: 'm-1',
    chatId: 'chat-a',
    initiatorUserId: 'user-a',
    initiatorDeviceKeyId: 'device-a',
    scope: 'everywhere',
    targets: 'server-derived',
    createdAt: new Date(body.signedAt),
    expiresAt: new Date(new Date(body.signedAt).getTime() + deletionCommands.COMMAND_TTL_MS),
  };
  const bytes = deletionCommands.canonicalTombstoneBytes(fields);
  const signature = Buffer.from(body.signature, 'base64');
  expect(ed25519.verify(signature, bytes, publicKey)).toBe(true);

  // A different chat in the same command no longer verifies.
  const moved = deletionCommands.canonicalTombstoneBytes({ ...fields, chatId: 'chat-b' });
  expect(ed25519.verify(signature, moved, publicKey)).toBe(false);
});

// ---- Statuses (§6.2) and local trigger highlighting (§7.1) ----
const messageStatus = require('./messageStatus');
const triggerHighlight = require('./triggerHighlight');

test('messageStatus: labels cover the seven real states and nothing invented', () => {
  const states = ['sending', 'sent', 'delivered', 'read', 'deleting', 'undelivered', 'failed'];
  expect(states.map((s) => messageStatus.statusLabel(s))).toEqual([
    'Отправляется',
    'На сервере',
    'Принято собеседником',
    'Прочитано',
    'Удаление с сервера',
    'Не доставлено за 3 дня',
    'Ошибка',
  ]);
  expect(messageStatus.statusLabel('delivered-forever')).toBeNull();
});

test('messageStatus: statuses come from the server route, never guessed locally', async () => {
  const seen = [];
  const request = async (path, body) => {
    seen.push([path, body]);
    return { data: [{ messageId: 'm-1', status: 'read' }] };
  };

  const map = await messageStatus.fetchMessageStatuses(request, 'chat-1', ['m-1', 'm-2']);

  expect(seen).toEqual([['/api/chats/chat-1/message-status', { messageIds: ['m-1', 'm-2'] }]]);
  expect(map).toEqual({ 'm-1': 'read' });
});

test('messageStatus: an empty list never hits the network', async () => {
  let called = false;
  const map = await messageStatus.fetchMessageStatuses(async () => { called = true; return {}; }, 'chat-1', []);
  expect(called).toBe(false);
  expect(map).toEqual({});
});

test('triggerHighlight: three categories, whole words only, text round-trips', () => {
  const symptom = triggerHighlight.highlightTriggers('Сильная боль и рвота');
  expect(symptom.filter((s) => s.category === 'symptom').map((s) => s.text)).toEqual(['боль', 'рвота']);
  expect(symptom.map((s) => s.text).join('')).toBe('Сильная боль и рвота');

  const improvement = triggerHighlight.highlightTriggers('Стало легче и свободнее');
  expect(improvement.filter((s) => s.category === 'improvement').map((s) => s.text)).toEqual(['легче', 'свободнее']);

  const question = triggerHighlight.highlightTriggers('Подскажите, что делать');
  expect(question.filter((s) => s.category === 'question').map((s) => s.text)).toEqual(['Подскажите']);
});

test('triggerHighlight: «большой» is not «боль» and words inside words do not match', () => {
  const segments = triggerHighlight.highlightTriggers('Большой дом и небольшая проблема');
  expect(segments.some((s) => s.category)).toBe(false);
  expect(triggerHighlight.hasTriggers('Больно дышать')).toBe(true);
  expect(triggerHighlight.hasTriggers('Всё хорошо')).toBe(false);
});
