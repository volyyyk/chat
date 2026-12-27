'use strict';

const crypto = require('crypto');
const rpmService = require('../src/services/rpmService');
const triageService = require('../src/services/triageService');
const fhirService = require('../src/services/fhirService');
const apiKeyService = require('../src/services/apiKeyService');
const metrics = require('../src/utils/metrics');

describe('rpmService', () => {
  test('classifies common vitals against adult reference ranges', () => {
    expect(rpmService.classifyVital('heart_rate', 72).flag).toBe('normal');
    expect(rpmService.classifyVital('heart_rate', 110).flag).toBe('high');
    expect(rpmService.classifyVital('heart_rate', 150).flag).toBe('critical');
    expect(rpmService.classifyVital('oxygen_saturation', 88).flag).toBe('critical');
    expect(rpmService.classifyVital('temperature', 38.4).flag).toBe('high');
    expect(rpmService.classifyVital('blood_pressure', 120, 80).flag).toBe('normal');
    expect(rpmService.classifyVital('blood_pressure', 150, 95).flag).toBe('high');
    expect(rpmService.classifyVital('blood_pressure', 185, 100).flag).toBe('critical');
  });

  test('validateVital normalizes and rejects invalid input', () => {
    const vital = rpmService.validateVital({ type: 'pulse', value: '78' });
    expect(vital).toMatchObject({ type: 'heart_rate', value: 78, unit: 'bpm', flag: 'normal', source: 'manual' });
    expect(() => rpmService.validateVital({ type: 'nope', value: 1 })).toThrow('Неизвестный тип');
    expect(() => rpmService.validateVital({ type: 'heart_rate', value: 999 })).toThrow('вне допустимого диапазона');
    expect(() => rpmService.validateVital({ type: 'blood_pressure', value: 120 })).toThrow('диастолическое');
    const future = new Date(Date.now() + 60 * 60 * 1000).toISOString();
    expect(() => rpmService.validateVital({ type: 'heart_rate', value: 70, recordedAt: future })).toThrow('будущем');
  });

  test('parseWearableImport converts units and skips invalid samples', () => {
    const result = rpmService.parseWearableImport({
      source: 'apple',
      samples: [
        { type: 'temp', value: 98.6, unit: 'F' },
        { type: 'weight', value: 150, unit: 'lb' },
        { type: 'glucose', value: 90, unit: 'mg/dL' },
        { type: 'sleep', value: 7.5, unit: 'h' },
        { type: 'blood_pressure', systolic: 120, diastolic: 80 },
        { type: 'heart_rate', value: 9999 },
        { type: 'unknown_type', value: 5 },
      ],
    });
    expect(result.source).toBe('apple_health');
    expect(result.samples).toHaveLength(5);
    expect(result.skipped).toBe(2);
    const byType = Object.fromEntries(result.samples.map((s) => [s.type, s]));
    expect(byType.temperature.value).toBeCloseTo(37, 1);
    expect(byType.weight.value).toBeCloseTo(68.04, 1);
    expect(byType.glucose.value).toBeCloseTo(5, 1);
    expect(byType.sleep_minutes.value).toBe(450);
    expect(byType.blood_pressure).toMatchObject({ value: 120, secondaryValue: 80 });
  });

  test('parseWearableImport enforces payload limits', () => {
    expect(() => rpmService.parseWearableImport({})).toThrow('samples');
    const many = Array.from({ length: 5001 }, () => ({ type: 'heart_rate', value: 70 }));
    expect(() => rpmService.parseWearableImport({ samples: many })).toThrow('5000');
  });

  test('summarizeVitals returns latest per type and flagged readings', () => {
    const summary = rpmService.summarizeVitals([
      { id: '1', type: 'heart_rate', value: 70, unit: 'bpm', recordedAt: '2026-01-01T10:00:00Z', flag: 'normal' },
      { id: '2', type: 'heart_rate', value: 130, unit: 'bpm', recordedAt: '2026-01-02T10:00:00Z', flag: 'critical' },
      { id: '3', type: 'temperature', value: 38.2, unit: '°C', recordedAt: '2026-01-02T10:00:00Z', flag: 'high' },
    ]);
    expect(summary.counts).toEqual({ heart_rate: 2, temperature: 1 });
    expect(summary.flaggedCount).toBe(2);
    const hr = summary.latest.find((v) => v.type === 'heart_rate');
    expect(hr.value).toBe(130);
    expect(hr.flag).toBe('critical');
  });
});

