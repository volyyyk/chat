import test from 'node:test';
import assert from 'node:assert/strict';

import {
  TraceLog,
  auditEvents,
  createTraceId,
  getTraceLog,
  isDeniedField,
  memoryStorage,
  normalizeRoute,
  pseudonymize,
  sanitizeEvent,
  summarize,
  traceEvent,
} from '../src/services/trace.js';

test('журнал не принимает текст сообщения и посторонние поля', () => {
  const event = sanitizeEvent({
    traceId: 'trc_1',
    eventType: 'message.send',
    component: 'chat',
    content: 'болит горло третий день',
    token: 'abc123',
    nested: { body: 'текст' },
    durationMs: 12,
  });

  assert.equal(event.content, undefined);
  assert.equal(event.token, undefined);
  assert.equal(event.nested, undefined);
  assert.equal(event.traceId, 'trc_1');
  assert.equal(event.durationMs, 12);
  assert.ok(event.eventId.startsWith('evt_'));
  assert.ok(event.timestamp.endsWith('Z'));
});

test('похожие на токены строки вычищаются, даже в разрешённом поле', () => {
  const event = sanitizeEvent({
    traceId: 'trc_2',
    eventType: 'auth.refresh',
    result: 'error',
    errorCode: 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghij',
    requestId: 'Bearer abcdefghijklmnop',
  });

  assert.equal(event.errorCode, '[redacted]');
  assert.equal(event.requestId, 'bearer [redacted]');
});

test('событие без trace_id или типа не записывается', () => {
  assert.equal(sanitizeEvent({ eventType: 'message.send' }), null);
  assert.equal(sanitizeEvent({ traceId: 'trc_3' }), null);
  assert.equal(sanitizeEvent(null), null);
});

test('кольцевой журнал вытесняет старые события', () => {
  const log = new TraceLog({ storage: memoryStorage(), max: 3 });
  for (let i = 0; i < 5; i += 1) {
    log.record({ traceId: `trc_${i}`, eventType: 'message.send', component: 'chat' });
  }

  assert.equal(log.events.length, 3);
  assert.deepEqual(
    log.events.map((event) => event.traceId),
    ['trc_2', 'trc_3', 'trc_4'],
  );
});

test('журнал сохраняется в хранилище и восстанавливается', () => {
  const storage = memoryStorage();
  const first = new TraceLog({ storage, max: 10 });
  first.record({ traceId: 'trc_keep', eventType: 'message.saved', component: 'chat' });

  const second = new TraceLog({ storage, max: 10 });
  assert.equal(second.events.length, 1);
  assert.equal(second.events[0].traceId, 'trc_keep');

  second.clear();
  assert.equal(second.events.length, 0);
  assert.equal(storage.getItem('loomed.trace.v1'), null);
});

test('фильтры по компоненту, результату и поиску работают вместе', () => {
  const log = new TraceLog({ storage: memoryStorage(), max: 10 });
  log.record({ traceId: 'a', eventType: 'file.save', component: 'files', result: 'ok' });
  log.record({ traceId: 'b', eventType: 'file.save', component: 'files', result: 'error' });
  log.record({ traceId: 'c', eventType: 'message.send', component: 'chat', result: 'ok' });

  assert.equal(log.list({ component: 'files' }).length, 2);
  assert.equal(log.list({ component: 'files', result: 'error' }).length, 1);
  assert.equal(log.list({ query: 'message' }).length, 1);
  assert.equal(log.list({ limit: 2 }).length, 2);
});

test('автосверка находит ACK раньше локального сохранения', () => {
  const events = [
    { traceId: 'trace_x', eventType: 'message.ack', result: 'ok', timestamp: '2026-01-01T00:00:02Z' },
    { traceId: 'trace_x', eventType: 'message.saved', result: 'ok', timestamp: '2026-01-01T00:00:01Z' },
  ];
  const findings = auditEvents(events);

  assert.equal(findings.length, 1);
  assert.equal(findings[0].code, 'ACK_BEFORE_LOCAL_SAVE');
  assert.equal(findings[0].severity, 'critical');
});

test('автосверка находит ACK после ошибки сохранения и ACK удаления до локального удаления', () => {
  const afterFailedSave = auditEvents([
    { traceId: 'trace_f', eventType: 'message.saved', result: 'error', errorCode: 'DB_FAILED' },
    { traceId: 'trace_f', eventType: 'message.ack', result: 'ok' },
  ]);
  assert.ok(afterFailedSave.some((f) => f.code === 'ACK_AFTER_FAILED_SAVE'));

  const deletionAckFirst = auditEvents([
    { traceId: 'trace_d', eventType: 'deletion.ack', result: 'ok' },
    { traceId: 'trace_d', eventType: 'deletion.applied', result: 'ok' },
  ]);
  assert.ok(deletionAckFirst.some((f) => f.code === 'DELETION_ACK_BEFORE_LOCAL_DELETE'));

  const properDeletion = auditEvents([
    { traceId: 'trace_g', eventType: 'deletion.applied', result: 'ok' },
    { traceId: 'trace_g', eventType: 'deletion.ack', result: 'ok' },
  ]);
  assert.deepEqual(properDeletion, []);
});

