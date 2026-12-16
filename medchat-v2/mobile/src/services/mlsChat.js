/**
 * Group chat over MLS (RFC 9420) for the mobile client.
 * Same wire/payload contract as web/src/services/mlsChat.mjs so web and
 * mobile devices interoperate in one MLS group.
 */

const MLS_CHAT_APP = 'loomed-chat';
const MLS_GROUP_PREFIX = 'loomed-mls-chat:';

function base64FromUtf8(text) {
  if (typeof btoa === 'function') {
    const bytes = new Uint8Array(text.length);
    for (let i = 0; i < text.length; i += 1) bytes[i] = text.charCodeAt(i) & 0xff;
    let binary = '';
    for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
    return btoa(binary);
  }
  return btoa(text);
}

function mlsGroupIdForChat(chatId) {
  if (!chatId) throw new Error('mls chat: chatId is required');
  return base64FromUtf8(`${MLS_GROUP_PREFIX}${chatId}`);
}

function chatMlsGroupId(chat) {
  if (!chat) throw new Error('mls chat: chat is required');
  if (chat.metadata && chat.metadata.mlsGroupId) return String(chat.metadata.mlsGroupId);
  return mlsGroupIdForChat(String(chat.chatId || chat.id));
}

function normalizeMessage(envelope, payload, chatId) {
  return {
    id: envelope.messageId ? `mls:${envelope.messageId}` : `mls-local:${payload.sentAt || Date.now()}`,
    mlsMessageId: envelope.messageId || null,
    transport: 'mls',
    chatId: payload.chatId || String(chatId || ''),
    epoch: envelope.epoch,
    senderUserId: String(payload.senderUserId || envelope.senderUserId || ''),
    senderDeviceId: String(payload.senderDeviceId || ''),
    kind: payload.kind || 'text',
    text: typeof payload.text === 'string' ? payload.text : '',
    attachments: Array.isArray(payload.attachments) ? payload.attachments : [],
    file: payload.file || null,
    createdAt: payload.sentAt || new Date().toISOString(),
    status: 'delivered',
    encrypted: true,
    verified: true,
  };
}

async function listChatKeyPackages(request, chatId) {
  if (typeof request !== 'function') throw new Error('mls chat: request adapter is required');
  const res = await request(`/api/mls/key-packages?chatId=${encodeURIComponent(String(chatId))}`);
  const data = res && res.data !== undefined ? res.data : res;
  return (data && data.keyPackages) || [];
}

async function syncChatMessages({ client, mlsGroupId, chatId, sinceEpoch, limit }) {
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

async function sendChatMessage({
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

async function addMissingDevices({ client, request, chatId, mlsGroupId }) {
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

async function ensureChatGroup({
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
    added = { error: err && err.code ? err.code : 'ADD_DEVICES_FAILED' };
  }
  return { mlsGroupId: gid, joined: true, created: true, needsInvite: false, added };
}

module.exports = {
  MLS_CHAT_APP,
  MLS_GROUP_PREFIX,
  mlsGroupIdForChat,
  chatMlsGroupId,
  listChatKeyPackages,
  ensureChatGroup,
  addMissingDevices,
  sendChatMessage,
  syncChatMessages,
};
