/**
 * Локальный журнал диагностики (LOOMED Trace, спецификация §4).
 *
 * Событие живёт только в памяти устройства: у него есть trace_id, чтобы одна
 * операция прослеживалась от клиента до получателя, и нет ни текста сообщений,
 * ни содержимого файлов, ни токенов. Поля берутся по белому списку, поэтому
 * постороннее поле не попадёт в журнал даже при ошибке вызывающего кода.
 *
 * Журнал кольцевой: старые события вытесняются, размер ограничен, поэтому
 * хранилище не растёт бесконтрольно.
 */

export const TRACE_STORAGE_KEY = 'loomed.trace.v1';
export const TRACE_MAX_EVENTS = 500;
export const TRACE_MAX_STRING = 120;

export const ALLOWED_TRACE_KEYS = [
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

const DENIED_KEY = /content|text|message|body|cipher|payload|token|secret|password|cookie|auth|otk|private|key|code/i;
const JWT_LIKE = /eyJ[A-Za-z0-9._-]{10,}/g;
const BEARER_LIKE = /bearer\s+[A-Za-z0-9._-]{8,}/gi;

function hash32(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

/** Псевдоним аккаунта: стабилен на устройстве и не содержит исходного id. */
export function pseudonymize(accountId, salt = '') {
  if (!accountId) return undefined;
  return `acct_${hash32(`${salt}:${accountId}`)}${hash32(`${accountId}:${salt}`)}`;
}

export function createTraceId(prefix = 'trc') {
  const random = Math.random().toString(36).slice(2, 10);
  return `${prefix}_${Date.now().toString(36)}_${random}`;
}

const UUID_LIKE = /\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const LONG_ID_LIKE = /\/[0-9a-f]{16,}/gi;
const OPAQUE_SEGMENT = /\/[A-Za-z0-9_-]{40,}/g;
const NUMERIC_ID = /\/\d+/g;

/**
 * Маршрут без query и без конкретных идентификаторов: в журнал попадает
 * `/api/chats/:id/messages`, а не ссылка с токеном приглашения внутри.
 */
export function normalizeRoute(path) {
  if (typeof path !== 'string' || !path) return undefined;
  const clean = path.split('?')[0].split('#')[0];
  const normalized = clean
    .replace(UUID_LIKE, '/:id')
    .replace(LONG_ID_LIKE, '/:id')
    .replace(OPAQUE_SEGMENT, '/:id')
    .replace(NUMERIC_ID, '/:id');
  return normalized.length > TRACE_MAX_STRING
    ? `${normalized.slice(0, TRACE_MAX_STRING)}…`
    : normalized;
}

let recordListener = null;

/** Подписка синхронизации на новые события; не более одного слушателя. */
export function setTraceListener(listener) {
  recordListener = typeof listener === 'function' ? listener : null;
}

let sharedLog = null;

/** Журнал приложения: один на вкладку, чтобы экран видел те же события. */
export function getTraceLog() {
  if (!sharedLog) sharedLog = new TraceLog();
  return sharedLog;
}

/** Короткая запись события; не падает, если хранилище недоступно. */
export function traceEvent(fields) {
  try {
    return getTraceLog().record(fields);
  } catch {
    return null;
  }
}

/** Сводка для шапки экрана диагностики: считается по тем же событиям. */
export function summarize(events = []) {
  const components = new Map();
  let errors = 0;
  let warnings = 0;
  for (const event of events) {
    const name = event.component || 'app';
    components.set(name, (components.get(name) || 0) + 1);
    if (event.result === 'error') errors += 1;
    if (event.result === 'warning') warnings += 1;
  }
  return {
    total: events.length,
    errors,
    warnings,
    components: [...components.entries()]
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count),
    lastAt: events.length ? events[events.length - 1].timestamp : null,
  };
}

function cleanString(value) {
  if (typeof value !== 'string') return undefined;
  const scrubbed = value.replace(BEARER_LIKE, 'bearer [redacted]').replace(JWT_LIKE, '[redacted]');
  return scrubbed.length > TRACE_MAX_STRING ? `${scrubbed.slice(0, TRACE_MAX_STRING)}…` : scrubbed;
}

/**
 * Оставляет только разрешённые поля и вычищает похожее на секреты.
 * Возвращает null, если событие бессмысленно (нет trace_id или типа).
 */
export function sanitizeEvent(input = {}) {
  if (!input || typeof input !== 'object') return null;
  const event = {};
  for (const key of ALLOWED_TRACE_KEYS) {
    if (!(key in input)) continue;
    const value = input[key];
    if (value === undefined || value === null || value === '') continue;
    if (typeof value === 'number') {
      event[key] = Number.isFinite(value) ? value : undefined;
      continue;
    }
    const cleaned = cleanString(String(value));
    if (cleaned) event[key] = cleaned;
  }
  for (const key of Object.keys(event)) {
    if (event[key] === undefined) delete event[key];
  }
  if (!event.traceId || !event.eventType) return null;
  event.eventId = event.eventId || createTraceId('evt');
  event.timestamp = event.timestamp || new Date().toISOString();
  return event;
}

export function memoryStorage() {
  const map = new Map();
  return {
    getItem: (key) => (map.has(key) ? map.get(key) : null),
    setItem: (key, value) => map.set(key, String(value)),
    removeItem: (key) => map.delete(key),
  };
}

function defaultStorage() {
  try {
    if (typeof localStorage !== 'undefined') return localStorage;
  } catch {
    /* приватный режим браузера запрещает доступ */
  }
  return memoryStorage();
}

export function auditEvents(events = []) {
  const findings = [];
  const byTrace = new Map();
  for (const event of events) {
    if (!byTrace.has(event.traceId)) byTrace.set(event.traceId, []);
    byTrace.get(event.traceId).push(event);
  }
  for (const [traceId, list] of byTrace) {
    const ackIndex = list.findIndex((event) => event.eventType === 'message.ack');
    const savedIndex = list.findIndex((event) => event.eventType === 'message.saved');
    if (ackIndex !== -1 && (savedIndex === -1 || ackIndex < savedIndex)) {
      findings.push({
        code: 'ACK_BEFORE_LOCAL_SAVE',
        severity: 'critical',
        traceId,
        detail: 'Подтверждение доставки записано раньше локального сохранения',
      });
    } else if (
      ackIndex !== -1 &&
      list[ackIndex].result === 'ok' &&
      list[savedIndex].result === 'error'
    ) {
      findings.push({
        code: 'ACK_AFTER_FAILED_SAVE',
        severity: 'critical',
        traceId,
        detail: 'Подтверждение доставки записано после ошибки локального сохранения',
      });
    }
    const deletionAckIndex = list.findIndex(
      (event) => event.eventType === 'deletion.ack' && event.result === 'ok'
    );
    if (deletionAckIndex !== -1) {
      const appliedIndex = list.findIndex(
        (event) => event.eventType === 'deletion.applied' && event.result === 'ok'
      );
      if (appliedIndex === -1 || deletionAckIndex < appliedIndex) {
        findings.push({
          code: 'DELETION_ACK_BEFORE_LOCAL_DELETE',
          severity: 'critical',
          traceId,
          detail: 'Подтверждение удаления записано раньше локального удаления',
        });
      }
    }
    for (const event of list) {
      if (event.result === 'error' && !event.errorCode) {
        findings.push({
          code: 'ERROR_WITHOUT_CODE',
          severity: 'warning',
          traceId,
          detail: `Событие ${event.eventType} завершилось ошибкой без error_code`,
        });
      }
    }
  }
  return findings;
}

export class TraceLog {
  constructor({ storage, key = TRACE_STORAGE_KEY, max = TRACE_MAX_EVENTS } = {}) {
    this.storage = storage || defaultStorage();
    this.key = key;
    this.max = Math.max(1, max);
    this.events = this.load();
  }

  load() {
    try {
      const raw = this.storage.getItem(this.key);
      if (!raw) return [];
      const parsed = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed.filter((event) => event && event.traceId) : [];
    } catch {
      return [];
    }
  }

  persist() {
    try {
      this.storage.setItem(this.key, JSON.stringify(this.events));
    } catch {
      /* переполнение хранилища не должно ломать чат */
    }
  }

  record(input) {
    const event = sanitizeEvent(input);
    if (!event) return null;
    this.events.push(event);
    if (this.events.length > this.max) {
      this.events = this.events.slice(this.events.length - this.max);
    }
    this.persist();
    if (recordListener) {
      try {
        recordListener(event);
      } catch {
        /* сбой синхронизации не должен ломать запись события */
      }
    }
    return event;
  }

  list({ limit = 100, component, result, query } = {}) {
    const needle = query ? String(query).toLowerCase() : '';
    return this.events
      .filter((event) => (component ? event.component === component : true))
      .filter((event) => (result ? event.result === result : true))
      .filter((event) => (needle ? JSON.stringify(event).toLowerCase().includes(needle) : true))
      .slice(-Math.max(1, limit));
  }

  clear() {
    this.events = [];
    try {
      this.storage.removeItem(this.key);
    } catch {
      /* ничего не остаётся сделать, журнал всё равно очищен в памяти */
    }
  }

  report({ format = 'json', now = new Date() } = {}) {
    const events = this.events.slice();
    const payload = {
      generatedAt: now.toISOString(),
      traceVersion: 1,
      eventCount: events.length,
      range: events.length
        ? { from: events[0].timestamp, to: events[events.length - 1].timestamp }
        : null,
      checks: auditEvents(events),
      events,
    };
    if (format === 'json') return JSON.stringify(payload, null, 2);
    const lines = [
      `LOOMED Trace, отчёт от ${payload.generatedAt}`,
      `Событий: ${payload.eventCount}`,
      payload.range ? `Период: ${payload.range.from} — ${payload.range.to}` : 'Период: пусто',
      `Проверок с замечаниями: ${payload.checks.length}`,
      '',
    ];
    for (const check of payload.checks) {
      lines.push(`[${check.severity}] ${check.code} (${check.traceId}): ${check.detail}`);
    }
    if (payload.checks.length) lines.push('');
    for (const event of events) {
      lines.push(
        `${event.timestamp} ${event.component || '-'} ${event.eventType} ${event.result || '-'}` +
          `${event.durationMs !== undefined ? ` ${event.durationMs}ms` : ''}` +
          ` trace=${event.traceId}`,
      );
    }
    return lines.join('\n');
  }
}

/** Имя поля, которое нельзя писать в журнал: используется вызывающим кодом. */
export function isDeniedField(name) {
  return DENIED_KEY.test(String(name));
}
