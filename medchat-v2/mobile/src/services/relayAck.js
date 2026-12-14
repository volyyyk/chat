/**
 * Relay acknowledgement on the phone — only after the message is on disk.
 *
 * The relay deletes its copy when the last addressed device acknowledges, so an
 * ack sent before the SQLite write destroys the only remaining copy. The order
 * here mirrors `web/src/services/relayAck.js`; both clients must keep it.
 */

export function deviceKeyForEnvelope(envelope, myKeyId) {
  if (!envelope || envelope.alg !== 'v3' || !myKeyId) return '';
  return String(myKeyId);
}

/**
 * Файл уже записан на устройство — подтверждаем доставку. Строка доставки
 * бывает на устройство (v3-вложение) или на пользователя (legacy), поэтому
 * при отказе по ключу устройства повторяем без него; обе попытки идемпотентны.
 */
export async function ackFileSaved({ request, fileId, deviceKeyId }) {
  const attempt = async (keyId) => {
    const result = await request(`/api/files/${fileId}/ack`, keyId ? { deviceKeyId: keyId } : {});
    return result || {};
  };

  try {
    return { ...(await attempt(deviceKeyId)), error: null };
  } catch (error) {
    if (!deviceKeyId) return { acked: false, purged: false, error };
    try {
      return { ...(await attempt('')), error: null };
    } catch (retryError) {
      return { acked: false, purged: false, error: retryError };
    }
  }
}

export async function saveThenAck({ save, ack }) {
  if (typeof save !== 'function' || typeof ack !== 'function') {
    throw new TypeError('saveThenAck requires save and ack functions');
  }

  try {
    await save();
  } catch (error) {
    return { saved: false, acked: false, purged: false, remaining: null, error };
  }

  try {
    const result = (await ack()) || {};
    return {
      saved: true,
      acked: true,
      purged: !!result.purged,
      remaining: typeof result.remaining === 'number' ? result.remaining : null,
      error: null,
    };
  } catch (error) {
    return { saved: true, acked: false, purged: false, remaining: null, error };
  }
}
