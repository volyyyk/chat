import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';

const STORAGE_KEY = 'medchat:diagnostics:v1';
const MAX_ENTRIES = 250;
let queue = Promise.resolve();

const safePath = (value) => String(value || '')
  .split('?')[0]
  .replace(/\/([0-9a-f]{8}-[0-9a-f-]{20,})/gi, '/:id')
  .replace(/\/\d+(?=\/|$)/g, '/:id');

const safeDetails = (details = {}) => {
  const allowed = ['method', 'path', 'status', 'durationMs', 'phase', 'reason',
    'participantCount', 'keyCount', 'missingCount', 'ownKeyPresent',
    'userRole', 'platform', 'appVersion', 'chatIdSuffix', 'requestId'];
  const result = {};
  allowed.forEach((key) => {
    if (details[key] !== undefined && details[key] !== null) {
      const value = details[key];
      result[key] = key === 'path' ? safePath(value) : String(value).slice(0, 180);
    }
  });
  return result;
};

export const logDiagnostic = (event, details) => {
  const entry = {
    at: new Date().toISOString(),
    event: String(event || 'event').slice(0, 80),
    ...safeDetails(details),
  };
  queue = queue.then(async () => {
    try {
      const raw = await AsyncStorage.getItem(STORAGE_KEY);
      const entries = raw ? JSON.parse(raw) : [];
      const next = [...(Array.isArray(entries) ? entries : []), entry].slice(-MAX_ENTRIES);
      await AsyncStorage.setItem(STORAGE_KEY, JSON.stringify(next));
    } catch (error) {
      // Diagnostics must never interrupt normal app behavior.
    }
  });
  return entry;
};

export const readDiagnostics = async () => {
  try {
    const raw = await AsyncStorage.getItem(STORAGE_KEY);
    const entries = raw ? JSON.parse(raw) : [];
    return Array.isArray(entries) ? entries : [];
  } catch (error) {
    return [];
  }
};

export const clearDiagnostics = async () => {
  await AsyncStorage.removeItem(STORAGE_KEY);
};

export const formatDiagnostics = async () => {
  const entries = await readDiagnostics();
  return [
    'MedChat diagnostic report',
    'Platform: ' + Platform.OS,
    'Generated: ' + new Date().toISOString(),
    'Entries: ' + entries.length,
    '---',
    ...entries.map((entry) => JSON.stringify(entry)),
  ].join('\n');
};
