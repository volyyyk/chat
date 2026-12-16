/**
 * Group chat over MLS (RFC 9420).
 *
 * Thin orchestration layer on top of createMlsClient: binds a server chat to a
 * deterministic MLS group id, creates the group on the first device, adds every
 * active device of every participant (multi-device), encrypts/decrypts chat
 * payloads as MLS application messages and verifies the relay-reported sender
 * device against the MLS-authenticated sender payload.
 *
 * Pure ESM: no React, no IndexedDB, no wasm imports. The caller injects the
 * MLS client and the authorized HTTP request adapter.
 */

import { bytesToBase64, utf8Encode } from './mlsClient.mjs';

export const MLS_CHAT_APP = 'loomed-chat';
export const MLS_GROUP_PREFIX = 'loomed-mls-chat:';

export function mlsGroupIdForChat(chatId) {
  if (chatId === undefined || chatId === null || String(chatId).length === 0) {
    throw new Error('mls chat: chatId is required');
  }
  return bytesToBase64(utf8Encode(`${MLS_GROUP_PREFIX}${chatId}`));
}

export function chatMlsGroupId(chat) {
  if (!chat) throw new Error('mls chat: chat is required');
  const metadata = chat.metadata && typeof chat.metadata === 'object' ? chat.metadata : null;
  if (metadata && typeof metadata.mlsGroupId === 'string' && metadata.mlsGroupId.length > 0) {
    return metadata.mlsGroupId;
  }
  return mlsGroupIdForChat(chat.chatId || chat.id);
}

export async function listChatKeyPackages(request, chatId) {
  if (typeof request !== 'function') throw new Error('mls chat: request adapter is required');
  const res = await request(`/api/mls/key-packages?chatId=${encodeURIComponent(chatId)}`, { method: 'GET' });
  const data = res && res.data !== undefined ? res.data : res;
  return data && Array.isArray(data.keyPackages) ? data.keyPackages : [];
}

function normalizeMessage(envelope, payload, chatId) {
  const createdAt =
    typeof payload.sentAt === 'string' && payload.sentAt.length > 0
      ? payload.sentAt
      : new Date().toISOString();
  return {
    id: `mls:${envelope.messageId}`,
    mlsMessageId: envelope.messageId,
    transport: 'mls',
    chatId: String(chatId),
    epoch: envelope.epoch,
    senderUserId: payload.senderUserId ? String(payload.senderUserId) : null,
    senderDeviceId: payload.senderDeviceId || envelope.senderDeviceId || null,
    kind: typeof payload.kind === 'string' ? payload.kind : 'text',
    text: typeof payload.text === 'string' ? payload.text : '',
    attachments: Array.isArray(payload.attachments) ? payload.attachments : [],
    file: payload.file || null,
    createdAt,
    status: 'sent',
    encrypted: true,
    verified: true,
  };
}

/**
 * Pull and process pending MLS messages, returning chat-level messages.
 * Invalid JSON, payloads for another app/chat, or a senderDeviceId that does
 * not match the relay-addressed sender device are dropped (still acked by the
 * MLS client because the MLS message itself was validly processed).
 */
export async function syncChatMessages({ client, mlsGroupId, chatId, sinceEpoch, limit }) {
  const result = await client.sync({ mlsGroupId, sinceEpoch, limit });
  const messages = [];
  for (const envelope of result.plaintexts || []) {
    let payload;
    try {
      payload = JSON.parse(envelope.plaintext);
    } catch (err) {
      continue;
    }
    if (!payload || payload.v !== 1 || payload.app !== MLS_CHAT_APP) continue;
    if (chatId && payload.chatId && String(payload.chatId) !== String(chatId)) continue;
    if (
      envelope.senderDeviceId &&
      payload.senderDeviceId &&
      String(envelope.senderDeviceId) !== String(payload.senderDeviceId)
    ) {
      continue;
    }
    messages.push(normalizeMessage(envelope, payload, chatId));
  }
  return {
    group: result.group,
    processed: result.processed,
    failed: result.failed,
    messages,
  };
}

