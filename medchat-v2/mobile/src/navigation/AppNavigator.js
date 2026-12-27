/**
 * MedChat Mobile App - App Navigator
 * Main navigation configuration
 */

import React, { useContext } from 'react';
import { NavigationContainer } from '@react-navigation/native';
import { navigationRef, handlePendingNotificationNavigation } from './navigationRef';
import { createNativeStackNavigator } from '@react-navigation/native-stack';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { MaterialIcons } from '@expo/vector-icons';
import { AuthContext } from '../context/AuthContext';
import { colors } from '../styles/colors';
import { spacing } from '../styles/spacing';

// Import screens
import SplashScreen from '../screens/SplashScreen';
import ModeSelectionScreen from '../screens/ModeSelectionScreen';
import PatientSetupScreen from '../screens/PatientSetupScreen';
import QRCodeScreen from '../screens/QRCodeScreen';
import ChatListScreen from '../screens/ChatListScreen';
import ChatScreen from '../screens/ChatScreen';
import CallScreen from '../screens/CallScreen';
import GroupCallScreen from '../screens/GroupCallScreen';
import SettingsScreen from '../screens/SettingsScreen';
import DoctorLoginScreen from '../screens/DoctorLoginScreen';
import PatientLoginScreen from '../screens/PatientLoginScreen';
import DoctorRegisterScreen from '../screens/DoctorRegisterScreen';
import DoctorHomeScreen from '../screens/DoctorHomeScreen';
import PatientHomeScreen from '../screens/PatientHomeScreen';
import AddChatScreen from '../screens/AddChatScreen';
import TransferExportScreen from '../screens/TransferExportScreen';
import DoctorInfoScreen from '../screens/DoctorInfoScreen';
import PaymentScreen from '../screens/PaymentScreen';
import PatientFilesScreen from '../screens/PatientFilesScreen';
import ConsentScreen from '../screens/ConsentScreen';
import BackupScreen from '../screens/BackupScreen';
import AppointmentsScreen from '../screens/AppointmentsScreen';
import EPrescriptionsScreen from '../screens/EPrescriptionsScreen';
import ProfileScreen from '../screens/ProfileScreen';
import BalanceScreen from '../screens/BalanceScreen';
import TransactionsScreen from '../screens/TransactionsScreen';
import PatientsScreen from '../screens/PatientsScreen';
import EditConvenientTimeScreen from '../screens/EditConvenientTimeScreen';
import AboutScreen from '../screens/AboutScreen';
import HelpScreen from '../screens/HelpScreen';
import LegalScreen from '../screens/LegalScreen';
import FeedbackScreen from '../screens/FeedbackScreen';
import ForgotPasswordScreen from '../screens/ForgotPasswordScreen';
import NotificationsSettingsScreen from '../screens/NotificationsSettingsScreen';
import DiagnosticsScreen from '../screens/DiagnosticsScreen';
import DevicePairingScreen from '../screens/DevicePairingScreen';
import AiToolsScreen from '../screens/AiToolsScreen';
import VitalsScreen from '../screens/VitalsScreen';
import WaitingRoomScreen from '../screens/WaitingRoomScreen';

// Create navigators
const Stack = createNativeStackNavigator();
const Tab = createBottomTabNavigator();

// Tab icons
const getTabIcon = (routeName, focused, color, size) => {
  let iconName;

  switch (routeName) {
    case 'Chats':
      iconName = focused ? 'chat' : 'chat-bubble-outline';
      break;
    case 'QRScanner':
      iconName = focused ? 'qr-code' : 'qr-code-2';
      break;
    case 'Appointments':
      iconName = focused ? 'event' : 'event-note';
      break;
    case 'Settings':
      iconName = focused ? 'settings' : 'settings-outlined';
      break;
    case 'Home':
      iconName = focused ? 'home' : 'home-outlined';
      break;
    default:
      iconName = 'help';
  }

  return <MaterialIcons name={iconName} size={size} color={color} />;
};

