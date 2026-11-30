import AsyncStorage from '@react-native-async-storage/async-storage';
import { Platform } from 'react-native';

const STORAGE_KEY = 'medchat:diagnostics:v1';
const MAX_ENTRIES = 250;
let queue = Promise.resolve();

const redactText = (value) => String(value)
  .replace(/Bearer\\s+[^\\s,;]+/gi, 'Bearer [redacted]')
  .replace(/(access[_-]?token|refresh[_-]?token|token|password|secret|authorization)\\s*[:=]\\s*[^\\s,;]+/gi, '$1=[redacted]')
  .replace(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\\.[A-Z]{2,}/gi, '[email]')
  .replace(/\\b[0-9a-f]{32,}\\b/gi, '[id]')
  .replace(/[A-Za-z0-9+/]{48,}={0,2}/g, '[base64]')
  .slice(0, 180);

const safePath = (value) => String(value || '')
  .split('?')[0]
  .replace(/(\\/api\\/guest\\/invites\\/)[^/]+/gi, '$1:token')
  .replace(/(\\/api\\/chats\\/)[^/]+/gi, '$1:id')
  .replace(/\\/([0-9a-f]{8}-[0-9a-f-]{20,})/gi, '/:id')
  .replace(/\\/\\d+(?=\\/|$)/g, '/:id');

const safeDetails = (details = {}) => {
  const allowed = ['method', 'path', 'status', 'durationMs', 'phase', 'reason',
    'participantCount', 'keyCount', 'missingCount', 'ownKeyPresent',
    'userRole', 'platform', 'appVersion', 'chatIdSuffix', 'requestId'];
  const result = {};
  allowed.forEach((key) => {
    if (details[key] !== undefined && details[key] !== null) {
      const value = details[key];
      result[key] = key === 'path' ? safePath(value) : redactText(value);
    }
  });
  return result;
};

export const logDiagnostic = (event, details) => {
  const entry = {
    at: new Date().toISOString(),
    event: redactText(event || 'event').slice(0, 80),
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
  await queue;
  try {
    const raw = await AsyncStorage.getItem(STORAGE_KEY);
    const entries = raw ? JSON.parse(raw) : [];
    return Array.isArray(entries) ? entries : [];
  } catch (error) {
    return [];
  }
};

export const clearDiagnostics = async () => {
  queue = queue.then(() => AsyncStorage.removeItem(STORAGE_KEY)).catch(() => {});
  await queue;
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
