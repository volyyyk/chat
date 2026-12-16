/**
 * Оркестрация прямого переноса поверх нативного модуля LoomedDirect.
 *
 * Старое устройство (отправитель): показывает QR, ждёт подключения нового
 * устройства и отправляет зашифрованный снимок. На iOS входящее приглашение
 * сначала подтверждается пользователем (onInvitation → confirmInvitation).
 * Новое устройство (получатель): сканирует QR, выбирает найденное устройство
 * и принимает файл, проверяя SHA-512 и расшифровывая снимок.
 */
import {
  DIRECT_PORT,
  DIRECT_TRANSPORTS,
  directLinkRole,
  normalizeDirectPeers,
} from '../../modules/loomed-direct/src/directProtocol';
import { sendDirectFile, receiveDirectFile } from './directTransfer';

function subscribe(emitter, event, handler) {
  if (!emitter || typeof emitter.addListener !== 'function') {
    return { remove() {} };
  }
  const sub = emitter.addListener(event, handler);
  return {
    remove() {
      try {
        if (sub && typeof sub.remove === 'function') sub.remove();
      } catch {
        // Подписка уже удалена.
      }
    },
  };
}

function cleanup(subs) {
  subs.forEach((sub) => sub.remove());
  subs.length = 0;
}

export function startSenderLink({ native, platform, prepared, emitter, onStatus, onProgress, onInvitation }) {
  const subs = [];
  let settled = false;
  let listening = false;
  let resolvePromise;
  let rejectPromise;
  const promise = new Promise((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  const status = (value, detail) => {
    if (typeof onStatus === 'function') onStatus(value, detail);
  };
  const finish = (fn, value) => {
    if (settled) return;
    settled = true;
    fn(value);
  };

  const sendOver = async (connectionId) => {
    status('sending');
    try {
      const result = await sendDirectFile(native, connectionId, prepared);
      finish(resolvePromise, result);
      status('done', result);
    } catch (error) {
      finish(rejectPromise, error);
      status('error', error);
    }
  };

  const onConnected = (payload) => {
    if (!payload || settled) return;
    if (platform === 'ios') {
      if (payload.state === 'connected' && payload.peer) sendOver(payload.peer);
      return;
    }
    if (payload.connected !== true) return;
    if (listening) return;
    listening = true;
    const role = directLinkRole({ platform, isGroupOwner: Boolean(payload.isGroupOwner), port: DIRECT_PORT });
    status('connecting', role);
    if (role.action === 'listen') {
      native.listen(role.port).then(
        () => status('waiting-peer'),
        (error) => {
          finish(rejectPromise, error);
          status('error', error);
        }
      );
    } else {
      native.connectSocket(role.host, role.port).then(
        (connectionId) => sendOver(connectionId),
        (error) => {
          finish(rejectPromise, error);
          status('error', error);
        }
      );
    }
  };

  subs.push(subscribe(emitter, 'onConnection', onConnected));
  subs.push(subscribe(emitter, 'onIncomingConnection', (payload) => {
    if (payload && payload.connectionId) sendOver(payload.connectionId);
  }));
  subs.push(subscribe(emitter, 'onInvitation', (payload) => {
    const peer = payload && (payload.peer || payload.name);
    if (!peer) return;
    status('confirm');
    if (typeof onInvitation === 'function') onInvitation(peer);
  }));
  subs.push(subscribe(emitter, 'onTransferProgress', (payload) => {
    if (typeof onProgress === 'function' && payload) onProgress(payload);
  }));
  subs.push(subscribe(emitter, 'onError', (payload) => {
    const error = new Error((payload && payload.message) || 'Ошибка прямого канала');
    finish(rejectPromise, error);
    status('error', error);
  }));

  const confirmInvitation = (accept) => {
    if (platform !== 'ios') return;
    try {
      native.respondInvitation(Boolean(accept));
    } catch (error) {
      finish(rejectPromise, error);
      status('error', error);
      return;
    }
    status(accept ? 'connecting' : 'confirm');
    if (!accept) {
      finish(rejectPromise, new Error('Приглашение отклонено'));
    }
  };

  const cancel = () => {
    cleanup(subs);
    finish(rejectPromise, new Error('Передача отменена'));
    if (native && platform === 'ios' && typeof native.respondInvitation === 'function') {
      try {
        native.respondInvitation(false);
      } catch {
        // Приглашения не было.
      }
    }
  };

  status('discovering');
  Promise.resolve(native.startDiscovery()).catch((error) => {
    finish(rejectPromise, error);
    status('error', error);
  });

  return {
    promise,
    confirmInvitation,
    cancel,
    transport: platform === 'ios' ? DIRECT_TRANSPORTS.IOS : DIRECT_TRANSPORTS.ANDROID,
  };
}

export function startReceiverLink({ native, platform, qrValue, destPath, emitter, onStatus, onProgress }) {
  const subs = [];
  let settled = false;
  let connecting = false;
  let resolvePromise;
  let rejectPromise;
  const promise = new Promise((resolve, reject) => {
    resolvePromise = resolve;
    rejectPromise = reject;
  });
  const status = (value, detail) => {
    if (typeof onStatus === 'function') onStatus(value, detail);
  };
  const finish = (fn, value) => {
    if (settled) return;
    settled = true;
    fn(value);
  };

  const receiveOver = async (connectionId) => {
    status('receiving');
    try {
      const result = await receiveDirectFile({ native, connectionId, qrValue, destPath });
      finish(resolvePromise, result);
      status('done', result);
    } catch (error) {
      finish(rejectPromise, error);
      status('error', error);
    }
  };

  subs.push(subscribe(emitter, 'onPeers', (payload) => {
    status('peers', normalizeDirectPeers(payload));
  }));
  subs.push(subscribe(emitter, 'onConnection', (payload) => {
    if (!payload || settled) return;
    if (platform === 'ios') {
      if (payload.state === 'connected' && payload.peer) receiveOver(payload.peer);
      return;
    }
    if (payload.connected !== true || connecting) return;
    connecting = true;
    const role = directLinkRole({ platform, isGroupOwner: Boolean(payload.isGroupOwner), port: DIRECT_PORT });
    status('connecting', role);
    if (role.action === 'listen') {
      native.listen(role.port).then(
        () => status('waiting-peer'),
        (error) => {
          finish(rejectPromise, error);
          status('error', error);
        }
      );
    } else {
      native.connectSocket(role.host, role.port).then(
        (connectionId) => receiveOver(connectionId),
        (error) => {
          finish(rejectPromise, error);
          status('error', error);
        }
      );
    }
  }));
  subs.push(subscribe(emitter, 'onIncomingConnection', (payload) => {
    if (payload && payload.connectionId) receiveOver(payload.connectionId);
  }));
  subs.push(subscribe(emitter, 'onTransferProgress', (payload) => {
    if (typeof onProgress === 'function' && payload) onProgress(payload);
  }));
  subs.push(subscribe(emitter, 'onError', (payload) => {
    const error = new Error((payload && payload.message) || 'Ошибка прямого канала');
    finish(rejectPromise, error);
    status('error', error);
  }));

  const connectToPeer = (peerId) => {
    if (!peerId || settled) return;
    status('inviting', { peerId });
    const call = platform === 'ios' ? native.invite(peerId) : native.connect(peerId);
    Promise.resolve(call).catch((error) => {
      finish(rejectPromise, error);
      status('error', error);
    });
  };

  const cancel = () => {
    cleanup(subs);
    finish(rejectPromise, new Error('Передача отменена'));
  };

  status('discovering');
  Promise.resolve(native.startDiscovery()).catch((error) => {
    finish(rejectPromise, error);
    status('error', error);
  });

  return {
    promise,
    connectToPeer,
    cancel,
    transport: platform === 'ios' ? DIRECT_TRANSPORTS.IOS : DIRECT_TRANSPORTS.ANDROID,
  };
}
