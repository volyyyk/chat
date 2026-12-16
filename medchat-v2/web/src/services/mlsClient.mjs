/**
 * MLS group client (RFC 9420) over the Loomed MLS relay (/api/mls).
 *
 * Pure ESM, no React and no direct wasm/IndexedDB imports: everything comes
 * through createMlsClient({ invoke, request, store, userId, deviceId }), so
 * the same logic runs in the browser (wasm mlsInvoke) and in Node tests.
 *
 * The crypto engine (`core/src/mls_engine.rs`, OpenMLS 0.9.2) keeps all group
 * secrets in one opaque state blob; this module only persists that blob under
 * `mls.state.<userId>.<deviceId>` and never inspects it.
 *
 * Wire format: the server treats `ciphertext` as opaque base64. The client
 * packs the engine's output as base64(JSON):
 *   application: { mls: "<base64 mls message>" }
 *   commit:      { commit: "<base64>", welcome: "<base64>"? }
 *
 * Storage on the server is ephemeral (72h max, purged after every addressed
 * device acks). An ack is sent only after the engine processed the message
 * and the new state was written to the local store (save-then-ack).
 */

const CIPHERSUITE = 1; // MLS_128_DHKEMX25519_AES128GCM_SHA256_Ed25519

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';

export function bytesToBase64(bytes) {
  let out = '';
  for (let i = 0; i < bytes.length; i += 3) {
    const a = bytes[i];
    const b = i + 1 < bytes.length ? bytes[i + 1] : 0;
    const c = i + 2 < bytes.length ? bytes[i + 2] : 0;
    out += B64[a >> 2];
    out += B64[((a & 3) << 4) | (b >> 4)];
    out += i + 1 < bytes.length ? B64[((b & 15) << 2) | (c >> 6)] : '=';
    out += i + 2 < bytes.length ? B64[c & 63] : '=';
  }
  return out;
}

const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export function base64ToBytes(str) {
  if (typeof str !== 'string') throw new Error('mls: invalid base64');
  const clean = str.replace(/\s+/g, '');
  if (!BASE64_RE.test(clean)) throw new Error('mls: invalid base64');
  const pad = clean.endsWith('==') ? 2 : clean.endsWith('=') ? 1 : 0;
  const out = new Uint8Array(Math.floor((clean.length * 3) / 4) - pad);
  let p = 0;
  for (let i = 0; i < clean.length; i += 4) {
    const n =
      (B64.indexOf(clean[i]) << 18) |
      (B64.indexOf(clean[i + 1]) << 12) |
      ((clean[i + 2] === '=' ? 0 : B64.indexOf(clean[i + 2])) << 6) |
      (clean[i + 3] === '=' ? 0 : B64.indexOf(clean[i + 3]));
    if (p < out.length) out[p++] = (n >> 16) & 255;
    if (p < out.length) out[p++] = (n >> 8) & 255;
    if (p < out.length) out[p++] = n & 255;
  }
  return out;
}

export function utf8Encode(text) {
  const str = String(text);
  const bytes = [];
  for (let i = 0; i < str.length; i++) {
    let code = str.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < str.length) {
      const next = str.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        code = 0x10000 + ((code - 0xd800) << 10) + (next - 0xdc00);
        i++;
      }
    }
    if (code < 0x80) bytes.push(code);
    else if (code < 0x800) bytes.push(0xc0 | (code >> 6), 0x80 | (code & 63));
    else if (code < 0x10000) bytes.push(0xe0 | (code >> 12), 0x80 | ((code >> 6) & 63), 0x80 | (code & 63));
    else
      bytes.push(
        0xf0 | (code >> 18),
        0x80 | ((code >> 12) & 63),
        0x80 | ((code >> 6) & 63),
        0x80 | (code & 63)
      );
  }
  return new Uint8Array(bytes);
}

export function utf8Decode(bytes) {
  let i = 0;
  let out = '';
  const cont = () => bytes[i++] & 63;
  while (i < bytes.length) {
    const b = bytes[i++];
    let cp;
    if (b < 0x80) cp = b;
    else if (b < 0xe0) cp = ((b & 31) << 6) | cont();
    else if (b < 0xf0) cp = ((b & 15) << 12) | (cont() << 6) | cont();
    else cp = ((b & 7) << 18) | (cont() << 12) | (cont() << 6) | cont();
    if (cp > 0xffff) {
      cp -= 0x10000;
      out += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 1023));
    } else {
      out += String.fromCharCode(cp);
    }
  }
  return out;
}

/** Stable per-device MLS credential identity (base64). */
export function deviceIdentity(userId, deviceId) {
  return bytesToBase64(utf8Encode(`loomed:${userId}:${deviceId}`));
}

export function encodeWire(obj) {
  return bytesToBase64(utf8Encode(JSON.stringify(obj)));
}

export function decodeWire(str) {
  return JSON.parse(utf8Decode(base64ToBytes(str)));
}

export class MlsClientError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'MlsClientError';
    this.code = code;
  }
}

