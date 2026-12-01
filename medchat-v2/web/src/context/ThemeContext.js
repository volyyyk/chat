/**
 * Тема оформления: светлая, тёмная или как в системе. Выбор хранится в
 * localStorage и применяется атрибутом data-theme на <html>, поэтому
 * CSS-переменные переключаются без перезагрузки.
 */
import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';

export const THEME_STORAGE_KEY = 'medchat.theme';
export const THEME_MODES = ['light', 'dark', 'system'];

const query =
  typeof window !== 'undefined' && window.matchMedia
    ? window.matchMedia('(prefers-color-scheme: dark)')
    : null;

export function readStoredMode() {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    return THEME_MODES.includes(saved) ? saved : 'system';
  } catch (err) {
    return 'system';
  }
}

export function resolveMode(mode) {
  if (mode === 'light' || mode === 'dark') return mode;
  return query && query.matches ? 'dark' : 'light';
}

export function applyTheme(mode) {
  const resolved = resolveMode(mode);
  const root = document.documentElement;
  root.setAttribute('data-theme', resolved);
  root.style.colorScheme = resolved;
  return resolved;
}

const ThemeContext = createContext(null);

export function ThemeProvider({ children }) {
  const [mode, setModeState] = useState(readStoredMode);
  const [resolved, setResolved] = useState(() => resolveMode(readStoredMode()));

  useEffect(() => {
    setResolved(applyTheme(mode));
  }, [mode]);

  useEffect(() => {
    if (!query) return undefined;
    const onChange = () => setResolved(applyTheme(mode));
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, [mode]);

  const setMode = useCallback((next) => {
    const value = THEME_MODES.includes(next) ? next : 'system';
    try {
      localStorage.setItem(THEME_STORAGE_KEY, value);
    } catch (err) {
      // приватный режим браузера: выбор живёт до перезагрузки
    }
    setModeState(value);
  }, []);

  const value = useMemo(() => ({ mode, resolved, setMode }), [mode, resolved, setMode]);
  return React.createElement(ThemeContext.Provider, { value }, children);
}

export function useTheme() {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error('useTheme должен вызываться внутри ThemeProvider');
  return ctx;
}
