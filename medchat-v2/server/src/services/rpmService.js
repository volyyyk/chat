'use strict';

/**
 * Remote patient monitoring helpers: vital validation, wearable export
 * parsing, threshold classification and summaries. Classification thresholds
 * are adult reference ranges and are advisory only (not a diagnosis).
 */

const { AppError } = require('../middleware/errorHandler');

const VITAL_DEFS = Object.freeze({
  heart_rate: { unit: 'bpm', label: 'Пульс', normal: [60, 100], critical: [40, 130], sanity: [20, 300] },
  blood_pressure: {
    unit: 'mmHg',
    label: 'Давление',
    normal: [90, 140],
    critical: [80, 180],
    secondaryNormal: [60, 90],
    secondaryCritical: [40, 120],
    sanity: [40, 300],
    secondarySanity: [20, 200],
  },
  oxygen_saturation: { unit: '%', label: 'SpO2', normal: [95, 100], critical: [90, 100], sanity: [50, 100] },
  temperature: { unit: '°C', label: 'Температура', normal: [36.0, 37.2], critical: [35.0, 40.0], sanity: [30, 45] },
  glucose: { unit: 'mmol/L', label: 'Глюкоза', normal: [3.9, 7.8], critical: [2.8, 20.0], sanity: [0.5, 50] },
  weight: { unit: 'kg', label: 'Вес', normal: [2, 400], critical: [2, 400], sanity: [1, 500] },
  steps: { unit: 'steps', label: 'Шаги', normal: [0, 100000], critical: [0, 200000], sanity: [0, 200000] },
  sleep_minutes: { unit: 'min', label: 'Сон', normal: [360, 600], critical: [0, 1440], sanity: [0, 1440] },
  respiratory_rate: { unit: '/min', label: 'ЧДД', normal: [12, 20], critical: [8, 30], sanity: [4, 80] },
});

const SOURCES = Object.freeze(['manual', 'apple_health', 'google_fit', 'health_connect', 'device']);

const TYPE_ALIASES = {
  heart_rate: 'heart_rate',
  hr: 'heart_rate',
  heartrate: 'heart_rate',
  pulse: 'heart_rate',
  blood_pressure: 'blood_pressure',
  bp: 'blood_pressure',
  systolic: 'blood_pressure',
  oxygen_saturation: 'oxygen_saturation',
  spo2: 'oxygen_saturation',
  oxygen: 'oxygen_saturation',
  temperature: 'temperature',
  temp: 'temperature',
  body_temperature: 'temperature',
  glucose: 'glucose',
  blood_glucose: 'glucose',
  weight: 'weight',
  body_mass: 'weight',
  steps: 'steps',
  step_count: 'steps',
  sleep_minutes: 'sleep_minutes',
  sleep: 'sleep_minutes',
  respiratory_rate: 'respiratory_rate',
  resp: 'respiratory_rate',
};

function normalizeType(raw) {
  const key = String(raw || '').trim().toLowerCase().replace(/[\s-]+/g, '_');
  return TYPE_ALIASES[key] || null;
}

function toNumber(value) {
  if (value === null || value === undefined || value === '') return NaN;
  const n = Number(String(value).replace(',', '.'));
  return Number.isFinite(n) ? n : NaN;
}

function round2(n) {
  return Math.round(n * 100) / 100;
}

function convertUnit(type, value, unit) {
  if (!unit) return value;
  const u = String(unit).trim().toLowerCase();
  if (type === 'temperature' && (u === 'f' || u === '°f' || u === 'fahrenheit')) {
    return round2((value - 32) * (5 / 9));
  }
  if (type === 'weight' && (u === 'lb' || u === 'lbs' || u === 'pound' || u === 'pounds')) {
    return round2(value * 0.45359237);
  }
  if (type === 'glucose' && (u === 'mg/dl' || u === 'mg_dl')) {
    return round2(value / 18.0182);
  }
  if (type === 'sleep_minutes' && (u === 'h' || u === 'hour' || u === 'hours')) {
    return Math.round(value * 60);
  }
  return value;
}

