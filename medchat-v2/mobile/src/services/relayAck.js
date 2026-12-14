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
