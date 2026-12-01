/**
 * Тема приложения: светлая, тёмная или как в системе. Выбор хранится в
 * AsyncStorage, палитра передаётся в PaperProvider.
 */
import React, { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import { useColorScheme } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { MD3DarkTheme, MD3LightTheme } from 'react-native-paper';

export const THEME_STORAGE_KEY = 'medchat.theme';
export const THEME_MODES = ['light', 'dark', 'system'];

const lightTheme = {
  ...MD3LightTheme,
  colors: {
    ...MD3LightTheme.colors,
    primary: '#2563eb',
    secondary: '#1e40af',
    tertiary: '#3b82f6',
    background: '#f8fafc',
    surface: '#ffffff',
    error: '#ef4444',
  },
};

const darkTheme = {
  ...MD3DarkTheme,
  colors: {
    ...MD3DarkTheme.colors,
    primary: '#3b82f6',
    secondary: '#93c5fd',
    tertiary: '#60a5fa',
    background: '#0f1115',
    surface: '#171a21',
    error: '#ff7666',
  },
};

const ThemeContext = createContext(null);

export function ThemeProvider({ children }) {
  const systemScheme = useColorScheme();
  const [mode, setModeState] = useState('system');

  useEffect(() => {
    AsyncStorage.getItem(THEME_STORAGE_KEY)
      .then((saved) => {
        if (THEME_MODES.includes(saved)) setModeState(saved);
      })
      .catch(() => {});
  }, []);

  const setMode = useCallback((next) => {
    const value = THEME_MODES.includes(next) ? next : 'system';
    setModeState(value);
    AsyncStorage.setItem(THEME_STORAGE_KEY, value).catch(() => {});
  }, []);

  const resolved = mode === 'system' ? (systemScheme === 'dark' ? 'dark' : 'light') : mode;
  const paperTheme = resolved === 'dark' ? darkTheme : lightTheme;

  const value = useMemo(
    () => ({ mode, resolved, setMode, paperTheme }),
    [mode, resolved, setMode, paperTheme]
  );

  return React.createElement(ThemeContext.Provider, { value }, children);
}

export function useTheme() {
  const ctx = useContext(ThemeContext);
  if (!ctx) throw new Error('useTheme должен вызываться внутри ThemeProvider');
  return ctx;
}
