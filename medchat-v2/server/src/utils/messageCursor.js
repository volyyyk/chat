'use strict';

/**
 * Keyset-пагинация истории (как в Discord/Telegram): курсор — составной
 * (createdAt, id), а не offset. Сообщения с одинаковым createdAt больше не
 * теряются и не дублируются на границе страниц, а выборка идёт по индексу
 * (chat_id, created_at) без COUNT(*) по всему чату.
 *
 * Формат курсора: base64url("<ISO-8601 createdAt>|<id>").
 */

const MAX_LIMIT = 100;
const DEFAULT_LIMIT = 50;
const SEPARATOR = '|';

function clampLimit(raw) {
  const parsed = parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return DEFAULT_LIMIT;
  return Math.min(Math.max(parsed, 1), MAX_LIMIT);
}

function clampPage(raw) {
  const parsed = parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed > 1 ? parsed : 1;
}

function encodeCursor(message) {
  if (!message || !message.id) return null;
  const createdAt = message.createdAt instanceof Date
    ? message.createdAt
    : new Date(message.createdAt);
  if (Number.isNaN(createdAt.getTime())) return null;
  return Buffer
    .from(`${createdAt.toISOString()}${SEPARATOR}${message.id}`, 'utf8')
    .toString('base64url');
}

function decodeCursor(raw) {
  if (typeof raw !== 'string' || !raw) return null;
  let decoded;
  try {
    decoded = Buffer.from(raw, 'base64url').toString('utf8');
  } catch {
    return null;
  }
  const index = decoded.indexOf(SEPARATOR);
  if (index <= 0) return null;
  const id = decoded.slice(index + 1);
  const createdAt = new Date(decoded.slice(0, index));
  if (!id || Number.isNaN(createdAt.getTime())) return null;
  return { createdAt, id };
}

/**
 * Разбирает query в окно выборки. Режим keyset включается курсором
 * (поле cursor) или старыми before/after (ISO-8601): в нём offset и
 * COUNT(*) не используются.
 */
function parseMessageWindow(query = {}) {
  const limit = clampLimit(query.limit);
  const page = clampPage(query.page);
  const cursor = decodeCursor(query.cursor);
  const before = query.before ? new Date(query.before) : null;
  const after = query.after ? new Date(query.after) : null;
  const beforeTs = before && !Number.isNaN(before.getTime()) ? before : null;
  const afterTs = after && !Number.isNaN(after.getTime()) ? after : null;

  return {
    limit,
    page,
    offset: (page - 1) * limit,
    cursor,
    before: cursor || beforeTs ? beforeTs : null,
    after: afterTs,
    keyset: Boolean(cursor || beforeTs || afterTs),
  };
}

/** Составное сравнение (createdAt, id) < | > курсора. */
function keysetCondition(cursor, direction, Op) {
  const op = direction === 'after' ? Op.gt : Op.lt;
  return {
    [Op.or]: [
      { createdAt: { [op]: cursor.createdAt } },
      { createdAt: cursor.createdAt, id: { [op]: cursor.id } },
    ],
  };
}

/**
 * Дописывает в where окно выборки. Курсор и before/after можно комбинировать:
 * условия складываются через AND.
 */
function applyMessageWindow(where, window, Op) {
  const conditions = [];
  if (window.cursor) conditions.push(keysetCondition(window.cursor, 'before', Op));
  if (window.before) conditions.push({ createdAt: { [Op.lt]: window.before } });
  if (window.after) conditions.push({ createdAt: { [Op.gt]: window.after } });
  if (conditions.length === 1) {
    Object.assign(where, conditions[0]);
  } else if (conditions.length > 1) {
    Object.assign(where, { [Op.and]: conditions });
  }
  return where;
}

module.exports = {
  MAX_LIMIT,
  DEFAULT_LIMIT,
  clampLimit,
  clampPage,
  encodeCursor,
  decodeCursor,
  parseMessageWindow,
  keysetCondition,
  applyMessageWindow,
};