export async function sendChatMessage({
  client,
  mlsGroupId,
  chatId,
  userId,
  deviceId,
  text = '',
  kind = 'text',
  attachments = [],
  file = null,
  sentAt = new Date().toISOString(),
}) {
  if (!client) throw new Error('mls chat: client is required');
  if (!userId) throw new Error('mls chat: userId is required');
  if (!deviceId) throw new Error('mls chat: deviceId is required');
  if (kind === 'text' && (typeof text !== 'string' || text.trim().length === 0)) {
    throw new Error('mls chat: text is required');
  }
  const payload = {
    v: 1,
    app: MLS_CHAT_APP,
    chatId: String(chatId),
    kind,
    text: typeof text === 'string' ? text : '',
    senderUserId: String(userId),
    senderDeviceId: deviceId,
    sentAt,
  };
  if (Array.isArray(attachments) && attachments.length > 0) payload.attachments = attachments;
  if (file) payload.file = file;

  const sent = await client.sendApplication({ mlsGroupId, plaintext: JSON.stringify(payload) });
  return {
    id: sent.messageId ? `mls:${sent.messageId}` : `mls-local:${Date.now()}`,
    mlsMessageId: sent.messageId || null,
    transport: 'mls',
    chatId: String(chatId),
    epoch: sent.epoch,
    senderUserId: String(userId),
    senderDeviceId: deviceId,
    kind,
    text: payload.text,
    attachments: payload.attachments || [],
    file: payload.file || null,
    createdAt: sentAt,
    status: sent.purged ? 'delivered' : 'sent',
    encrypted: true,
    verified: true,
  };
}

/**
 * Add every active KeyPackage device of the chat participants that is not yet
 * an active MLS member. Claiming through addMembers consumes one package per
 * device, so each participant's phone/tablet/laptop receives the Welcome.
 */
export async function addMissingDevices({ client, request, chatId, mlsGroupId }) {
  const packages = await listChatKeyPackages(request, chatId);
  if (packages.length === 0) return null;
  const info = await client.groupInfo(mlsGroupId);
  const members = (info && info.members) || [];
  const activeDevices = new Set(
    members
      .filter((m) => !m.status || m.status === 'active')
      .map((m) => m.deviceId)
      .filter(Boolean)
  );
  const seen = new Set();
  const devices = [];
  for (const pkg of packages) {
    if (!pkg || !pkg.userId || !pkg.deviceId) continue;
    if (activeDevices.has(pkg.deviceId) || seen.has(pkg.deviceId)) continue;
    seen.add(pkg.deviceId);
    devices.push({ userId: String(pkg.userId), deviceId: pkg.deviceId });
  }
  if (devices.length === 0) return null;
  const added = await client.addMembers({ mlsGroupId, chatId, devices });
  return { ...added, addedDevices: devices };
}

/**
 * Make the current device a member of the chat's MLS group.
 *
 * - already joined locally: returns immediately (epochs are advanced by sync);
 * - group exists on the relay and this device was added: sync processes the
 *   Welcome and joins;
 * - group does not exist yet: the first device creates it (createIfMissing) and
 *   adds all active devices of the chat participants;
 * - group exists but this device is not a member: returns needsInvite so the
 *   UI can wait until a member adds this device's KeyPackage.
 */
export async function ensureChatGroup({
  client,
  request,
  chatId,
  mlsGroupId,
  createIfMissing = true,
}) {
  if (!client) throw new Error('mls chat: client is required');
  const gid = mlsGroupId || mlsGroupIdForChat(chatId);
  if (await client.hasGroup(gid)) {
    return { mlsGroupId: gid, joined: true, created: false, needsInvite: false };
  }

  try {
    const synced = await syncChatMessages({ client, mlsGroupId: gid, chatId });
    if (await client.hasGroup(gid)) {
      return { mlsGroupId: gid, joined: true, created: false, needsInvite: false, synced };
    }
  } catch (err) {
    const code = err && err.code;
    if (code === 'NOT_GROUP_MEMBER') {
      return { mlsGroupId: gid, joined: false, created: false, needsInvite: true };
    }
    if (code && code !== 'GROUP_NOT_FOUND') throw err;
  }

  if (!createIfMissing) {
    return { mlsGroupId: gid, joined: false, created: false, needsInvite: true };
  }

  try {
    await client.createGroup({ mlsGroupId: gid, chatId });
  } catch (err) {
    if (err && err.code === 'GROUP_EXISTS') {
      try {
        const synced = await syncChatMessages({ client, mlsGroupId: gid, chatId });
        if (await client.hasGroup(gid)) {
          return { mlsGroupId: gid, joined: true, created: false, needsInvite: false, synced };
        }
      } catch (syncErr) {
        if (!(syncErr && syncErr.code === 'NOT_GROUP_MEMBER')) throw syncErr;
      }
      return { mlsGroupId: gid, joined: false, created: false, needsInvite: true };
    }
    throw err;
  }

  let added = null;
  try {
    added = await addMissingDevices({ client, request, chatId, mlsGroupId: gid });
  } catch (err) {
    // The group itself is created and usable; device fan-out retries on next sync.
    added = { error: err && err.code ? err.code : 'ADD_DEVICES_FAILED' };
  }
  return { mlsGroupId: gid, joined: true, created: true, needsInvite: false, added };
}