function parseEngineError(err) {
  const raw = err && err.message ? err.message : String(err);
  const idx = raw.indexOf(':');
  const code = idx > 0 ? raw.slice(0, idx) : 'MLS_ERROR';
  return new MlsClientError(code, raw.slice(idx + 1).trim() || raw);
}

export function createMlsClient({ invoke, request, store, userId, deviceId, identity }) {
  if (typeof invoke !== 'function') throw new Error('mls: invoke is required');
  if (typeof request !== 'function') throw new Error('mls: request is required');
  if (!store || typeof store.get !== 'function' || typeof store.set !== 'function') {
    throw new Error('mls: store with get/set is required');
  }
  if (!userId || !deviceId) throw new Error('mls: userId and deviceId are required');

  const identityB64 = identity || deviceIdentity(userId, deviceId);
  const stateKey = `mls.state.${userId}.${deviceId}`;
  let state = null;

  const unwrap = (res) => (res && res.data !== undefined ? res.data : res);
  const post = (path, body) => request(path, { method: 'POST', body });
  const get = (path) => request(path, { method: 'GET' });

  async function run(op, payload = {}) {
    let raw;
    try {
      raw = await invoke(JSON.stringify({ op, state, ...payload }));
    } catch (err) {
      if (err instanceof MlsClientError) throw err;
      throw parseEngineError(err);
    }
    let res;
    try {
      res = typeof raw === 'string' ? JSON.parse(raw) : raw;
    } catch (_) {
      throw new MlsClientError('BAD_RESPONSE', 'mls engine returned invalid JSON');
    }
    if (!res || res.ok !== true) {
      const rawMsg = res && res.error ? String(res.error) : 'MLS_ERROR: engine rejected request';
      throw parseEngineError(new Error(rawMsg));
    }
    return res;
  }

  async function ensureState() {
    if (state) return state;
    const saved = await store.get(stateKey);
    if (typeof saved === 'string' && saved.length > 0) {
      state = saved;
      return state;
    }
    const res = await run('init', { identity: identityB64 });
    state = res.state;
    await store.set(stateKey, state);
    return state;
  }

  async function call(op, payload) {
    await ensureState();
    const res = await run(op, payload);
    state = res.state;
    await store.set(stateKey, state);
    return res.result;
  }

  async function publishKeyPackage() {
    const result = await call('keyPackage');
    await post('/api/mls/key-packages', {
      deviceId,
      ciphersuite: CIPHERSUITE,
      keyPackage: result.keyPackage,
      keyPackageRef: result.keyPackageRef,
    });
    return result;
  }

  async function claimKeyPackage({ targetUserId, targetDeviceId }) {
    return unwrap(
      await post('/api/mls/key-packages/claim', {
        deviceId,
        targetUserId,
        targetDeviceId,
        ciphersuite: CIPHERSUITE,
      })
    );
  }

  async function createGroup({ mlsGroupId, chatId }) {
    const view = await call('createGroup', { groupId: mlsGroupId });
    await post('/api/mls/groups', {
      deviceId,
      mlsGroupId,
      chatId: chatId || undefined,
      ciphersuite: CIPHERSUITE,
      identity: identityB64,
    });
    return view;
  }

  async function groupInfo(mlsGroupId) {
    return unwrap(await get(`/api/mls/groups/${encodeURIComponent(mlsGroupId)}`));
  }

  async function addMembers({ mlsGroupId, chatId, devices }) {
    if (!Array.isArray(devices) || devices.length === 0) throw new Error('mls: devices required');
    const before = await call('groups');
    const priorLeaves = new Set(
      (((before.groups || []).find((g) => g.groupId === mlsGroupId) || {}).members || []).map(
        (m) => m.leafIndex
      )
    );
    const keyPackages = [];
    for (const d of devices) {
      const claim = await claimKeyPackage({ targetUserId: d.userId, targetDeviceId: d.deviceId });
      keyPackages.push(claim.keyPackage);
    }
    const added = await call('addMembers', { groupId: mlsGroupId, keyPackages });
    const fresh = (added.members || []).filter((m) => !priorLeaves.has(m.leafIndex));
    const addedDevices = devices.map((d, i) => {
      const leaf = fresh[i];
      return {
        userId: d.userId,
        deviceId: d.deviceId,
        identity: leaf ? leaf.identity : deviceIdentity(d.userId, d.deviceId),
        leafIndex: leaf ? leaf.leafIndex : undefined,
      };
    });
    const posted = await post(`/api/mls/groups/${encodeURIComponent(mlsGroupId)}/messages`, {
      deviceId,
      messageType: 'commit',
      epoch: added.epoch - 1,
      ciphertext: encodeWire({ commit: added.commit, welcome: added.welcome }),
      addedDevices,
    });
    return { epoch: added.epoch, messageId: unwrap(posted).message ? unwrap(posted).message.id : null };
  }

  async function removeMember({ mlsGroupId, identity: targetIdentity }) {
    const info = await groupInfo(mlsGroupId);
    const member = (info.members || []).find((m) => m.identity === targetIdentity);
    if (!member) throw new MlsClientError('NOT_GROUP_MEMBER', 'member not found');
    const removed = await call('removeMember', { groupId: mlsGroupId, leafIndex: member.leafIndex });
    const posted = await post(`/api/mls/groups/${encodeURIComponent(mlsGroupId)}/messages`, {
      deviceId,
      messageType: 'commit',
      epoch: removed.epoch - 1,
      ciphertext: encodeWire({ commit: removed.commit }),
      removedIdentities: [targetIdentity],
    });
    return { epoch: removed.epoch, messageId: unwrap(posted).message ? unwrap(posted).message.id : null };
  }

  async function joinGroup({ welcome }) {
    return call('joinGroup', { welcome });
  }

  async function sendApplication({ mlsGroupId, plaintext }) {
    const encrypted = await call('encrypt', {
      groupId: mlsGroupId,
      plaintext: bytesToBase64(utf8Encode(plaintext)),
    });
    const posted = await post(`/api/mls/groups/${encodeURIComponent(mlsGroupId)}/messages`, {
      deviceId,
      messageType: 'application',
      epoch: encrypted.epoch,
      ciphertext: encodeWire({ mls: encrypted.message }),
    });
    const data = unwrap(posted);
    return { epoch: encrypted.epoch, messageId: data.message ? data.message.id : null, purged: Boolean(data.purged) };
  }

  async function ack(messageId) {
    return unwrap(
      await post(`/api/mls/messages/${encodeURIComponent(messageId)}/ack`, { deviceId })
    );
  }

  async function hasGroup(mlsGroupId) {
    const view = await call('groups');
    return (view.groups || []).some((g) => g.groupId === mlsGroupId);
  }

  /**
   * Process one relayed message. Returns { plaintext?, kind, replay?, joined? }.
   * State is persisted before the ack leaves the device.
   */
  async function receive({ mlsGroupId, messageId, messageType, ciphertext }) {
    const wire = decodeWire(ciphertext);
    let outcome = { kind: messageType };
    let acked = false;
    try {
      if (wire.welcome && !(await hasGroup(mlsGroupId))) {
        await joinGroup({ welcome: wire.welcome });
        outcome = { kind: 'commit', joined: true };
      } else if (wire.commit || wire.mls) {
        const processed = await call('process', {
          groupId: mlsGroupId,
          message: wire.commit || wire.mls,
        });
        outcome = { kind: processed.kind, epoch: processed.epoch };
        if (processed.kind === 'application' && typeof processed.plaintext === 'string') {
          outcome.plaintext = utf8Decode(base64ToBytes(processed.plaintext));
        }
      } else {
        throw new MlsClientError('BAD_WIRE', 'relayed message carries no MLS payload');
      }
    } catch (err) {
      if (err instanceof MlsClientError && err.code === 'REPLAY') {
        // Already processed and stored earlier: confirm so the relay can purge.
        const res = await ack(messageId);
        return { kind: 'replay', replay: true, ack: res };
      }
      throw err;
    }
    const res = await ack(messageId);
    acked = true;
    return { ...outcome, ack: res, acked };
  }

  /**
   * Pull and process everything pending for this device from the relay.
   * Stops at the first message the engine cannot process yet (for example a
   * gap in commits) and leaves it un-acked so it can be retried.
   */
  async function sync({ mlsGroupId, sinceEpoch, limit }) {
    const params = new URLSearchParams({ deviceId });
    if (sinceEpoch !== undefined && sinceEpoch !== null) params.set('sinceEpoch', String(sinceEpoch));
    if (limit) params.set('limit', String(limit));
    const data = unwrap(
      await get(`/api/mls/groups/${encodeURIComponent(mlsGroupId)}/messages?${params.toString()}`)
    );
    const plaintexts = [];
    let processed = 0;
    let failed = null;
    for (const msg of data.messages || []) {
      try {
        const out = await receive({ mlsGroupId, messageId: msg.id, messageType: msg.messageType, ciphertext: msg.ciphertext });
        processed++;
        if (out.plaintext !== undefined) {
          plaintexts.push({
            messageId: msg.id,
            epoch: out.epoch,
            plaintext: out.plaintext,
            senderDeviceId: msg.senderDeviceId || null,
          });
        }
      } catch (err) {
        failed = {
          messageId: msg.id,
          epoch: Number(msg.epoch),
          code: err && err.code ? err.code : 'MLS_ERROR',
        };
        break;
      }
    }
    return { group: data.group, processed, plaintexts, failed };
  }

  function stateValue() {
    return state;
  }

  return {
    identity: identityB64,
    ensureState,
    stateValue,
    publishKeyPackage,
    claimKeyPackage,
    createGroup,
    groupInfo,
    hasGroup,
    addMembers,
    removeMember,
    joinGroup,
    sendApplication,
    receive,
    sync,
    ack,
  };
}