describe('triageService', () => {
  test('chest pain is an emergency with a red flag', () => {
    const result = triageService.assessTriage({ reason: 'Сильная боль в груди, отдаёт в левую руку' });
    expect(result.level).toBe('emergency');
    expect(result.requiresImmediateCare).toBe(true);
    expect(result.redFlags.length).toBeGreaterThan(0);
    expect(result.matchedRules).toContain('chest_pain');
    expect(result.recommendedAction).toContain('скорую');
  });

  test('fever around 38 is semi-urgent, planned visit is routine', () => {
    const fever = triageService.assessTriage({ reason: 'Температура 38.2 уже второй день' });
    expect(['semi_urgent', 'urgent']).toContain(fever.level);
    const routine = triageService.assessTriage({ reason: 'Плановый осмотр, хочу продлить справку' });
    expect(routine.level).toBe('routine');
    expect(routine.requiresImmediateCare).toBe(false);
  });

  test('critical vital sign escalates to emergency and young child fever to urgent', () => {
    const withVital = triageService.assessTriage({
      reason: 'Плановый осмотр',
      vitals: [{ type: 'oxygen_saturation', value: 85 }],
    });
    expect(withVital.level).toBe('emergency');
    expect(withVital.matchedRules).toContain('vital_critical_oxygen_saturation');

    const child = triageService.assessTriage({ reason: 'Температура 39 у ребёнка', ageYears: 2 });
    expect(child.level).toBe('urgent');
  });

  test('levelRank orders emergency above routine', () => {
    expect(triageService.levelRank('emergency')).toBeGreaterThan(triageService.levelRank('routine'));
    expect(triageService.levelRank('unknown')).toBe(0);
  });
});

describe('fhirService', () => {
  const patient = {
    id: 'p1',
    patientNumber: 'P-001',
    gender: 'female',
    dateOfBirth: '1990-05-01',
    allergies: ['пенициллин'],
    bloodType: 'A+',
    status: 'active',
  };
  const user = { firstName: 'Анна', lastName: 'Иванова', phone: '+79990000000', email: 'a@example.test' };

  test('maps Patient, Condition, Observation and MedicationRequest', () => {
    const fhirPatient = fhirService.patientToFhir(patient, user);
    expect(fhirPatient).toMatchObject({ resourceType: 'Patient', id: 'p1', gender: 'female', birthDate: '1990-05-01' });
    expect(fhirPatient.name[0].text).toContain('Иванова');
    expect(fhirPatient.extension.some((e) => e.valueString === 'пенициллин')).toBe(true);

    expect(fhirService.conditionFromAppointment({ id: 'a1', diagnosis: null }, 'p1')).toBeNull();
    const condition = fhirService.conditionFromAppointment({ id: 'a1', patientId: 'p1', diagnosis: 'J06.9 ОРВИ' }, 'p1');
    expect(condition).toMatchObject({ resourceType: 'Condition', id: 'appointment-a1' });
    expect(condition.code.text).toContain('ОРВИ');

    const obs = fhirService.observationFromVital(
      { id: 'v1', type: 'heart_rate', value: 72, unit: 'bpm', recordedAt: '2026-01-02T10:00:00Z' },
      'p1'
    );
    expect(obs).toMatchObject({ resourceType: 'Observation', id: 'v1' });
    expect(obs.subject.reference).toBe('Patient/p1');
    expect(obs.valueQuantity.value).toBe(72);

    const med = fhirService.medicationRequestFromPrescription(
      { id: 'rx1', status: 'active', medications: ['Парацетамол 500 мг'], dosage: '1 таб 3 раза в день', createdAt: '2026-01-01T00:00:00Z' },
      'p1'
    );
    expect(med).toMatchObject({ resourceType: 'MedicationRequest', id: 'rx1' });
    expect(med.subject.reference).toBe('Patient/p1');
  });

  test('builds a Patient/$everything Bundle', () => {
    const bundle = fhirService.buildPatientEverythingBundle({
      patient,
      user,
      appointments: [{ id: 'a1', patientId: 'p1', diagnosis: 'ОРВИ', startTime: '2026-01-01T09:00:00Z' }],
      prescriptions: [{ id: 'rx1', status: 'active', medications: ['Парацетамол'], createdAt: '2026-01-01T09:30:00Z' }],
      vitals: [{ id: 'v1', type: 'heart_rate', value: 72, unit: 'bpm', recordedAt: '2026-01-01T10:00:00Z' }],
    });
    expect(bundle.resourceType).toBe('Bundle');
    expect(bundle.type).toBe('collection');
    const types = bundle.entry.map((e) => e.resource.resourceType);
    expect(types).toEqual(expect.arrayContaining(['Patient', 'Condition', 'MedicationRequest', 'Observation']));
  });
});