// Patient Tab Navigator
function PatientTabNavigator() {
  return (
    <Tab.Navigator
      screenOptions={({ route }) => ({
        tabBarIcon: ({ focused, color, size }) => getTabIcon(route.name, focused, color, size),
        tabBarActiveTintColor: colors.primary[600],
        tabBarInactiveTintColor: colors.text.tertiary,
        headerShown: false,
        tabBarLabelStyle: {
          fontSize: 12,
          marginBottom: spacing[1],
        },
        tabBarStyle: {
          paddingTop: spacing[1],
          paddingBottom: spacing[2],
          height: 60,
        },
      })}
    >
      <Tab.Screen name="Home" component={PatientHomeScreen} options={{ title: 'Главная' }} />
      <Tab.Screen name="Chats" component={ChatListScreen} options={{ title: 'Чаты' }} />
      <Tab.Screen name="Appointments" component={AppointmentsScreen} options={{ title: 'Записи' }} />
      <Tab.Screen name="Settings" component={SettingsScreen} options={{ title: 'Настройки' }} />
    </Tab.Navigator>
  );
}

// Doctor Tab Navigator
function DoctorTabNavigator() {
  return (
    <Tab.Navigator
      screenOptions={({ route }) => ({
        tabBarIcon: ({ focused, color, size }) => getTabIcon(route.name, focused, color, size),
        tabBarActiveTintColor: colors.primary[600],
        tabBarInactiveTintColor: colors.text.tertiary,
        headerShown: false,
        tabBarLabelStyle: {
          fontSize: 12,
          marginBottom: spacing[1],
        },
        tabBarStyle: {
          paddingTop: spacing[1],
          paddingBottom: spacing[2],
          height: 60,
        },
      })}
    >
      <Tab.Screen name="Home" component={DoctorHomeScreen} options={{ title: 'Главная' }} />
      <Tab.Screen name="Chats" component={ChatListScreen} options={{ title: 'Чаты' }} />
      <Tab.Screen name="Appointments" component={AppointmentsScreen} options={{ title: 'Записи' }} />
      <Tab.Screen name="Settings" component={SettingsScreen} options={{ title: 'Настройки' }} />
    </Tab.Navigator>
  );
}

// Auth Stack Navigator
function AuthStackNavigator() {
  return (
    <Stack.Navigator
      initialRouteName="Splash"
      screenOptions={{
        headerShown: false,
        animation: 'fade',
        contentStyle: { backgroundColor: colors.background.primary },
      }}
    >
      <Stack.Screen name="Splash" component={SplashScreen} />
      <Stack.Screen name="ModeSelection" component={ModeSelectionScreen} />
      <Stack.Screen name="PatientSetup" component={PatientSetupScreen} />
      <Stack.Screen name="PatientLogin" component={PatientLoginScreen} />
      <Stack.Screen name="DoctorLogin" component={DoctorLoginScreen} />
      <Stack.Screen name="DoctorRegister" component={DoctorRegisterScreen} />
      <Stack.Screen name="Consent" component={ConsentScreen} />
      <Stack.Screen name="Legal" component={LegalScreen} />
      <Stack.Screen name="ForgotPassword" component={ForgotPasswordScreen} />
    </Stack.Navigator>
  );
}

// Patient Stack Navigator
function PatientStackNavigator() {
  return (
    <Stack.Navigator
      initialRouteName="PatientMain"
      screenOptions={{
        headerShown: false,
        animation: 'slide_from_right',
        contentStyle: { backgroundColor: colors.background.primary },
      }}
    >
      <Stack.Screen name="PatientMain" component={PatientTabNavigator} />
      <Stack.Screen name="Chat" component={ChatScreen} />
      <Stack.Screen name="Call" component={CallScreen} options={{ animation: 'fade', presentation: 'fullScreenModal' }} />
      <Stack.Screen name="GroupCall" component={GroupCallScreen} options={{ animation: 'fade', presentation: 'fullScreenModal' }} />
      <Stack.Screen name="Chats" component={ChatListScreen} />
      <Stack.Screen name="AddChat" component={AddChatScreen} />
      <Stack.Screen name="DoctorInfo" component={DoctorInfoScreen} />
      <Stack.Screen name="Payment" component={PaymentScreen} />
      <Stack.Screen name="Consent" component={ConsentScreen} />
      <Stack.Screen name="Backup" component={BackupScreen} />
      <Stack.Screen name="Appointments" component={AppointmentsScreen} />
      <Stack.Screen name="EPrescriptions" component={EPrescriptionsScreen} />
      <Stack.Screen name="Settings" component={SettingsScreen} />
      <Stack.Screen name="TransferExport" component={TransferExportScreen} />
      <Stack.Screen name="Profile" component={ProfileScreen} />
      <Stack.Screen name="NotificationsSettings" component={NotificationsSettingsScreen} />
      <Stack.Screen name="About" component={AboutScreen} />
      <Stack.Screen name="Help" component={HelpScreen} />
      <Stack.Screen name="Legal" component={LegalScreen} />
      <Stack.Screen name="Feedback" component={FeedbackScreen} />
      <Stack.Screen name="DevicePairing" component={DevicePairingScreen} options={{ title: 'Сопряжение устройств' }} />
      <Stack.Screen name="Diagnostics" component={DiagnosticsScreen} />
      <Stack.Screen name="AiTools" component={AiToolsScreen} options={{ title: 'ИИ-инструменты' }} />
      <Stack.Screen name="Vitals" component={VitalsScreen} options={{ title: 'Показатели здоровья' }} />
      <Stack.Screen name="WaitingRoom" component={WaitingRoomScreen} options={{ title: 'Приёмная' }} />
    </Stack.Navigator>
  );
}

