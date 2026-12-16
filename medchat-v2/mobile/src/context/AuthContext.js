/**
 * Auth Context
 * Manages user authentication state
 */

import React, { createContext, useContext, useState, useEffect } from 'react';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { getSecret, setSecret, removeSecret, removeSecrets } from '../services/secureStorage';
import { authService } from '../services/authService';
import { chatService } from '../services/chatService';
import { notificationService } from '../services/notificationService';
import { getPushToken } from '../services/pushToken';
import { startTraceSync } from '../services/traceSync';

export const AuthContext = createContext(null);

export const AuthProvider = ({ children }) => {
  const [user, setUser] = useState(null);
  const [token, setToken] = useState(null);
  const [isLoading, setIsLoading] = useState(true);
  const [error, setError] = useState(null);

  useEffect(() => {
    const sync = startTraceSync({ tokenProvider: async () => token || getSecret('authToken') });
    if (token) sync.flush().catch(() => {});
  }, [token]);

  // Load user data from storage on startup
  useEffect(() => {
    const loadUser = async () => {
      try {
        const storedToken = await getSecret('authToken');
        const storedUser = await AsyncStorage.getItem('userData');

        if (storedToken && storedUser) {
          const storedProfile = JSON.parse(storedUser);
          let activeToken = storedToken;

          // Access tokens are short-lived. Try the stored refresh token before
          // clearing a perfectly valid long-lived session on app restart.
          const isValid = await authService.verifyToken(activeToken);
          if (isValid === false) {
            const refreshed = await authService.refreshToken();
            if (!refreshed.success || !refreshed.accessToken) {
              throw new Error(refreshed.message || 'Сессия истекла');
            }
            activeToken = refreshed.accessToken;
            await setSecret('authToken', activeToken);
          }

          setToken(activeToken);
          setUser(storedProfile);
          await chatService.initialize(activeToken, storedProfile);
        } else if (storedToken || storedUser) {
          await removeSecrets(['authToken', 'refreshToken']);
          await AsyncStorage.multiRemove(['userData', 'chatData']);
        }
      } catch (err) {
        console.error('Error loading user:', err);
        await chatService.disconnect();
        await removeSecrets(['authToken', 'refreshToken']);
        await AsyncStorage.multiRemove(['userData', 'chatData']);
        setUser(null);
        setToken(null);
      } finally {
        setIsLoading(false);
      }
    };

    loadUser();
  }, []);

  // Login
  const login = async (emailOrUsername, password, rememberMe = true, expectedRole = null) => {
    setIsLoading(true);
    setError(null);

    try {
      const response = await authService.login(emailOrUsername, password, rememberMe);
      
      if (response.success) {
        if (expectedRole && response.user?.role !== expectedRole) {
          await authService.logout(response.token).catch(() => {});
          await removeSecrets(['authToken', 'refreshToken']);
          await AsyncStorage.multiRemove(['userData', 'chatData']);
          const actualRole = response.user?.role === 'doctor' ? 'врач' : 'пациент';
          throw new Error('Этот аккаунт зарегистрирован как ' + actualRole + '. Выберите соответствующий тип входа.');
        }
        setUser(response.user);
        setToken(response.token);
        
        if (rememberMe) {
          await setSecret('authToken', response.token);
          await AsyncStorage.setItem('userData', JSON.stringify(response.user));
        } else {
          await removeSecrets(['authToken', 'refreshToken']);
          await AsyncStorage.multiRemove(['userData', 'chatData']);
        }
        
        // Initialize chat service
        await chatService.initialize(response.token, response.user);
        
        return response;
      } else {
        setError(response.message || 'Login failed');
        return response;
      }
    } catch (err) {
      setError(err.message);
      throw err;
    } finally {
      setIsLoading(false);
    }
  };

  // Register (for patients)
  const register = async (data) => {
    setIsLoading(true);
    setError(null);

    try {
      const response = await authService.register(data);
      
      if (response.success) {
        // Auto-login after registration
        await login(data.email, data.password);
        return response;
      } else {
        setError(response.message || 'Registration failed');
        return response;
      }
    } catch (err) {
      setError(err.message);
      throw err;
    } finally {
      setIsLoading(false);
    }
  };

  // Doctor registration
  const registerDoctor = async (data) => {
    setIsLoading(true);
    setError(null);

    try {
      const response = await authService.registerDoctor(data);
      
      if (response.success) {
        // Note: Doctor needs clinic approval before they can login
        return response;
      } else {
        setError(response.message || 'Registration failed');
        return response;
      }
    } catch (err) {
      setError(err.message);
      throw err;
    } finally {
      setIsLoading(false);
    }
  };

  // Logout
  const logout = async () => {
    // Revoke this device's push token before clearing the authenticated session.
    // Failure to reach the push endpoint must never prevent local logout.
    try {
      if (token) {
        const pushToken = await getPushToken();
        if (pushToken) {
          await notificationService.unregisterDevice(token, pushToken.data);
        }
      }
    } catch (err) {
      console.warn('Device push token revocation failed during logout:', err);
    }

    try {
      await authService.logout(token);
      await chatService.disconnect();
    } catch (err) {
      // A network error must not trap the user in a local session.
      console.warn('Server logout failed; clearing local session:', err);
    } finally {
      await chatService.disconnect();
      await removeSecrets(['authToken', 'refreshToken']);
      await AsyncStorage.multiRemove(['userData', 'chatData']);
      setUser(null);
      setToken(null);
      setError(null);
    }
  };

  // Forgot password
  const forgotPassword = async (email) => {
    setIsLoading(true);
    setError(null);

    try {
      const response = await authService.forgotPassword(email);
      return response;
    } catch (err) {
      setError(err.message);
      throw err;
    } finally {
      setIsLoading(false);
    }
  };

  // Reset password
  const resetPassword = async (token, newPassword) => {
    setIsLoading(true);
    setError(null);

    try {
      const response = await authService.resetPassword(token, newPassword);
      return response;
    } catch (err) {
      setError(err.message);
      throw err;
    } finally {
      setIsLoading(false);
    }
  };

  // Update profile
  const updateProfile = async (data) => {
    setIsLoading(true);
    setError(null);

    try {
      const response = await authService.updateProfile(token, data);
      
      if (response.success) {
        setUser(response.user);
        await AsyncStorage.setItem('userData', JSON.stringify(response.user));
      }
      
      return response;
    } catch (err) {
      setError(err.message);
      throw err;
    } finally {
      setIsLoading(false);
    }
  };

  // Change password
  const changePassword = async (currentPassword, newPassword) => {
    setIsLoading(true);
    setError(null);

    try {
      const response = await authService.changePassword(token, currentPassword, newPassword);
      
      if (response.success) {
        // Force re-login
        await logout();
      }
      
      return response;
    } catch (err) {
      setError(err.message);
      throw err;
    } finally {
      setIsLoading(false);
    }
  };

  // Применить внешне полученную сессию (например, перенос данных
  // с другого устройства): сохранить токены и переключить приложение.
  const applySession = async (newToken, newUser, newRefreshToken = null) => {
    try {
      await setSecret('authToken', newToken);
      await AsyncStorage.setItem('userData', JSON.stringify(newUser));
      if (newRefreshToken) {
        await setSecret('refreshToken', newRefreshToken);
      } else {
        await removeSecret('refreshToken');
      }
      setToken(newToken);
      setUser(newUser);
      setError(null);
      try {
        await chatService.initialize(newToken, newUser);
      } catch (initErr) {
        console.error('Error initializing chat service:', initErr);
      }
    } catch (err) {
      console.error('Error applying session:', err);
      throw err;
    }
  };

  // Refresh token
  const refreshToken = async () => {
    try {
      // authService reads the rotating refresh token from secure app storage.
      const response = await authService.refreshToken();

      if (response.success && response.accessToken) {
        setToken(response.accessToken);
        await setSecret('authToken', response.accessToken);
        if (response.refreshToken) {
          await setSecret('refreshToken', response.refreshToken);
        }
        return response.accessToken;
      }
      
      return null;
    } catch (err) {
      await logout();
      return null;
    }
  };

  const value = {
    user,
    token,
    isLoading,
    error,
    isAuthenticated: !!user && !!token,
    login,
    register,
    registerDoctor,
    logout,
    forgotPassword,
    resetPassword,
    updateProfile,
    changePassword,
    refreshToken,
    applySession,
    clearError: () => setError(null),
  };

  return (
    <AuthContext.Provider value={value}>
      {children}
    </AuthContext.Provider>
  );
};

export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
};

export default AuthContext;
