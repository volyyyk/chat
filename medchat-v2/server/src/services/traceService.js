'use strict';

/**
 * LOOMED Trace storage service (spec §4).
 *
 * Accepts client diagnostics events, validates every field against a strict
 * whitelist (unknown fields are rejected), stores them per account for 72
 * hours, and lets each user page through only their own events. Ingest is
 * idempotent on (userId, eventId), so a retried batch does not duplicate rows.
 */

const crypto = require('crypto');
const { Op } = require('sequelize');
const models = require('../models');
const { AppError } = require('../middleware/errorHandler');

const TRACE_TTL_MS = 72 * 60 * 60 * 1000;
const MAX_BATCH = 100;
const MAX_STRING = 120;
const MAX_ROUTE = 256;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 100;

const ALLOWED_FIELDS = [
  'eventId',
  'traceId',
  'requestId',
  'route',
  'accountRef',
  'deviceId',
  'timestamp',
  'component',
  'eventType',
  'result',
  'durationMs',
  'errorCode',
  'policyVersion',
];

const ID_RE = /^[A-Za-z0-9_.:-]+$/;
const RESULT_RE = /^[A-Za-z0-9_-]+$/;
const ERROR_CODE_RE = /^[A-Z0-9_]{1,120}$/;
const ROUTE_RE = /^\/[A-Za-z0-9_./:-]*$/;
const UUID_LIKE = /\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const LONG_ID_LIKE = /\/[0-9a-f]{16,}/gi;
const OPAQUE_SEGMENT = /\/[A-Za-z0-9_-]{40,}/g;
const NUMERIC_ID = /\/\d+/g;
const JWT_LIKE = /eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/;
const BEARER_LIKE = /bearer[\s._-]+[A-Za-z0-9._-]{8,}/i;

function invalid(message, details = null) {
  return new AppError(message, 400, 'VALIDATION_ERROR', details);
}

function assertNoSecret(value, field) {
  if (typeof value === 'string' && (JWT_LIKE.test(value) || BEARER_LIKE.test(value))) {
    throw invalid(`${field} must not contain tokens or secrets`, { field });
  }
}

function requireUser(user) {
  if (!user || !user.id) throw new AppError('Authentication required', 401, 'UNAUTHORIZED');
  return user.id;
}

function checkId(value, field, { required = false, max = MAX_STRING } = {}) {
  if (value === undefined || value === null || value === '') {
    if (required) throw invalid(`${field} is required`, { field });
    return null;
  }
  if (typeof value !== 'string' || value.length > max || !ID_RE.test(value)) {
    throw invalid(`${field} must be 1-${max} safe identifier characters`, { field });
  }
  assertNoSecret(value, field);
  return value;
}

function normalizeRoute(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') throw invalid('route must be a string', { field: 'route' });
  const clean = value.split('?')[0].split('#')[0];
  if (!clean || clean.length > MAX_ROUTE || !ROUTE_RE.test(clean)) {
    throw invalid(`route must start with / and be at most ${MAX_ROUTE} characters`, {
      field: 'route',
    });
  }
  assertNoSecret(clean, 'route');
  return clean
    .replace(UUID_LIKE, '/:id')
    .replace(LONG_ID_LIKE, '/:id')
    .replace(OPAQUE_SEGMENT, '/:id')
    .replace(NUMERIC_ID, '/:id');
}

function parseTimestamp(value) {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string' && !(value instanceof Date)) {
    throw invalid('timestamp must be an ISO date string', { field: 'timestamp' });
  }
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw invalid('timestamp must be a valid ISO date', { field: 'timestamp' });
  }
  return parsed;
}

function sanitizeEvent(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw invalid('each event must be an object');
  }
  for (const key of Object.keys(input)) {
    if (!ALLOWED_FIELDS.includes(key)) {
      throw invalid(`unknown field: ${key}`, { field: key });
    }
  }

  const traceId = checkId(input.traceId, 'traceId', { required: true });
  const eventType = checkId(input.eventType, 'eventType', { required: true });
  const component = checkId(input.component, 'component');
  const requestId = checkId(input.requestId, 'requestId');
  const accountRef = checkId(input.accountRef, 'accountRef');
  const deviceId = checkId(input.deviceId, 'deviceId');
  const policyVersion = checkId(input.policyVersion, 'policyVersion', { max: 64 });
  const eventId = checkId(input.eventId, 'eventId') || `evt_${crypto.randomUUID()}`;

  let result = null;
  if (input.result !== undefined && input.result !== null && input.result !== '') {
    if (typeof input.result !== 'string' || !RESULT_RE.test(input.result) || input.result.length > 32) {
      throw invalid('result must be a short identifier', { field: 'result' });
    }
    result = input.result;
  }

  let errorCode = null;
  if (input.errorCode !== undefined && input.errorCode !== null && input.errorCode !== '') {
    const code = typeof input.errorCode === 'number' ? String(input.errorCode) : input.errorCode;
    if (typeof code !== 'string' || !ERROR_CODE_RE.test(code)) {
      throw invalid('errorCode must match [A-Z0-9_]{1,120}', { field: 'errorCode' });
    }
    errorCode = code;
  }

  let durationMs = null;
  if (input.durationMs !== undefined && input.durationMs !== null && input.durationMs !== '') {
    if (!Number.isInteger(input.durationMs) || input.durationMs < 0 || input.durationMs > 600000) {
      throw invalid('durationMs must be an integer between 0 and 600000', {
        field: 'durationMs',
      });
    }
    durationMs = input.durationMs;
  }

  const route = normalizeRoute(input.route);
  const clientTimestamp = parseTimestamp(input.timestamp);

  return {
    eventId,
    traceId,
    requestId,
    route,
    accountRef,
    deviceId,
    component,
    eventType,
    result,
    durationMs,
    errorCode,
    policyVersion,
    clientTimestamp,
  };
}

