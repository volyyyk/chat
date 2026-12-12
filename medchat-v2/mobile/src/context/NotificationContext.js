/**
 * Notification Context
 * Manages push notifications and in-app notifications
 */

import React, { createContext, useContext, useState, useEffect, useCallback } from 'react';
import { Platform } from 'react-native';
import * as Notifications from 'expo-notifications';
import { useAuth } from './AuthContext';
import { notificationService } from '../services/notificationService';
import { primary } from '../styles/colors';
import { getPushToken } from '../services/pushToken';
import { navigateFromNotification } from '../navigation/navigationRef';

// Display foreground notifications consistently on Android and iOS.
Notifications.setNotificationHandler({
  handleNotification: async () => ({
    shouldShowBanner: true,
    shouldShowList: true,
    shouldPlaySound: true,
    shouldSetBadge: true,
  }),
});

export const NotificationContext = createContext(null);

export const NotificationProvider = ({ children }) => {
  const { user, token } = useAuth();
  const [notifications, setNotifications] = useState([]);
  const [unreadCount, setUnreadCount] = useState(0);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState(null);
  const [settings, setSettings] = useState({});
  const [hasPermission, setHasPermission] = useState(false);

  // Request notification permissions
  useEffect(() => {
    const requestPermissions = async () => {
      try {
        if (Platform.OS === 'android') {
          await Notifications.setNotificationChannelAsync('default', {
            name: 'Основные уведомления',
            importance: Notifications.AndroidImportance.MAX,
            vibrationPattern: [0, 250, 250, 250],
            lightColor: primary[600],
            sound: 'default',
          });
        }
        const { status } = await Notifications.requestPermissionsAsync();
        setHasPermission(status === 'granted');
        if (status !== 'granted') {
          console.warn('Notification permissions not granted');
        }
      } catch (err) {
        console.error('Error requesting notification permissions:', err);
      }
    };

    requestPermissions();
  }, []);

  // Configure push notifications. The effect owns and cleans up both listeners.
  useEffect(() => {
    if (!user || !token || !hasPermission) return undefined;

    let active = true;
    let receivedSubscription = null;
    let responseSubscription = null;

    const configurePushNotifications = async () => {
      try {
        const pushToken = await getPushToken();
        if (!active) return;

        if (pushToken) {
          await notificationService.registerDevice(token, {
            deviceId: pushToken.data,
            deviceType: Platform.OS,
            pushToken: pushToken.data,
          });
        }

        if (!active) return;
        receivedSubscription = Notifications.addNotificationReceivedListener((notification) => {
          handleNotification(notification);
        });
        responseSubscription = Notifications.addNotificationResponseReceivedListener((response) => {
          handleNotificationResponse(response);
        });
        const lastResponse = await Notifications.getLastNotificationResponseAsync();
        if (lastResponse) handleNotificationResponse(lastResponse);
      } catch (err) {
        if (active) console.error('Error configuring push notifications:', err);
      }
    };

    configurePushNotifications();

    return () => {
      active = false;
      receivedSubscription?.remove();
      responseSubscription?.remove();
    };
  }, [user, token, hasPermission]);

  // Load notifications
  useEffect(() => {
    if (!user || !token) return;

    const loadNotifications = async () => {
      try {
        setIsLoading(true);
        const response = await notificationService.getNotifications(token);
        
        if (response.success) {
          setNotifications(response.data);
          setUnreadCount(response.data.filter(n => !n.read).length);
        }
      } catch (err) {
        console.error('Error loading notifications:', err);
        setError(err.message);
      } finally {
        setIsLoading(false);
      }
    };

    loadNotifications();
  }, [user, token]);

  // Handle incoming notification
  const handleNotification = (notification) => {
    const newNotification = {
      id: notification.request.identifier,
      title: notification.request.content.title,
      body: notification.request.content.body,
      data: notification.request.content.data,
      type: notification.request.content.data?.type || 'system',
      read: false,
      createdAt: new Date().toISOString(),
    };

    setNotifications(prev => [newNotification, ...prev]);
    setUnreadCount(prev => prev + 1);
  };

  // Handle notification response (user tapped notification)
  const handleNotificationResponse = (response) => {
    const { notification } = response;
    const notificationData = notification.request.content.data;

    // The Expo request identifier is not our database notification ID.
    // Only mark read when the backend explicitly supplied its own ID.
    if (notificationData?.notificationId) {
      markAsRead(notificationData.notificationId);
    }
    navigateFromNotification(notificationData || {});
  };

  // Mark notification as read
  const markAsRead = async (notificationId) => {
    try {
      await notificationService.markAsRead(token, notificationId);
      
      setNotifications(prev =>
        prev.map(n =>
          n.id === notificationId ? { ...n, read: true } : n
        )
      );
      setUnreadCount(prev => Math.max(0, prev - 1));
    } catch (err) {
      console.error('Error marking notification as read:', err);
    }
  };

  // Mark all notifications as read
  const markAllAsRead = async () => {
    try {
      await notificationService.markAllAsRead(token);
      
      setNotifications(prev =>
        prev.map(n => ({ ...n, read: true }))
      );
      setUnreadCount(0);
    } catch (err) {
      console.error('Error marking all notifications as read:', err);
    }
  };

  // Delete notification
  const deleteNotification = async (notificationId) => {
    try {
      await notificationService.deleteNotification(token, notificationId);
      
      setNotifications(prev =>
        prev.filter(n => n.id !== notificationId)
      );
      setUnreadCount(prev => Math.max(0, prev - 1));
    } catch (err) {
      console.error('Error deleting notification:', err);
      setError(err.message);
    }
  };

  // Send test notification
  const sendTestNotification = async () => {
    try {
      const result = await notificationService.sendTestNotification(token);
      if (!result?.success) throw new Error(result?.message || 'Не удалось отправить тестовое уведомление');
      return result;
    } catch (err) {
      console.error('Error sending test notification:', err);
      setError(err.message);
    }
  };

  // Schedule local notification
  const scheduleLocalNotification = async (title, body, data = {}, seconds = 10) => {
    try {
      await Notifications.scheduleNotificationAsync({
        content: {
          title,
          body,
          data,
          sound: 'default',
          priority: 'high',
        },
        trigger: {
          seconds,
        },
      });
    } catch (err) {
      console.error('Error scheduling local notification:', err);
    }
  };

  // Clear error
  const clearError = () => {
    setError(null);
  };

  // hooks/useNotifications.js is written reducer-style ({ state, dispatch }); adapt
  // those actions onto this provider's own setters so both APIs stay in sync.
  const dispatch = useCallback((action) => {
    const { type, payload } = action || {};
    switch (type) {
      case 'SET_NOTIFICATIONS': {
        const list = Array.isArray(payload) ? payload : [];
        setNotifications(list);
        setUnreadCount(list.filter((n) => !n.read).length);
        break;
      }
      case 'ADD_NOTIFICATION':
        setNotifications((prev) => [payload, ...prev]);
        setUnreadCount((c) => c + 1);
        break;
      case 'MARK_READ':
        setNotifications((prev) => prev.map((n) => (
          n.id === payload.notificationId ? { ...n, read: true } : n)));
        setUnreadCount((c) => Math.max(0, c - 1));
        break;
      case 'MARK_ALL_READ':
        setNotifications((prev) => prev.map((n) => ({ ...n, read: true })));
        setUnreadCount(0);
        break;
      case 'DELETE_NOTIFICATION':
        setNotifications((prev) => prev.filter((n) => n.id !== payload.notificationId));
        break;
      case 'SET_SETTINGS':
        setSettings(payload || {});
        break;
      default:
        break;
    }
  }, []);

  const value = {
    state: { notifications, unreadCount, settings },
    dispatch,
    notifications,
    unreadCount,
    isLoading,
    error,
    markAsRead,
    markAllAsRead,
    deleteNotification,
    sendTestNotification,
    scheduleLocalNotification,
    clearError,
    refreshNotifications: async () => {
      try {
        setIsLoading(true);
        const response = await notificationService.getNotifications(token);
        
        if (response.success) {
          setNotifications(response.data);
          setUnreadCount(response.data.filter(n => !n.read).length);
        }
      } catch (err) {
        console.error('Error refreshing notifications:', err);
      } finally {
        setIsLoading(false);
      }
    },
  };

  return (
    <NotificationContext.Provider value={value}>
      {children}
    </NotificationContext.Provider>
  );
};

export const useNotification = () => {
  const context = useContext(NotificationContext);
  if (!context) {
    throw new Error('useNotification must be used within a NotificationProvider');
  }
  return context;
};

export default NotificationContext;
