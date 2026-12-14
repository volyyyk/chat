/**
 * Подтверждение получения на временном релее — только после локального сохранения.
 *
 * Релей удаляет свою копию, как только её подтвердили все устройства-адресаты,
 * поэтому ack, отправленный до записи на диск, уничтожает единственную
 * оставшуюся копию. `saveThenAck` держит этот порядок и возвращает результат
 * обеих половин вместо исключения: вызывающий решает, что делать с ошибкой.
 */

/**
 * Ключ устройства, которому адресован конверт: только v3 несёт per-device
 * конверты. Для остальных алгоритмов доставка учитывается на уровне
 * пользователя (пустой ключ — так релей и хранит legacy-строки).
 */
export function deviceKeyForEnvelope(envelope, myKeyId) {
  if (!envelope || envelope.alg !== 'v3' || !myKeyId) return '';
  return String(myKeyId);
}

/**
 * Сначала `save`, затем `ack`. Если сохранение не удалось — ack не уходит
 * вовсе (локальная копия должна остаться хотя бы одна). Если не удался ack,
 * сохранённая копия остаётся, а вызывающий может повторить подтверждение.
 */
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