function classifyVital(type, value, secondaryValue) {
  const def = VITAL_DEFS[type];
  if (!def) return { flag: 'unknown' };
  const v = Number(value);
  if (type === 'blood_pressure') {
    const d = Number(secondaryValue);
    if (v >= def.critical[1] || (Number.isFinite(d) && (d >= def.secondaryCritical[1] || d < def.secondaryCritical[0])) || v < def.critical[0]) {
      return { flag: 'critical' };
    }
    if (v > def.normal[1] || v < def.normal[0] || (Number.isFinite(d) && (d > def.secondaryNormal[1] || d < def.secondaryNormal[0]))) {
      return { flag: 'high' };
    }
    return { flag: 'normal' };
  }
  if (type === 'steps' || type === 'sleep_minutes' || type === 'weight') {
    return { flag: 'normal' };
  }
  if (v <= def.critical[0] || v >= def.critical[1]) return { flag: 'critical' };
  if (v < def.normal[0]) return { flag: 'low' };
  if (v > def.normal[1]) return { flag: 'high' };
  return { flag: 'normal' };
}

function validateVital(input = {}, { source = 'manual' } = {}) {
  const type = normalizeType(input.type);
  if (!type) {
    throw new AppError('Неизвестный тип показателя', 400, 'VALIDATION_ERROR');
  }
  const def = VITAL_DEFS[type];
  const rawValue = toNumber(input.value);
  if (!Number.isFinite(rawValue)) {
    throw new AppError('Значение показателя должно быть числом', 400, 'VALIDATION_ERROR');
  }
  if (source !== 'manual' && input.unit) {
    // unit conversion handled in parseWearableImport; direct calls may pass raw values
  }
  const value = round2(rawValue);
  let secondaryValue = null;
  if (type === 'blood_pressure') {
    secondaryValue = toNumber(input.secondaryValue);
    if (!Number.isFinite(secondaryValue)) {
      throw new AppError('Для давления нужно указать диастолическое значение (secondaryValue)', 400, 'VALIDATION_ERROR');
    }
    secondaryValue = round2(secondaryValue);
    if (secondaryValue < def.secondarySanity[0] || secondaryValue > def.secondarySanity[1]) {
      throw new AppError('Диастолическое давление вне допустимого диапазона', 400, 'VALIDATION_ERROR');
    }
  }
  if (value < def.sanity[0] || value > def.sanity[1]) {
    throw new AppError(`Значение вне допустимого диапазона для «${def.label}»`, 400, 'VALIDATION_ERROR');
  }

  let recordedAt = input.recordedAt ? new Date(input.recordedAt) : new Date();
  if (Number.isNaN(recordedAt.getTime())) {
    throw new AppError('Некорректная дата измерения', 400, 'VALIDATION_ERROR');
  }
  const now = Date.now();
  if (recordedAt.getTime() > now + 5 * 60 * 1000) {
    throw new AppError('Дата измерения не может быть в будущем', 400, 'VALIDATION_ERROR');
  }
  if (recordedAt.getTime() < now - 5 * 365 * 24 * 60 * 60 * 1000) {
    throw new AppError('Дата измерения слишком давняя', 400, 'VALIDATION_ERROR');
  }

  const flagInfo = classifyVital(type, value, secondaryValue);
  return {
    type,
    value,
    secondaryValue,
    unit: def.unit,
    recordedAt,
    source,
    flag: flagInfo.flag,
    notes: input.notes ? String(input.notes).slice(0, 255) : null,
  };
}

