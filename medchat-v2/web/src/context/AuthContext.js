/**
 * Auth context for the web app
 */
import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { api, setToken, setRefreshToken, getToken } from '../services/api';

const AuthContext = createContext(null);

export const AuthProvider = ({ children }) => {
  const [user, setUser] = useState(null);
  const [isLoading, setIsLoading] = useState(true);

  useEffect(() => {
    try {
      const storedUser = localStorage.getItem('userData');
      const storedToken = localStorage.getItem('authToken');
      if (storedUser && storedToken) setUser(JSON.parse(storedUser));
    } catch (error) {
      // Corrupt cached profile must not crash the login application.
      localStorage.removeItem('userData');
      localStorage.removeItem('authToken');
      localStorage.removeItem('refreshToken');
    } finally {
      setIsLoading(false);
    }
  }, []);

  const login = useCallback(async (loginData) => {
    const data = await api.post('/api/auth/login', loginData);
    const token = data.accessToken || data.token || (data.data && (data.data.accessToken || data.data.token));
    const userData = data.user || (data.data && data.data.user);
    setToken(token);
    setRefreshToken(data.refreshToken || (data.data && data.data.refreshToken));
    localStorage.setItem('userData', JSON.stringify(userData));
    setUser(userData);
    return userData;
  }, []);

  const registerDoctor = useCallback(async (registerData) => {
    // Strip UI-only confirmation before passing the body through Joi validation.
    const payload = { ...registerData };
    delete payload.confirmPassword;
    return api.post('/api/auth/register', { ...payload, role: 'doctor' });
  }, []);

  const logout = useCallback(async () => {
    try {
      if (getToken()) {
        await api.post('/api/auth/logout', {});
      }
    } catch (e) {
      // Ignore logout errors
    }
    setToken(null);
    setRefreshToken(null);
    localStorage.removeItem('userData');
    setUser(null);
  }, []);

  const value = { user, isLoading, login, registerDoctor, logout, isAuthenticated: !!user };

  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
};

export const useAuth = () => useContext(AuthContext);