function serializeEvent(row) {
  return {
    id: row.id,
    eventId: row.eventId,
    traceId: row.traceId,
    requestId: row.requestId,
    route: row.route,
    component: row.component,
    eventType: row.eventType,
    result: row.result,
    durationMs: row.durationMs,
    errorCode: row.errorCode,
    policyVersion: row.policyVersion,
    deviceId: row.deviceId,
    timestamp: row.clientTimestamp ? new Date(row.clientTimestamp).toISOString() : null,
    receivedAt: new Date(row.createdAt).toISOString(),
    expiresAt: new Date(row.expiresAt).toISOString(),
  };
}

async function ingestEvents({ user, events, now = new Date() }) {
  const userId = requireUser(user);
  if (!Array.isArray(events) || events.length === 0 || events.length > MAX_BATCH) {
    throw invalid(`events must be an array of 1-${MAX_BATCH} items`, { field: 'events' });
  }
  // Validate the whole batch before writing anything.
  const rows = events.map(sanitizeEvent);
  const expiresAt = new Date(now.getTime() + TRACE_TTL_MS);

  let accepted = 0;
  let duplicates = 0;
  await models.sequelize.transaction(async (transaction) => {
    for (const row of rows) {
      const [stored, created] = await models.TraceEvent.findOrCreate({
        where: { userId, eventId: row.eventId },
        defaults: { ...row, userId, expiresAt },
        transaction,
      });
      if (created) accepted += 1;
      else duplicates += 1;
      void stored;
    }
  });

  return { received: rows.length, accepted, duplicates };
}

function encodeCursor(row) {
  return Buffer.from(`${new Date(row.createdAt).toISOString()}|${row.id}`, 'utf8').toString(
    'base64url'
  );
}

function decodeCursor(cursor) {
  if (cursor === undefined || cursor === null || cursor === '') return null;
  if (typeof cursor !== 'string' || cursor.length > 512) throw invalid('cursor is invalid');
  let decoded;
  try {
    decoded = Buffer.from(cursor, 'base64url').toString('utf8');
  } catch {
    throw invalid('cursor is invalid');
  }
  const separator = decoded.indexOf('|');
  if (separator <= 0) throw invalid('cursor is invalid');
  const date = new Date(decoded.slice(0, separator));
  const id = decoded.slice(separator + 1);
  if (Number.isNaN(date.getTime()) || !/^[0-9a-f-]{36}$/i.test(id)) {
    throw invalid('cursor is invalid');
  }
  return { createdAt: date, id };
}

async function listEvents({ user, traceId, requestId, eventType, limit, cursor, now = new Date() }) {
  const userId = requireUser(user);
  const cleanTraceId = traceId ? checkId(traceId, 'traceId') : null;
  const cleanRequestId = requestId ? checkId(requestId, 'requestId') : null;
  const cleanEventType = eventType ? checkId(eventType, 'eventType') : null;

  let pageSize = DEFAULT_LIMIT;
  if (limit !== undefined && limit !== null && limit !== '') {
    pageSize = Number(limit);
    if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_LIMIT) {
      throw invalid(`limit must be an integer between 1 and ${MAX_LIMIT}`, { field: 'limit' });
    }
  }

  const where = {
    userId,
    expiresAt: { [Op.gt]: now },
  };
  if (cleanTraceId) where.traceId = cleanTraceId;
  if (cleanRequestId) where.requestId = cleanRequestId;
  if (cleanEventType) where.eventType = cleanEventType;

  const after = decodeCursor(cursor);
  if (after) {
    const cursorFilter = {
      [Op.or]: [
        { createdAt: { [Op.lt]: after.createdAt } },
        { createdAt: after.createdAt, id: { [Op.lt]: after.id } },
      ],
    };
    where[Op.and] = [cursorFilter];
  }

  const found = await models.TraceEvent.findAll({
    where,
    order: [
      ['createdAt', 'DESC'],
      ['id', 'DESC'],
    ],
    limit: pageSize + 1,
  });

  const hasMore = found.length > pageSize;
  const page = hasMore ? found.slice(0, pageSize) : found;
  return {
    events: page.map(serializeEvent),
    nextCursor: hasMore && page.length ? encodeCursor(page[page.length - 1]) : null,
  };
}

async function sweepExpired(now = new Date()) {
  const deleted = await models.TraceEvent.destroy({ where: { expiresAt: { [Op.lte]: now } } });
  return { deleted };
}

module.exports = {
  TRACE_TTL_MS,
  MAX_BATCH,
  MAX_LIMIT,
  ALLOWED_FIELDS,
  sanitizeEvent,
  ingestEvents,
  listEvents,
  sweepExpired,
};