// Doctor Stack Navigator
function DoctorStackNavigator() {
  return (
    <Stack.Navigator
      initialRouteName="DoctorMain"
      screenOptions={{
        headerShown: false,
        animation: 'slide_from_right',
        contentStyle: { backgroundColor: colors.background.primary },
      }}
    >
      <Stack.Screen name="DoctorMain" component={DoctorTabNavigator} />
      <Stack.Screen name="Chat" component={ChatScreen} />
      <Stack.Screen name="Call" component={CallScreen} options={{ animation: 'fade', presentation: 'fullScreenModal' }} />
      <Stack.Screen name="GroupCall" component={GroupCallScreen} options={{ animation: 'fade', presentation: 'fullScreenModal' }} />
      <Stack.Screen name="Chats" component={ChatListScreen} />
      <Stack.Screen name="PatientFiles" component={PatientFilesScreen} />
      <Stack.Screen name="DoctorInfo" component={DoctorInfoScreen} />
      <Stack.Screen name="Consent" component={ConsentScreen} />
      <Stack.Screen name="Backup" component={BackupScreen} />
      <Stack.Screen name="Appointments" component={AppointmentsScreen} />
      <Stack.Screen name="EPrescriptions" component={EPrescriptionsScreen} />
      <Stack.Screen name="QRCode" component={QRCodeScreen} />
      <Stack.Screen name="Settings" component={SettingsScreen} />
      <Stack.Screen name="TransferExport" component={TransferExportScreen} />
      <Stack.Screen name="Profile" component={ProfileScreen} />
      <Stack.Screen name="NotificationsSettings" component={NotificationsSettingsScreen} />
      <Stack.Screen name="DevicePairing" component={DevicePairingScreen} options={{ title: 'Сопряжение устройств' }} />
      <Stack.Screen name="Diagnostics" component={DiagnosticsScreen} />
      <Stack.Screen name="About" component={AboutScreen} />
      <Stack.Screen name="Help" component={HelpScreen} />
      <Stack.Screen name="Legal" component={LegalScreen} />
      <Stack.Screen name="Feedback" component={FeedbackScreen} />
      <Stack.Screen name="Balance" component={BalanceScreen} />
      <Stack.Screen name="Transactions" component={TransactionsScreen} />
      <Stack.Screen name="Patients" component={PatientsScreen} />
      <Stack.Screen name="EditConvenientTime" component={EditConvenientTimeScreen} />
      <Stack.Screen name="AiTools" component={AiToolsScreen} options={{ title: 'ИИ-инструменты' }} />
      <Stack.Screen name="Vitals" component={VitalsScreen} options={{ title: 'Показатели здоровья' }} />
      <Stack.Screen name="WaitingRoom" component={WaitingRoomScreen} options={{ title: 'Приёмная' }} />
    </Stack.Navigator>
  );
}

// Main App Navigator
function AppNavigator() {
  const { isAuthenticated, user } = useContext(AuthContext);

  return (
    <NavigationContainer ref={navigationRef} onReady={handlePendingNotificationNavigation}>
      {!isAuthenticated ? (
        <AuthStackNavigator />
      ) : user?.role === 'doctor' ? (
        <DoctorStackNavigator />
      ) : (
        <PatientStackNavigator />
      )}
    </NavigationContainer>
  );
}

export default AppNavigator;