describe('apiKeyService', () => {
  function makeRecord(initial = null) {
    let stored = initial;
    return {
      create: jest.fn(async (data) => {
        stored = { id: 'key-1', createdAt: new Date(), ...data };
        return { get: () => stored, ...stored, update: jest.fn() };
      }),
      findOne: jest.fn(async ({ where } = {}) => {
        if (!stored) return null;
        if (where && where.keyHash && where.keyHash !== stored.keyHash) return null;
        return stored;
      }),
      getStored: () => stored,
    };
  }

  test('creates a lmk_ key and stores only its hash', async () => {
    const record = makeRecord();
    const created = await apiKeyService.createApiKey(record, { name: 'EHR', ownerUserId: 'u1', scopes: ['read'] });
    expect(created.apiKey).toMatch(/^lmk_/);
    const stored = record.getStored();
    expect(stored.keyHash).toBe(crypto.createHash('sha256').update(created.apiKey).digest('hex'));
    expect(stored.keyHash).not.toBe(created.apiKey);
    expect(stored.keyPrefix).toBe(created.apiKey.slice(0, 12));
  });

  test('verifies valid key, rejects wrong/revoked/expired and missing scope', async () => {
    const rawKey = apiKeyService.generateRawKey();
    const base = {
      id: 'key-1',
      keyHash: apiKeyService.hashApiKey(rawKey),
      scopes: ['read'],
      revokedAt: null,
      expiresAt: null,
    };
    let record = makeRecord(base);
    const verified = await apiKeyService.verifyApiKey(record, rawKey, { requiredScope: 'read' });
    expect(verified.id).toBe('key-1');

    await expect(apiKeyService.verifyApiKey(record, 'lmk_wrong')).rejects.toMatchObject({ status: 401 });
    await expect(apiKeyService.verifyApiKey(record, rawKey, { requiredScope: 'write' })).rejects.toMatchObject({ status: 403 });

    record = makeRecord({ ...base, revokedAt: new Date() });
    await expect(apiKeyService.verifyApiKey(record, rawKey)).rejects.toMatchObject({ code: 'API_KEY_REVOKED' });

    record = makeRecord({ ...base, expiresAt: new Date(Date.now() - 1000) });
    await expect(apiKeyService.verifyApiKey(record, rawKey)).rejects.toMatchObject({ code: 'API_KEY_EXPIRED' });
  });

  test('normalizeScopes filters to allowed values and rejects empty', () => {
    expect(apiKeyService.normalizeScopes(['read', 'write', 'admin', 'read'])).toEqual(['read', 'write']);
    expect(() => apiKeyService.normalizeScopes(['admin'])).toThrow('область доступа');
  });
});

describe('metrics registry', () => {
  beforeEach(() => metrics._reset());

  test('renders counters, gauges, summaries and http metrics in Prometheus format', () => {
    metrics.incCounter('ai_runs_total', { kind: 'summary', provider: 'local', status: 'success' }, 2);
    metrics.setGauge('queue_size', {}, 5);
    metrics.observeSummary('ai_latency_seconds', {}, 0.4);
    metrics.recordHttpRequest({ method: 'get', route: '/api/ai/chat-summary', status: 200, durationMs: 120 });
    const text = metrics.renderMetrics();
    expect(text).toContain('# TYPE ai_runs_total counter');
    expect(text).toMatch(/ai_runs_total\{kind="summary",provider="local",status="success"\} 2/);
    expect(text).toContain('queue_size 5');
    expect(text).toMatch(/ai_latency_seconds_count 1/);
    expect(text).toMatch(/http_requests_total\{method="GET",route="\/api\/ai\/chat-summary",status="2xx"\} 1/);
  });
});
