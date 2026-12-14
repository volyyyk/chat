/**
 * Patient guest onboarding.
 * QR codes contain server-issued /connect?token=... invitations.
 * The legacy JSON doctorId/clinicId format is intentionally rejected.
 */
import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Alert,
  KeyboardAvoidingView,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
  SafeAreaView,
} from 'react-native';
import { CameraView, useCameraPermissions } from 'expo-camera';
import { MaterialIcons } from '@expo/vector-icons';
import { useAuth } from '../hooks/useAuth';
import config from '../config/config';
import { ensureRegisteredKey } from '../services/e2eCryptoService';
import { logDiagnostic } from '../services/diagnosticsLogger';
import { colors } from '../styles/colors';
import { spacing } from '../styles/spacing';
import { displayFamily } from '../styles/typography';

const extractInviteToken = (value) => {
  const raw = String(value || '').trim();
  if (/^[a-f0-9]{64}$/i.test(raw)) return raw.toLowerCase();
  try {
    const parsed = new URL(raw);
    const token = parsed.searchParams.get('token') || '';
    if (/^[a-f0-9]{64}$/i.test(token)) return token.toLowerCase();
  } catch (error) {
    // A non-URL value is handled by the validation below.
  }
  const match = raw.match(/[?&]token=([a-f0-9]{64})/i);
  return match ? match[1].toLowerCase() : '';
};

