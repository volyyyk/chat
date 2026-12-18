/**
 * MedChat Mobile App
 * Main application entry point
 */

import React, { useState, useEffect } from 'react';
import './src/utils/secureRandomPolyfill';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { Alert, PermissionsAndroid, Platform } from 'react-native';
import { PaperProvider } from 'react-native-paper';
import * as SplashScreen from 'expo-splash-screen';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { AuthProvider } from './src/context/AuthContext';
import { ThemeProvider, useTheme } from './src/context/ThemeContext';
import { NotificationProvider } from './src/context/NotificationContext';
import AppNavigator from './src/navigation/AppNavigator';
import { initDatabase } from './src/services/database';
import { loadFonts } from './src/utils/fonts';

export default function App() {
  const [appIsReady, setAppIsReady] = useState(false);
  useEffect(() => {
    async function prepare() {
      try {
        // Android 17+ gates LAN traffic behind a runtime permission.
        if (Platform.OS === 'android' && Number(Platform.Version) >= 37) {
          const permission = 'android.permission.ACCESS_LOCAL_NETWORK';
          const status = await PermissionsAndroid.request(permission, {
            title: 'Доступ к локальной сети',
            message: 'Loomed использует локальную сеть для подключения к серверу клиники и устройствам в вашей Wi-Fi сети.',
            buttonPositive: 'Разрешить',
            buttonNegative: 'Не сейчас',
          });
          if (status !== PermissionsAndroid.RESULTS.GRANTED) {
            Alert.alert('Нет доступа к локальной сети', 'Подключение к серверу по локальному IP будет недоступно, пока вы не разрешите доступ в настройках приложения.');
          }
        }

        // Initialize database
        await initDatabase();

        // Load fonts
        await loadFonts();

        // Keep splash screen visible while we load resources
        await SplashScreen.preventAutoHideAsync();

        // NOTE: the previous artificial 2-second delay ("to simulate
        // loading") was removed — startup now takes only as long as the
        // real work (DB + fonts) requires.
      } catch (e) {
        console.warn(e);
      } finally {
        // Tell the application to render
        setAppIsReady(true);
        await SplashScreen.hideAsync();
      }
    }

    prepare();
  }, []);

  if (!appIsReady) {
    return null;
  }

  return (
    <GestureHandlerRootView style={{ flex: 1 }}>
      <SafeAreaProvider>
        <ThemeProvider>
          <ThemedApp />
        </ThemeProvider>
      </SafeAreaProvider>
    </GestureHandlerRootView>
  );
}

function ThemedApp() {
  const { paperTheme, resolved } = useTheme();

  return (
    <PaperProvider theme={paperTheme}>
      <AuthProvider>
        <NotificationProvider>
          {/* AppNavigator owns the single NavigationContainer */}
          <StatusBar
            style={resolved === 'dark' ? 'light' : 'dark'}
            backgroundColor={paperTheme.colors.background}
          />
          <AppNavigator />
        </NotificationProvider>
      </AuthProvider>
    </PaperProvider>
  );
}