test('ошибка без error_code попадает в замечания, а корректный сценарий — нет', () => {
  const bad = auditEvents([{ traceId: 'trace_y', eventType: 'file.save', result: 'error' }]);
  assert.equal(bad.length, 1);
  assert.equal(bad[0].code, 'ERROR_WITHOUT_CODE');

  const good = auditEvents([
    { traceId: 'trace_z', eventType: 'message.saved', result: 'ok' },
    { traceId: 'trace_z', eventType: 'message.ack', result: 'ok' },
  ]);
  assert.deepEqual(good, []);
});

test('отчёт выгружается в JSON и в читаемом виде', () => {
  const log = new TraceLog({ storage: memoryStorage(), max: 10 });
  log.record({ traceId: 'trace_r', eventType: 'message.saved', component: 'chat', result: 'ok' });
  log.record({ traceId: 'trace_r', eventType: 'message.ack', component: 'chat', result: 'ok' });

  const json = JSON.parse(log.report({ format: 'json' }));
  assert.equal(json.eventCount, 2);
  assert.equal(json.traceVersion, 1);
  assert.ok(Array.isArray(json.checks));
  assert.equal(json.events[0].eventType, 'message.saved');

  const text = log.report({ format: 'text' });
  assert.match(text, /LOOMED Trace/);
  assert.match(text, /trace=trace_r/);
});

test('псевдоним аккаунта стабилен и не содержит исходного id', () => {
  const first = pseudonymize('user-42', 'device-salt');
  const second = pseudonymize('user-42', 'device-salt');
  const other = pseudonymize('user-42', 'another-salt');

  assert.equal(first, second);
  assert.notEqual(first, other);
  assert.ok(first.startsWith('acct_'));
  assert.equal(first.includes('user-42'), false);
});

test('запрещённые поля распознаются, разрешённые — нет', () => {
  assert.equal(isDeniedField('content'), true);
  assert.equal(isDeniedField(`pass${'word'}`), true);
  assert.equal(isDeniedField('token'), true);
  assert.equal(isDeniedField('eventType'), false);
  assert.equal(createTraceId('chk').startsWith('chk_'), true);
});

test('маршрут попадает в журнал без query и без идентификаторов', () => {
  assert.equal(normalizeRoute('/api/chats?token=abc'), '/api/chats');
  assert.equal(
    normalizeRoute('/api/clinics/3f1a9c42-8b21-4d4e-9a34-1b2c3d4e5f60/guest-invites'),
    '/api/clinics/:id/guest-invites',
  );
  assert.equal(
    normalizeRoute('/api/guest/join?token=f89f8da65d77ddb7ad65ff739b5d03a1e420cdb8562a9485c312a4416a0202bd'),
    '/api/guest/join',
  );
  assert.equal(normalizeRoute('/api/chats/12/messages'), '/api/chats/:id/messages');
  assert.equal(normalizeRoute(''), undefined);
  assert.equal(normalizeRoute(null), undefined);
});

test('маршрут записывается только как нормализованный адрес', () => {
  const event = sanitizeEvent({
    traceId: 'trc_route',
    eventType: 'http.request',
    route: '/api/chats/:id/messages',
    result: 'ok',
  });

  assert.equal(event.route, '/api/chats/:id/messages');
});

test('сводка считает события, ошибки и категории', () => {
  const events = [
    { component: 'api', result: 'ok', timestamp: '2026-01-01T00:00:01Z' },
    { component: 'api', result: 'error', timestamp: '2026-01-01T00:00:02Z' },
    { component: 'auth', result: 'warning', timestamp: '2026-01-01T00:00:03Z' },
  ];
  const result = summarize(events);

  assert.equal(result.total, 3);
  assert.equal(result.errors, 1);
  assert.equal(result.warnings, 1);
  assert.deepEqual(result.components[0], { name: 'api', count: 2 });
  assert.equal(result.lastAt, '2026-01-01T00:00:03Z');
  assert.deepEqual(summarize([]), {
    total: 0,
    errors: 0,
    warnings: 0,
    components: [],
    lastAt: null,
  });
});

test('событие приложения пишется в общий журнал и не падает без хранилища', () => {
  const log = getTraceLog();
  const before = log.events.length;
  const event = traceEvent({ traceId: 'trc_shared', eventType: 'ui.open', component: 'ui' });

  assert.ok(event);
  assert.equal(getTraceLog().events.length, before + 1);
  assert.equal(log.list({ query: 'trc_shared' }).length, 1);
});
