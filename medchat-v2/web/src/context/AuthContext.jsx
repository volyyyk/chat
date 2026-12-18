/**
 * Auth context for the web app.
 * Session credentials are stored only in HttpOnly cookies managed by the API.
 */
import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { api, setToken, setRefreshToken } from '../services/api';
import { clearSessionHint, hasSessionHint, markSessionHint } from '../services/sessionHint';
import { traceEvent } from '../services/trace';

const AuthContext = createContext(null);

export const AuthProvider = ({ children }) => {
  const [user, setUser] = useState(null);
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    let active = true;
    const handleSessionExpired = () => {
      clearSessionHint();
      if (active) setUser(null);
    };
    window.addEventListener('medchat:session-expired', handleSessionExpired);

    // Remove credentials/profile persisted by older builds. The browser now
    // restores sessions only by presenting its HttpOnly refresh cookie.
    setToken(null);
    setRefreshToken(null);
    localStorage.removeItem('userData');

    (async () => {
      // A fresh browser has never completed a cookie login, so the refresh
      // probe would only answer 401 and log a console error. Skip it until
      // this browser has a session hint.
      if (!hasSessionHint()) {
        if (active) setIsLoading(false);
        return;
      }
      const started = Date.now();
      try {
        const data = await api.post('/api/auth/refresh', {}, { auth: false });
        if (data && data.user) markSessionHint();
        if (active && data && data.user) setUser(data.user);
        traceEvent({
          component: 'auth',
          eventType: 'auth.refresh',
          result: data && data.user ? 'ok' : 'warning',
          durationMs: Date.now() - started,
        });
      } catch (error) {
        if (error && error.status === 401) clearSessionHint();
        traceEvent({
          component: 'auth',
          eventType: 'auth.refresh',
          result: 'error',
          errorCode: 'NO_SESSION',
          durationMs: Date.now() - started,
        });
        if (active) setUser(null);
      } finally {
        if (active) setIsLoading(false);
      }
    })();

    return () => {
      active = false;
      window.removeEventListener('medchat:session-expired', handleSessionExpired);
    };
  }, []);

  const login = useCallback(async (loginData) => {
    const started = Date.now();
    try {
      const data = await api.post('/api/auth/login', loginData, { auth: false });
      const userData = data.user || (data.data && data.data.user);
      setToken(null);
      setRefreshToken(null);
      markSessionHint();
      setUser(userData);
      traceEvent({
        component: 'auth',
        eventType: 'auth.login',
        result: 'ok',
        durationMs: Date.now() - started,
        accountRef: userData && userData.id,
      });
      return userData;
    } catch (error) {
      traceEvent({
        component: 'auth',
        eventType: 'auth.login',
        result: 'error',
        errorCode: 'LOGIN_FAILED',
        durationMs: Date.now() - started,
      });
      throw error;
    }
  }, []);

  const registerDoctor = useCallback(async (registerData) => {
    // Strip UI-only confirmation before passing the body through Joi validation.
    const payload = { ...registerData };
    delete payload.confirmPassword;
    return api.post('/api/auth/register', { ...payload, role: 'doctor' }, { auth: false });
  }, []);

  const refreshSession = useCallback(async () => {
    const data = await api.post('/api/auth/refresh', {}, { auth: false });
    const userData = data && data.user;
    if (userData) {
      markSessionHint();
      setUser(userData);
    }
    traceEvent({
      component: 'auth',
      eventType: 'auth.refresh',
      result: userData ? 'ok' : 'warning',
    });
    return userData || null;
  }, []);

  const logout = useCallback(async () => {
    try {
      await api.post('/api/auth/logout', {});
    } catch (e) {
      // Clear local UI state even if the network is unavailable.
    }
    setToken(null);
    setRefreshToken(null);
    clearSessionHint();
    localStorage.removeItem('userData');
    setUser(null);
  }, []);

  const value = { user, isLoading, login, registerDoctor, refreshSession, logout, isAuthenticated: !!user };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
};

export const useAuth = () => useContext(AuthContext);
