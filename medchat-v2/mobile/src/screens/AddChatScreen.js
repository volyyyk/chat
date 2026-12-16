/**
 * Add Chat Screen
 * Scan doctor QR code or enter clinic/doctor code manually
 */

import React, { useState } from 'react';
import {
  View, Text, TextInput, TouchableOpacity, StyleSheet,
  SafeAreaView, ActivityIndicator, KeyboardAvoidingView, Platform, ScrollView,
} from 'react-native';
import { Alert } from '../utils/alert';
import { CameraView, useCameraPermissions } from 'expo-camera';
import { MaterialIcons } from '@expo/vector-icons';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { useAuth } from '../hooks/useAuth';
import { API_BASE_URL } from '../config/config';
import { colors } from '../styles/colors';
import { spacing } from '../styles/spacing';
import { textStyles, buttonStyles, cardStyles } from '../styles/commonStyles';
import { parseTransferQr, receiveTransfer } from '../services/transferService';

const AddChatScreen = ({ navigation }) => {
  const { token, user, applySession } = useAuth();
  const [permission, requestPermission] = useCameraPermissions();
  const [scanned, setScanned] = useState(false);
  const [manualCode, setManualCode] = useState('');
  const [patientLogin, setPatientLogin] = useState('');
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [pendingCode, setPendingCode] = useState(null);
  const [mode, setMode] = useState('add'); // add | transfer
  const [transferBusy, setTransferBusy] = useState(false);

  // Create chat from a scanned or manually entered code
  const createChat = async (code) => {
    if (!patientLogin.trim()) {
      Alert.alert('Логин', 'Введите уникальный логин, чтобы врач мог вас опознать');
      return;
    }
    setIsSubmitting(true);
    try {
      const consentAccepted = await AsyncStorage.getItem('consentAccepted');
      const response = await fetch(API_BASE_URL + '/api/chats', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': 'Bearer ' + token,
        },
        body: JSON.stringify({
          qrCode: code,
          patientLogin: patientLogin.trim(),
          consentAccepted: consentAccepted === 'true',
          type: 'individual',
        }),
      });
      const data = await response.json();
      if (!response.ok) {
        throw new Error(data.message || 'Не удалось добавить чат');
      }
      Alert.alert('Готово', 'Чат добавлен', [
        { text: 'OK', onPress: () => navigation.goBack() },
      ]);
    } catch (err) {
      Alert.alert('Ошибка', err.message);
    } finally {
      setIsSubmitting(false);
      setPendingCode(null);
    }
  };

  // Перенос данных со старого устройства (режим «Перенос данных»)
  const startTransfer = (parsed) => {
    Alert.alert(
      'Перенос данных',
      'Перенести чаты и ключи шифрования со старого устройства на это?',
      [
        { text: 'Отмена', style: 'cancel', onPress: () => setScanned(false) },
        {
          text: 'Перенести',
          onPress: async () => {
            setTransferBusy(true);
            try {
              const result = await receiveTransfer(parsed.token, parsed.keyB64, applySession);
              const r = (result && result.report) || {};
              const left = (r.leftOnOldDevice || 0) + (r.impossibleToRestore || 0);
              Alert.alert(
                'Готово',
                `Перенесено: чатов ${r.chats || 0}, сообщений ${r.messages || 0}, файлов ${r.files || 0}. ` +
                `Вы вошли в свой профиль.` +
                (left > 0 ? ` Не перенесено и осталось на старом устройстве: ${left}.` : '')
              );
              navigation.goBack();
            } catch (err) {
              Alert.alert('Ошибка', err.message || 'Перенос не удался');
              setScanned(false);
            } finally {
              setTransferBusy(false);
            }
          },
        },
      ]
    );
  };

  const handleBarCodeScanned = ({ data }) => {
    setScanned(true);
    if (mode === 'transfer') {
      const parsed = parseTransferQr(data);
      if (!parsed) {
        Alert.alert(
          'Не тот QR',
          'Это не QR переноса данных. Отсканируйте QR переноса со старого устройства (Настройки - Перенос на новое устройство) или переключитесь в режим «Добавить чат».'
        );
        setScanned(false);
        return;
      }
      startTransfer(parsed);
      return;
    }
    let code = data;
    try {
      const parsed = JSON.parse(data);
      code = parsed.chatId || parsed.code || data;
    } catch (e) {
      // Plain code or deep link
      if (data.indexOf('medchat://') === 0) {
        code = data.replace('medchat://add/', '');
      }
    }
    setPendingCode(code);
    setScanned(false);
  };

  const handleManualCode = () => {
    if (!manualCode.trim()) {
      Alert.alert('Код', 'Введите код клиники или врача');
      return;
    }
    setPendingCode(manualCode.trim());
  };

  if (isSubmitting || pendingCode) {
    return (
      <SafeAreaView style={styles.container}>
        <View style={styles.header}>
          <TouchableOpacity onPress={() => { setPendingCode(null); }} style={styles.backButton}>
            <MaterialIcons name="arrow-back" size={24} color={colors.text.primary} />
          </TouchableOpacity>
          <Text style={[textStyles.h4, styles.headerTitle]}>Новый чат</Text>
        </View>
        <KeyboardAvoidingView
          style={styles.flex}
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          keyboardVerticalOffset={80}
        >
          <ScrollView contentContainerStyle={styles.formContainer} keyboardShouldPersistTaps="handled">
            <Text style={[textStyles.bodySmall, styles.hint]}>
              Код: {pendingCode}
            </Text>
            <Text style={[textStyles.bodySmall, styles.hint]}>
              Введите уникальный логин (его увидит врач, чтобы опознать вас)
            </Text>
            <TextInput
              style={styles.input}
              accessibilityLabel="Ваш логин"
              placeholder="Ваш логин, например: Петров1980"
              placeholderTextColor={colors.text.tertiary}
              value={patientLogin}
              onChangeText={setPatientLogin}
              autoCapitalize="none"
            />
            <TouchableOpacity
              style={[buttonStyles.buttonPrimary, buttonStyles.buttonMedium, styles.submitButton]}
              accessibilityRole="button"
              accessibilityState={{ disabled: isSubmitting, busy: isSubmitting }}
              onPress={() => createChat(pendingCode)}
              disabled={isSubmitting}
            >
              {isSubmitting ? (
                <ActivityIndicator color={colors.text.primaryInverse} />
              ) : (
                <Text style={buttonStyles.buttonPrimaryText}>Добавить чат</Text>
              )}
            </TouchableOpacity>
          </ScrollView>
        </KeyboardAvoidingView>
      </SafeAreaView>
    );
  }

  if (transferBusy) {
    return (
      <SafeAreaView style={styles.center}>
        <ActivityIndicator size="large" color={colors.primary[600]} />
        <Text style={[textStyles.bodySmall, styles.permissionText]}>
          Переносим данные...
        </Text>
      </SafeAreaView>
    );
  }

  if (!permission) {
    return (
      <SafeAreaView style={styles.center}>
        <ActivityIndicator size="large" color={colors.primary[600]} />
      </SafeAreaView>
    );
  }

  if (!permission.granted) {
    return (
      <SafeAreaView style={styles.center}>
        <MaterialIcons name="no-photography" size={48} color={colors.error[500]} />
        <Text style={[textStyles.h5, styles.permissionText]}>
          Нет доступа к камере. Введите код вручную ниже.
        </Text>
      </SafeAreaView>
    );
  }

  return (
    <SafeAreaView style={styles.container}>
      <View style={styles.header}>
        <TouchableOpacity onPress={() => navigation.goBack()} style={styles.backButton}>
          <MaterialIcons name="arrow-back" size={24} color={colors.text.primary} />
        </TouchableOpacity>
        <Text style={[textStyles.h4, styles.headerTitle]}>
          {mode === 'transfer' ? 'Перенос данных' : 'Добавить чат'}
        </Text>
      </View>

      <View style={styles.modeToggle}>
        <TouchableOpacity
          style={[styles.modeButton, mode === 'add' && styles.modeButtonActive]}
          onPress={() => setMode('add')}
        >
          <Text style={[styles.modeButtonText, mode === 'add' && styles.modeButtonTextActive]}>
            Добавить чат
          </Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.modeButton, mode === 'transfer' && styles.modeButtonActive]}
          onPress={() => setMode('transfer')}
        >
          <Text style={[styles.modeButtonText, mode === 'transfer' && styles.modeButtonTextActive]}>
            Перенос данных
          </Text>
        </TouchableOpacity>
      </View>

      <View style={styles.scannerContainer}>
        {permission?.granted ? (
          <>
            <CameraView
              onBarcodeScanned={scanned ? undefined : handleBarCodeScanned}
              barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
              style={StyleSheet.absoluteFillObject}
            />
            <View style={styles.scannerFrame} />
            <Text style={[textStyles.bodySmall, styles.scannerHint]}>
              {mode === 'transfer' ? 'Отсканируйте QR переноса со старого устройства' : 'Наведите камеру на QR-код врача'}
            </Text>
          </>
        ) : (
          <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center', padding: spacing[6] }}>
            <Text style={[textStyles.bodySmall, styles.scannerHint]}>Для сканирования QR-кода нужен доступ к камере</Text>
            <TouchableOpacity style={[buttonStyles.buttonPrimary, buttonStyles.buttonMedium]} onPress={requestPermission}>
              <Text style={buttonStyles.buttonPrimaryText}>Разрешить доступ к камере</Text>
            </TouchableOpacity>
          </View>
        )}
      </View>

      {mode === 'add' && (
        <KeyboardAvoidingView
          style={styles.flex}
          behavior={Platform.OS === 'ios' ? 'padding' : undefined}
          keyboardVerticalOffset={140}
        >
          <View style={styles.manualContainer}>
            <Text style={[textStyles.bodySmall, styles.manualTitle]}>
              Или введите код клиники или врача:
            </Text>
            <TextInput
              style={styles.input}
              accessibilityLabel="Код клиники или врача"
              placeholder="Например: CLN-8F2A1D"
              placeholderTextColor={colors.text.tertiary}
              value={manualCode}
              onChangeText={setManualCode}
              autoCapitalize="characters"
            />
            <TouchableOpacity
              style={[buttonStyles.buttonPrimary, buttonStyles.buttonMedium, styles.submitButton]}
              accessibilityRole="button"
              onPress={handleManualCode}
            >
              <Text style={buttonStyles.buttonPrimaryText}>Продолжить</Text>
            </TouchableOpacity>
          </View>
        </KeyboardAvoidingView>
      )}
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background.primary },
  flex: { flex: 1 },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: spacing[4], backgroundColor: colors.background.primary },
  header: {
    flexDirection: 'row', alignItems: 'center',
    paddingHorizontal: spacing[4], paddingTop: spacing[4], paddingBottom: spacing[2],
  },
  backButton: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center', marginRight: spacing[2] },
  headerTitle: { color: colors.text.primary },
  scannerContainer: {
    height: 300, margin: spacing[4], borderRadius: spacing[3],
    overflow: 'hidden', backgroundColor: colors.overlay.opaque,
  },
  scannerFrame: {
    position: 'absolute', top: 80, left: 60, right: 60, bottom: 80,
    borderWidth: 2, borderColor: colors.primary[600], borderRadius: spacing[2],
  },
  scannerHint: {
    position: 'absolute', bottom: spacing[3], left: 0, right: 0,
    textAlign: 'center', color: colors.text.primaryInverse,
  },
  modeToggle: {
    flexDirection: 'row', marginHorizontal: spacing[4], marginTop: spacing[2],
    backgroundColor: colors.surface.primary, borderRadius: spacing[2],
    borderWidth: 1, borderColor: colors.border.primary,
  },
  modeButton: { flex: 1, alignItems: 'center', paddingVertical: spacing[2], borderRadius: spacing[2] },
  modeButtonActive: { backgroundColor: colors.primary[600] },
  modeButtonText: { color: colors.text.secondary, fontSize: 14 },
  modeButtonTextActive: { color: colors.text.primaryInverse, fontWeight: '600' },
  manualContainer: { padding: spacing[4] },
  manualTitle: { color: colors.text.secondary, marginBottom: spacing[2] },
  input: {
    borderWidth: 1, borderColor: colors.border.primary,
    borderRadius: spacing[2], padding: spacing[3],
    color: colors.text.primary, backgroundColor: colors.surface.primary,
    marginBottom: spacing[3],
  },
  submitButton: { alignItems: 'center' },
  formContainer: { padding: spacing[4] },
  hint: { color: colors.text.secondary, marginBottom: spacing[3] },
  permissionText: { marginTop: spacing[3], textAlign: 'center', color: colors.text.secondary },
});

export default AddChatScreen;