function parseWearableImport(payload = {}) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new AppError('Ожидается объект экспорта носимого устройства', 400, 'VALIDATION_ERROR');
  }
  const rawSource = String(payload.source || 'device').trim().toLowerCase();
  const source = rawSource === 'apple' || rawSource === 'healthkit' ? 'apple_health'
    : rawSource === 'googlefit' || rawSource === 'google' ? 'google_fit'
      : rawSource === 'healthconnect' || rawSource === 'android' ? 'health_connect'
        : (SOURCES.includes(rawSource) ? rawSource : 'device');
  const samples = Array.isArray(payload.samples) ? payload.samples : null;
  if (!samples) {
    throw new AppError('В экспорте нет массива samples', 400, 'VALIDATION_ERROR');
  }
  if (samples.length > 5000) {
    throw new AppError('За один импорт можно загрузить не более 5000 измерений', 413, 'PAYLOAD_TOO_LARGE');
  }

  const normalized = [];
  for (const sample of samples) {
    if (!sample || typeof sample !== 'object') continue;
    let type = normalizeType(sample.type);
    if (!type && sample.systolic !== undefined && sample.diastolic !== undefined) type = 'blood_pressure';
    if (!type) continue;

    let value = sample.value;
    let secondaryValue = sample.secondaryValue ?? sample.diastolic;
    if (type === 'blood_pressure') {
      if (sample.systolic !== undefined && sample.diastolic !== undefined) {
        value = sample.systolic;
        secondaryValue = sample.diastolic;
      }
    }

    // unit conversion before validation (validated values must be in canonical units)
    const rawNum = toNumber(value);
    if (Number.isFinite(rawNum)) {
      value = convertUnit(type, rawNum, sample.unit);
    }
    if (type === 'blood_pressure' && secondaryValue !== undefined && sample.unit) {
      // mmHg is canonical; other BP units are not converted
    }

    try {
      const validated = validateVital({
        type,
        value,
        secondaryValue,
        recordedAt: sample.recordedAt || sample.date || sample.timestamp,
        notes: sample.notes,
      }, { source });
      normalized.push(validated);
    } catch (error) {
      if (error instanceof AppError && /диапазона|числом|давление/.test(error.message)) {
        continue;
      }
      throw error;
    }
  }

  if (normalized.length === 0) {
    throw new AppError('В экспорте не найдено валидных измерений', 400, 'VALIDATION_ERROR');
  }
  return { source, samples: normalized, skipped: samples.length - normalized.length };
}

function summarizeVitals(vitals = []) {
  const latestByType = {};
  const counts = {};
  const flagged = [];
  for (const v of vitals) {
    const plain = typeof v.get === 'function' ? v.get({ plain: true }) : v;
    counts[plain.type] = (counts[plain.type] || 0) + 1;
    const existing = latestByType[plain.type];
    if (!existing || new Date(plain.recordedAt) > new Date(existing.recordedAt)) {
      latestByType[plain.type] = {
        type: plain.type,
        value: Number(plain.value),
        secondaryValue: plain.secondaryValue === null || plain.secondaryValue === undefined ? null : Number(plain.secondaryValue),
        unit: plain.unit,
        recordedAt: plain.recordedAt,
        flag: plain.flag || classifyVital(plain.type, Number(plain.value), plain.secondaryValue).flag,
        source: plain.source,
      };
    }
    if (plain.flag && !['normal', 'unknown'].includes(plain.flag)) {
      flagged.push({
        id: plain.id,
        type: plain.type,
        value: Number(plain.value),
        secondaryValue: plain.secondaryValue === null || plain.secondaryValue === undefined ? null : Number(plain.secondaryValue),
        unit: plain.unit,
        recordedAt: plain.recordedAt,
        flag: plain.flag,
      });
    }
  }
  return {
    latest: Object.values(latestByType),
    counts,
    flaggedCount: flagged.length,
    flagged: flagged.slice(0, 20),
    disclaimer: 'Отклонения рассчитаны по взрослым референсным диапазонам и не являются диагнозом.',
  };
}

module.exports = {
  VITAL_DEFS,
  SOURCES,
  normalizeType,
  convertUnit,
  classifyVital,
  validateVital,
  parseWearableImport,
  summarizeVitals,
};