const PatientSetupScreen = ({ navigation }) => {
  const { applySession } = useAuth();
  const [cameraPermission, requestCameraPermission] = useCameraPermissions();
  const [scanned, setScanned] = useState(false);
  const [manualLink, setManualLink] = useState('');
  const [token, setToken] = useState('');
  const [preview, setPreview] = useState(null);
  const [firstName, setFirstName] = useState('');
  const [lastName, setLastName] = useState('');
  const [consent, setConsent] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');

  const leave = () => {
    if (navigation.canGoBack()) navigation.goBack();
    else navigation.navigate('ModeSelection');
  };

  const requestCamera = useCallback(async () => {
    try {
      await requestCameraPermission();
    } catch (err) {
      setError('Не удалось запросить доступ к камере. Можно вставить ссылку вручную.');
    }
  }, [requestCameraPermission]);

  useEffect(() => {
    requestCamera();
  }, [requestCamera]);

  const loadPreview = useCallback(async (value) => {
    const inviteToken = extractInviteToken(value);
    if (!inviteToken) {
      setError('Это не ссылка Loomed. Нужна ссылка /connect?token=… или 64-символьный токен.');
      return;
    }
    setBusy(true);
    setError('');
    setScanned(true);
    try {
      const response = await fetch(
        config.API_BASE_URL + '/api/guest/invites/' + encodeURIComponent(inviteToken),
        { headers: { Accept: 'application/json' } }
      );
      const data = await response.json().catch(() => ({}));
      if (!response.ok) {
        throw new Error(data.message || data.error || 'Не удалось проверить приглашение');
      }
      if (!data.valid) {
        throw new Error(data.alreadyUsed
          ? 'Это приглашение уже использовано. Попросите врача создать новое.'
          : (data.expired
            ? 'Приглашение истекло или отозвано. Попросите врача создать новое.'
            : 'Приглашение недействительно. Попросите врача показать QR-код заново.'));
      }
      setToken(inviteToken);
      setPreview(data);
      setManualLink(value);
      logDiagnostic('guest_invite_preview_ok', { phase: 'preview', status: response.status });
    } catch (err) {
      setPreview(null);
      setToken('');
      setError(err.message || 'Не удалось проверить приглашение');
      setScanned(false);
      logDiagnostic('guest_invite_preview_failed', {
        phase: 'preview',
        reason: err.message || 'unknown',
      });
    } finally {
      setBusy(false);
    }
  }, []);

  const handleScan = useCallback(({ data }) => {
    if (scanned || busy) return;
    setScanned(true);
    setManualLink(data);
    loadPreview(data);
  }, [busy, loadPreview, scanned]);

  const join = async () => {
    if (!token || !preview || !consent || busy) return;
    setBusy(true);
    setError('');
    let sessionApplied = false;
    try {
      const response = await fetch(config.API_BASE_URL + '/api/guest/join', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
        body: JSON.stringify({
          token,
          consent: true,
          firstName: firstName.trim() || undefined,
          lastName: lastName.trim() || undefined,
        }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.token || !data.user) {
        throw new Error(data.message || data.error || 'Не удалось войти в чат');
      }

      // The invite is one-time. Persist the guest session immediately so a
      // temporary key-registration failure cannot strand the patient.
      await applySession(data.token, data.user, data.refreshToken);
      sessionApplied = true;
      try {
        await ensureRegisteredKey(data.token, data.user.id, 'expo-mobile-guest');
        logDiagnostic('guest_join_success', {
          phase: 'guest-join',
          userRole: data.user.role,
          ownKeyPresent: true,
        });
      } catch (keyError) {
        logDiagnostic('guest_key_registration_failed', {
          phase: 'guest-key-registration',
          reason: keyError.message || 'unknown',
          userRole: data.user.role,
        });
        Alert.alert(
          'Аккаунт создан',
          'Не удалось зарегистрировать ключ шифрования. Проверьте соединение; приложение повторит регистрацию при открытии чата.'
        );
      }
    } catch (err) {
      setError(err.message || 'Не удалось подключиться к врачу');
      logDiagnostic('guest_join_failed', {
        phase: 'guest-join',
        reason: err.message || 'unknown',
      });
    } finally {
      if (!sessionApplied) setBusy(false);
    }
  };

  const clearPreview = () => {
    setPreview(null);
    setToken('');
    setConsent(false);
    setScanned(false);
    setError('');
  };

  return (
    <SafeAreaView style={styles.safe}>
      <KeyboardAvoidingView
        style={styles.flex}
        behavior={Platform.OS === 'ios' ? 'padding' : undefined}
      >
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
          <View style={styles.header}>
            <TouchableOpacity onPress={leave} style={styles.backButton} accessibilityLabel="Назад">
              <MaterialIcons name="arrow-back" size={23} color={colors.text.primary} />
            </TouchableOpacity>
            <View style={styles.headerCopy}>
              <Text style={styles.eyebrow}>ПОДКЛЮЧЕНИЕ</Text>
              <Text style={styles.title}>Подключение к врачу</Text>
              <Text style={styles.subtitle}>Отсканируйте QR-код или вставьте ссылку-приглашение</Text>
            </View>
          </View>

          {!preview && (
            <>
              <View style={styles.scannerCard}>
                {cameraPermission?.granted ? (
                  <View style={styles.scannerFrame}>
                    <CameraView
                      onBarcodeScanned={scanned || busy ? undefined : handleScan}
                      barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
                      style={StyleSheet.absoluteFillObject}
                    />
                    <View style={styles.scanGuide}>
                      <View style={styles.cornerTL} />
                      <View style={styles.cornerTR} />
                      <View style={styles.cornerBL} />
                      <View style={styles.cornerBR} />
                    </View>
                    <View style={styles.scannerCaption}>
                      <MaterialIcons name="qr-code-scanner" size={20} color={colors.text.primaryInverse} />
                      <Text style={styles.scannerCaptionText}>Наведите камеру на QR-код врача</Text>
                    </View>
                  </View>
                ) : (
                  <View style={styles.permissionState}>
                    <MaterialIcons name="camera-alt" size={34} color={colors.primary[600]} />
                    <Text style={styles.permissionTitle}>Камера не подключена</Text>
                    <Text style={styles.muted}>
                      Разрешите доступ к камере или воспользуйтесь полем для ссылки ниже.
                    </Text>
                    <TouchableOpacity style={styles.secondaryButton} onPress={requestCamera}>
                      <Text style={styles.secondaryButtonText}>Разрешить камеру</Text>
                    </TouchableOpacity>
                  </View>
                )}
              </View>

              <View style={styles.manualCard}>
                <Text style={styles.sectionTitle}>Или вставьте ссылку</Text>
                <TextInput
                  value={manualLink}
                  onChangeText={setManualLink}
                  placeholder="https://…/connect?token=…"
                  placeholderTextColor={colors.text.tertiary}
                  autoCapitalize="none"
                  autoCorrect={false}
                  keyboardType="url"
                  style={styles.input}
                  editable={!busy}
                />
                <TouchableOpacity
                  style={[styles.primaryButton, (!manualLink.trim() || busy) && styles.disabledButton]}
                  disabled={!manualLink.trim() || busy}
                  onPress={() => loadPreview(manualLink)}
                >
                  <Text style={styles.primaryButtonText}>Проверить приглашение</Text>
                </TouchableOpacity>
              </View>
            </>
          )}

          {preview && (
            <View style={styles.previewCard}>
              <View style={styles.previewIcon}>
                <MaterialIcons name="medical-services" size={26} color={colors.primary[600]} />
              </View>
              <Text style={styles.sectionTitle}>Приглашение действительно</Text>
              <Text style={styles.doctorName}>{preview.doctor?.fullName || 'Врач Loomed'}</Text>
              {!!preview.doctor?.clinic?.name && (
                <Text style={styles.muted}>{preview.doctor.clinic.name}</Text>
              )}
              {!!preview.doctor?.specialties?.length && (
                <Text style={styles.muted}>{preview.doctor.specialties.join(', ')}</Text>
              )}
              <Text style={styles.description}>
                После подтверждения согласия откроется защищённый чат. Регистрация по email не требуется.
              </Text>
              <TextInput
                value={firstName}
                onChangeText={setFirstName}
                placeholder="Имя (необязательно)"
                placeholderTextColor={colors.text.tertiary}
                style={styles.input}
                maxLength={100}
              />
              <TextInput
                value={lastName}
                onChangeText={setLastName}
                placeholder="Фамилия (необязательно)"
                placeholderTextColor={colors.text.tertiary}
                style={styles.input}
                maxLength={100}
              />
              <TouchableOpacity style={styles.consentRow} onPress={() => setConsent((value) => !value)}>
                <MaterialIcons
                  name={consent ? 'check-box' : 'check-box-outline-blank'}
                  size={23}
                  color={consent ? colors.primary[600] : colors.text.tertiary}
                />
                <Text style={styles.consentText}>
                  Я даю согласие на обработку персональных данных и ознакомлен(а) с условиями обработки.
                </Text>
              </TouchableOpacity>
              <TouchableOpacity
                style={[styles.primaryButton, (!consent || busy) && styles.disabledButton]}
                disabled={!consent || busy}
                onPress={join}
              >
                {busy ? <ActivityIndicator color={colors.text.primaryInverse} /> : <Text style={styles.primaryButtonText}>Войти в чат с врачом</Text>}
              </TouchableOpacity>
              <TouchableOpacity onPress={clearPreview} style={styles.textButton}>
                <Text style={styles.textButtonLabel}>Сканировать другой QR-код</Text>
              </TouchableOpacity>
            </View>
          )}

          {!!error && <View style={styles.errorBox}><Text style={styles.errorText}>{error}</Text></View>}
          {busy && !preview && <ActivityIndicator style={styles.loading} color={colors.primary[600]} />}
          <Text style={styles.footer}>
            При проблеме с приглашением попросите врача создать новый QR-код. Старые ссылки могут быть отозваны.
          </Text>
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: colors.background.primary },
  flex: { flex: 1 },
  content: { padding: spacing[4], paddingBottom: spacing[8], gap: spacing[4] },
  header: { flexDirection: 'row', alignItems: 'flex-start', gap: spacing[3], marginBottom: spacing[2] },
  backButton: {
    width: 44, height: 44, borderRadius: colors.radius.small, backgroundColor: colors.surface.primary,
    borderWidth: 1, borderColor: colors.border.primary, alignItems: 'center', justifyContent: 'center',
  },
  headerCopy: { flex: 1, paddingTop: 2 },
  eyebrow: { color: colors.text.tertiary, fontSize: 11, letterSpacing: 1.2, textTransform: 'uppercase', marginBottom: 4 },
  title: { color: colors.text.primary, fontFamily: displayFamily, fontSize: 26, lineHeight: 32, fontWeight: '600', letterSpacing: -0.3, flexShrink: 1 },
  subtitle: { color: colors.text.secondary, fontSize: 13, lineHeight: 19, marginTop: 4 },
  scannerCard: { overflow: 'hidden', backgroundColor: colors.surface.primary, borderRadius: colors.radius.large, borderWidth: 1, borderColor: colors.border.primary },
  scannerFrame: { height: 290, overflow: 'hidden', backgroundColor: colors.gray[900] },
  scanGuide: { position: 'absolute', left: '18%', right: '18%', top: '16%', bottom: '16%' },
  cornerTL: { position: 'absolute', left: 0, top: 0, width: 30, height: 30, borderTopWidth: 4, borderLeftWidth: 4, borderColor: colors.text.primaryInverse, borderTopLeftRadius: colors.radius.small },
  cornerTR: { position: 'absolute', right: 0, top: 0, width: 30, height: 30, borderTopWidth: 4, borderRightWidth: 4, borderColor: colors.text.primaryInverse, borderTopRightRadius: colors.radius.small },
  cornerBL: { position: 'absolute', left: 0, bottom: 0, width: 30, height: 30, borderBottomWidth: 4, borderLeftWidth: 4, borderColor: colors.text.primaryInverse, borderBottomLeftRadius: colors.radius.small },
  cornerBR: { position: 'absolute', right: 0, bottom: 0, width: 30, height: 30, borderBottomWidth: 4, borderRightWidth: 4, borderColor: colors.text.primaryInverse, borderBottomRightRadius: colors.radius.small },
  scannerCaption: { position: 'absolute', left: 0, right: 0, bottom: 0, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 8, padding: 13, backgroundColor: 'rgba(16,24,40,0.72)' },
  scannerCaptionText: { color: colors.text.primaryInverse, fontSize: 13, fontWeight: '600' },
  permissionState: { padding: 24, alignItems: 'center', gap: 10 },
  permissionTitle: { color: colors.text.primary, fontSize: 16, fontWeight: '700' },
  manualCard: { padding: 18, borderRadius: colors.radius.large, backgroundColor: colors.surface.primary, borderWidth: 1, borderColor: colors.border.primary, gap: 10 },
  previewCard: { padding: 20, borderRadius: colors.radius.large, backgroundColor: colors.surface.primary, borderWidth: 1, borderColor: colors.border.primary, gap: 12 },
  previewIcon: { width: 52, height: 52, borderRadius: colors.radius.small, backgroundColor: colors.primary[50], alignItems: 'center', justifyContent: 'center' },
  sectionTitle: { color: colors.text.primary, fontFamily: displayFamily, fontSize: 18, fontWeight: '600' },
  doctorName: { color: colors.text.primary, fontFamily: displayFamily, fontSize: 20, fontWeight: '600' },
  muted: { color: colors.text.secondary, fontSize: 13, lineHeight: 19, textAlign: 'center' },
  description: { color: colors.text.secondary, fontSize: 14, lineHeight: 21, marginVertical: 4 },
  input: { width: '100%', minHeight: 48, paddingHorizontal: 14, borderRadius: colors.radius.small, borderWidth: 1, borderColor: colors.border.primary, color: colors.text.primary, backgroundColor: colors.surface.primary, fontSize: 15 },
  primaryButton: { minHeight: 44, borderRadius: colors.radius.small, backgroundColor: colors.primary[600], alignItems: 'center', justifyContent: 'center', paddingHorizontal: 16 },
  primaryButtonText: { color: colors.text.primaryInverse, fontSize: 14, lineHeight: 20, fontWeight: '700', textAlign: 'center', flexShrink: 1 },
  secondaryButton: { minHeight: 44, borderRadius: colors.radius.small, paddingHorizontal: 16, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.primary[50] },
  secondaryButtonText: { color: colors.primary[700], fontSize: 13, lineHeight: 19, fontWeight: '700', textAlign: 'center', flexShrink: 1 },
  disabledButton: { opacity: 0.45 },
  consentRow: { flexDirection: 'row', alignItems: 'flex-start', gap: 10, marginVertical: 4 },
  consentText: { flex: 1, flexShrink: 1, color: colors.text.secondary, fontSize: 13, lineHeight: 20 },
  textButton: { alignItems: 'center', paddingVertical: 10 },
  textButtonLabel: { color: colors.primary[600], fontSize: 13, fontWeight: '600' },
  errorBox: { padding: 13, borderRadius: 12, backgroundColor: colors.error[50], borderWidth: 1, borderColor: colors.error[200] },
  errorText: { color: colors.error[700], fontSize: 13, lineHeight: 19 },
  loading: { marginVertical: 12 },
  footer: { color: colors.text.tertiary, fontSize: 12, lineHeight: 18, textAlign: 'center', paddingHorizontal: 8 },
});

export default PatientSetupScreen;
