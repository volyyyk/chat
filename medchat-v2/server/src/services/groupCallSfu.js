'use strict';

/**
 * Application-level SFU for group calls with frame-level E2EE.
 *
 * The SFU never receives plaintext or sender keys: it routes opaque encrypted
 * frames from each publisher only to participants subscribed to that media
 * kind. Rooms and subscriptions are ephemeral and live in process memory.
 */

function roomKey(chatId, callId) {
  return `${chatId}:${callId}`;
}

function createGroupCallSfu({ now = () => Date.now() } = {}) {
  const rooms = new Map();
  const socketRooms = new Map();

  function getRoom(key) {
    let room = rooms.get(key);
    if (!room) {
      room = { participants: new Map(), stats: { framesRouted: 0, framesDropped: 0, subscribers: 0 } };
      rooms.set(key, room);
    }
    return room;
  }

  function bindSocket(socketId, key) {
    let set = socketRooms.get(socketId);
    if (!set) {
      set = new Set();
      socketRooms.set(socketId, set);
    }
    set.add(key);
  }

  function join({ chatId, callId, socketId, userId, video = false }) {
    if (!chatId || !callId || !socketId || !userId) return null;
    const key = roomKey(chatId, callId);
    const room = getRoom(key);
    const existing = room.participants.get(socketId);
    const participant = {
      socketId,
      userId: String(userId),
      video: Boolean(video),
      subscribed: existing ? existing.subscribed : { audio: true, video: true },
      joinedAt: existing ? existing.joinedAt : now(),
    };
    room.participants.set(socketId, participant);
    bindSocket(socketId, key);
    return participant;
  }

  function leave({ chatId, callId, socketId }) {
    const key = roomKey(chatId, callId);
    const room = rooms.get(key);
    if (!room) return false;
    const removed = room.participants.delete(socketId);
    const bound = socketRooms.get(socketId);
    if (bound) {
      bound.delete(key);
      if (bound.size === 0) socketRooms.delete(socketId);
    }
    if (room.participants.size === 0) rooms.delete(key);
    return removed;
  }

  function removeSocket(socketId) {
    const bound = socketRooms.get(socketId);
    if (!bound) return;
    for (const key of Array.from(bound)) {
      const room = rooms.get(key);
      if (room) {
        room.participants.delete(socketId);
        if (room.participants.size === 0) rooms.delete(key);
      }
    }
    socketRooms.delete(socketId);
  }

  function setSubscription({ chatId, callId, socketId, audio, video }) {
    const room = rooms.get(roomKey(chatId, callId));
    if (!room) return null;
    const participant = room.participants.get(socketId);
    if (!participant) return null;
    participant.subscribed = {
      audio: audio === undefined ? participant.subscribed.audio : Boolean(audio),
      video: video === undefined ? participant.subscribed.video : Boolean(video),
    };
    return participant;
  }

  function routeFrame({ chatId, callId, socketId, kind, frame }) {
    const key = roomKey(chatId, callId);
    const room = rooms.get(key);
    if (!room) return { targets: [], dropped: 1 };
    const sender = room.participants.get(socketId);
    if (!sender) return { targets: [], dropped: 1 };
    const targets = [];
    for (const participant of room.participants.values()) {
      if (participant.socketId === socketId) continue;
      if (!participant.subscribed || !participant.subscribed[kind]) continue;
      targets.push(participant.socketId);
    }
    if (targets.length === 0) {
      room.stats.framesDropped += 1;
      return { targets, dropped: 1 };
    }
    room.stats.framesRouted += 1;
    return { targets, dropped: 0 };
  }

  function stats(chatId, callId) {
    const room = rooms.get(roomKey(chatId, callId));
    if (!room) return { participants: 0, framesRouted: 0, framesDropped: 0 };
    let subscribers = 0;
    for (const p of room.participants.values()) {
      if (p.subscribed.audio || p.subscribed.video) subscribers += 1;
    }
    return {
      participants: room.participants.size,
      subscribers,
      framesRouted: room.stats.framesRouted,
      framesDropped: room.stats.framesDropped,
    };
  }

  function reset() {
    rooms.clear();
    socketRooms.clear();
  }

  return { join, leave, removeSocket, setSubscription, routeFrame, stats, reset };
}

const defaultSfu = createGroupCallSfu();

module.exports = { createGroupCallSfu, defaultSfu };
