/**
 * MedChat Mobile App - Patient Setup Screen
 * Patient onboarding and QR scanning
 *
 * E2E: после создания чата гость регистрирует Olm-устройство, чтобы
 * быть готовым к E2E-шифрованию сообщений.
 */
import React, { useState, useEffect, useCallback } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, SafeAreaView, ActivityIndicator } from 'react-native';
import { Alert } from '../utils/alert';
import { BarCodeScanner } from 'expo-barcode-scanner';
import { MaterialIcons } from '@expo/vector-icons';
import { useChat } from '../hooks/useChat';
import { useAuth } from '../hooks/useAuth';
import { useOlmDevice } from '../hooks/useOlmDevice';
import { database } from '../services/database';
import { colors } from '../styles/colors';
import { spacing } from '../styles/spacing';
import { textStyles, buttonStyles, chatStyles } from '../styles/commonStyles';
import { parseQRCodeData, generatePatientIdentifier } from '../utils/helpers';
import { formatFileRetentionWarning } from '../utils/formatters';

const PatientSetupScreen = ({ navigation }) => {
  const [hasPermission, setHasPermission] = useState(null);
  const [scanned, setScanned] = useState(false);
  const [scanning, setScanning] = useState(true);
  const [patientLogin, setPatientLogin] = useState('');
  const [showManualEntry, setShowManualEntry] = useState(false);
  const [doctorId, setDoctorId] = useState('');
  const [clinicId, setClinicId] = useState('');
  const [registreringOlm, setOlmRegistering] = useState(false);
  
  const { createChat } = useChat();
  const { token } = useAuth();
  const { registerDevice, ready: olmReady, error: olmError } = useOlmDevice();

  // Request camera permission
  useEffect(() => {
    (async () => {
      const { status } = await BarCodeScanner.requestPermissionsAsync();
      setHasPermission(status === 'granted');
    })();
  }, []);

  // Handle QR code scan
  const handleBarCodeScanned = useCallback(async ({ type, data }) => {
    setScanned(true);
    setScanning(false);

    try {
      const qrData = parseQRCodeData(data);

      if (!qrData) {
        Alert.alert('Ошибка', 'Неверный QR код. Пожалуйста, отсканируйте код врача MedChat.');
        setScanned(false);
        setScanning(true);
        return;
      }

      // Store doctor info temporarily
      setDoctorId(qrData.doctorId);
      setClinicId(qrData.clinicId);

      // Ask for patient login
      Alert.prompt(
        'Ваш логин',
        'Введите уникальный логин для этого врача (он будет виден только этому врачу)',
        [
          { text: 'Отмена', onPress: () => setScanned(false), style: 'cancel' },
          {
            text: 'OK',
            onPress: async (login) => {
              if (!login || login.trim().length < 3) {
                Alert.alert('Ошибка', 'Логин должен содержать не менее 3 символов');
                return;
              }

              // Create chat
              const chat = await createChat(qrData.doctorId, qrData.clinicId, login);

              if (chat) {
                // Save patient info
                await database.savePatientInfo({
                  login,
                  doctorId: qrData.doctorId,
                  clinicId: qrData.clinicId,
                  doctorName: qrData.doctorName || 'Врач',
                  clinicName: qrData.clinicName || 'Клиника',
                  specialtyName: qrData.specialtyName || '',
                });

                // E2E: Register Olm device for encrypted messaging
                setOlmRegistering(true);
                try {
                  await registerDevice();
                } catch (e) {
                  Alert.alert('Предупреждение', 'Не удалось зарегистрировать шифрование: ' + e.message);
                } finally {
                  setOlmRegistering(false);
                }

                // Navigate to chat
                navigation.replace('PatientMain', {
                  screen: 'Chat',
                  params: { chatId: chat.id },
                });
              } else {
                Alert.alert('Ошибка', 'Не удалось создать чат');
                setScanned(false);
                setScanning(true);
              }
            },
          },
        ],
        'plain-text',
        '',
        'default'
      );
    } catch (error) {
      Alert.alert('Ошибка', 'Не удалось обработать QR код');
      setScanned(false);
      setScanning(true);
    }
  }, [createChat, navigation, token, registerDevice]);

  // Handle manual entry
  const handleManualEntry = async () => {
    if (!doctorId || !clinicId || !patientLogin) {
      Alert.alert('Ошибка', 'Пожалуйста, заполните все поля');
      return;
    }

    try {
      const chat = await createChat(doctorId, clinicId, patientLogin);

      if (chat) {
        await database.savePatientInfo({
          login: patientLogin,
          doctorId,
          clinicId,
          doctorName: 'Врач',
          clinicName: 'Клиника',
          specialtyName: '',
        });

        // E2E: Register Olm device for encrypted messaging
        setOlmRegistering(true);
        try {
          await registerDevice();
        } catch (e) {
          Alert.alert('Предупреждение', 'Не удалось зарегистрировать шифрование: ' + e.message);
        } finally {
          setOlmRegistering(false);
        }

        navigation.replace('PatientMain', {
          screen: 'Chat',
          params: { chatId: chat.id },
        });
      } else {
        Alert.alert('Ошибка', 'Не удалось создать чат');
      }
    } catch (error) {
      Alert.alert('Ошибка', 'Не удалось создать чат');
    }
  };

  // Toggle between QR scanner and manual entry
  const toggleManualEntry = () => {
    setShowManualEntry(!showManualEntry);
    setScanned(false);
    setScanning(!showManualEntry);
  };

  // Reset scanner
  const resetScanner = () => {
    setScanned(false);
    setScanning(true);
  };

  if (hasPermission === null) {
    return (
      <SafeAreaView style={styles.container}>
        <View style={styles.loadingContainer}>
          <Text style={textStyles.body}>Запрос разрешения на камеру...</Text>
        </View>
      </SafeAreaView>
    );
  }

  if (hasPermission === false) {
    return (
      <SafeAreaView style={styles.container}>
        <View style={styles.errorContainer}>
          <MaterialIcons name="camera-alt" size={48} color={colors.error[500]} />
          <Text style={[textStyles.h4, styles.errorTitle]}>Нет доступа к камере</Text>
          <Text style={[textStyles.bodySmall, styles.errorText]}>
            Пожалуйста, предоставьте разрешение на использование камеры
            в настройках устройства.
          </Text>
          <TouchableOpacity
            style={[buttonStyles.buttonPrimary, buttonStyles.buttonMedium, styles.button]}
            onPress={toggleManualEntry}
          >
            <Text style={buttonStyles.buttonPrimaryText}>Ввести данные вручную</Text>
          </TouchableOpacity>
        </View>
      </SafeAreaView>
    );
  }

  // Показываем индикатор регистрации Olm-устройства
  if (registreringOlm || !olmReady) {
    return (
      <SafeAreaView style={styles.container}>
        <View style={styles.loadingContainer}>
          <ActivityIndicator size="large" color={colors.primary[600]} />
          <Text style={[textStyles.body, styles.loadingText]}>
            {registreringOlm ? 'Регистрация защитного ключа...' : 'Инициализация шифрования...'}
          </Text>
        </View>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.container}>
      {showManualEntry ? (
        <View style={styles.manualEntryContainer}>
          <View style={styles.header}>
            <TouchableOpacity onPress={toggleMan
