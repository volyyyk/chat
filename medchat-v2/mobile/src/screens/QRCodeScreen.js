/**
 * Server-issued patient invitation for the Expo reference client.
 * The QR image and link come from POST /api/chats/invites; never encode
 * doctorId/clinicId JSON locally.
 */
import React, { useCallback, useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  SafeAreaView,
  ScrollView,
  Share,
  StyleSheet,
  Text,
  TouchableOpacity,
  View,
} from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { MaterialIcons } from '@expo/vector-icons';
import { useAuth } from '../hooks/useAuth';
import config from '../config/config';
import { colors } from '../styles/colors';
import { spacing } from '../styles/spacing';
import { logDiagnostic } from '../services/diagnosticsLogger';

const QRCodeScreen = ({ navigation }) => {
  const { user, token } = useAuth();
  const [invite, setInvite] = useState(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');

  const createInvite = useCallback(async () => {
    if (!token) {
      setError('Сессия истекла. Войдите в аккаунт врача повторно.');
      return;
    }
    setBusy(true);
    setError('');
    setNotice('');
    try {
      const response = await fetch(config.API_BASE_URL + '/api/chats/invites', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer ' + token,
          Accept: 'application/json',
        },
        body: JSON.stringify({ expiresInDays: 7 }),
      });
      const data = await response.json().catch(() => ({}));
      if (!response.ok || !data.inviteUrl || !data.qrImage) {
        throw new Error(data.message || data.error || 'Сервер не вернул QR-приглашение');
      }
      setInvite(data);
      logDiagnostic('doctor_invite_created', {
        phase: 'create-invite',
        status: response.status,
        userRole: user?.role,
      });
    } catch (err) {
      setError(err.message || 'Не удалось создать приглашение');
      logDiagnostic('doctor_invite_create_failed', {
        phase: 'create-invite',
        reason: err.message || 'unknown',
      });
    } finally {
      setBusy(false);
    }
  }, [token, user?.role]);

  useEffect(() => {
    createInvite();
  }, [createInvite]);

  const handleCopy = async () => {
    if (!invite?.inviteUrl) return;
    try {
      await Clipboard.setStringAsync(invite.inviteUrl);
      setNotice('Ссылка скопирована');
    } catch (err) {
      setError('Не удалось скопировать ссылку');
    }
  };

  const handleShare = async () => {
    if (!invite?.inviteUrl) return;
    try {
      await Share.share({
        title: 'Приглашение в MedChat',
        message: 'Приглашение в защищённый чат MedChat:\n' + invite.inviteUrl,
      });
    } catch (err) {
      setError('Не удалось поделиться приглашением');
    }
  };

  const doctorName = invite?.doctor?.fullName ||
    [user?.lastName, user?.firstName].filter(Boolean).join(' ') || 'Врач MedChat';
  const clinicName = invite?.doctor?.clinic?.name || user?.clinic?.name || 'Клиника';

  return (
    <SafeAreaView style={styles.safe}>
      <ScrollView contentContainerStyle={styles.content}>
        <View style={styles.header}>
          <TouchableOpacity onPress={() => navigation.goBack()} style={styles.backButton}>
            <MaterialIcons name="arrow-back" size={23} color={colors.text.primary} />
          </TouchableOpacity>
          <View style={styles.headerCopy}>
            <Text style={styles.title}>Пригласить пациента</Text>
            <Text style={styles.subtitle}>Одноразовая ссылка с подтверждением согласия</Text>
          </View>
        </View>

        <View style={styles.doctorCard}>
          <View style={styles.avatar}>
            <MaterialIcons name="medical-services" size={25} color={colors.primary[600]} />
          </View>
          <View style={styles.doctorDetails}>
            <Text style={styles.doctorName}>{doctorName}</Text>
            <Text style={styles.muted}>{user?.specialty?.name || 'Специальность не указана'}</Text>
            <Text style={styles.muted}>{clinicName}</Text>
          </View>
        </View>

        <View style={styles.qrCard}>
          {busy && !invite ? (
            <View style={styles.loading}>
              <ActivityIndicator size="large" color={colors.primary[600]} />
              <Text style={styles.muted}>Создаём приглашение…</Text>
            </View>
          ) : invite?.qrImage ? (
            <>
              <Image source={{ uri: invite.qrImage }} style={styles.qrImage} resizeMode="contain" />
              <Text style={styles.qrTitle}>Покажите QR-код пациенту</Text>
              <Text style={styles.muted}>Пациент может отсканировать его камерой телефона или открыть ссылку вручную.</Text>
              <View style={styles.linkBox}>
                <Text selectable style={styles.linkText}>{invite.inviteUrl}</Text>
              </View>
              <Text style={styles.expiry}>
                Действует до {new Date(invite.expiresAt).toLocaleString('ru-RU')}
              </Text>
            </>
          ) : (
            <View style={styles.loading}>
              <MaterialIcons name="qr-code-2" size={42} color={colors.text.tertiary} />
              <Text style={styles.muted}>QR-код пока не создан</Text>
            </View>
          )}
        </View>

        {!!error && <View style={styles.errorBox}><Text style={styles.errorText}>{error}</Text></View>}
        {!!notice && <Text style={styles.notice}>{notice}</Text>}

        <View style={styles.actions}>
          <TouchableOpacity
            style={[styles.secondaryButton, !invite && styles.disabled]}
            disabled={!invite}
            onPress={handleCopy}
          >
            <MaterialIcons name="content-copy" size={19} color={colors.primary[700]} />
            <Text style={styles.secondaryText}>Скопировать ссылку</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.primaryButton, !invite && styles.disabled]}
            disabled={!invite}
            onPress={handleShare}
          >
            <MaterialIcons name="share" size={19} color={colors.text.primaryInverse} />
            <Text style={styles.primaryText}>Поделиться</Text>
          </TouchableOpacity>
        </View>

        <TouchableOpacity style={styles.refreshButton} disabled={busy} onPress={createInvite}>
          <MaterialIcons name="refresh" size={18} color={colors.text.secondary} />
          <Text style={styles.refreshText}>{busy ? 'Создаём…' : 'Обновить QR-код'}</Text>
        </TouchableOpacity>

        <View style={styles.infoBox}>
          <MaterialIcons name="info-outline" size={19} color={colors.text.tertiary} />
          <Text style={styles.infoText}>
            Обновление отзывает предыдущую ссылку. Показывайте пациенту только последний QR-код.
            После согласия устройство пациента зарегистрирует ключ шифрования.
          </Text>
        </View>
      </ScrollView>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  safe: { flex: 1, backgroundColor: colors.background.primary },
  content: { padding: spacing[4], paddingBottom: spacing[8], gap: spacing[4] },
  header: { flexDirection: 'row', alignItems: 'center', gap: spacing[3] },
  backButton: { width: 44, height: 44, borderRadius: 14, backgroundColor: colors.surface.primary, borderWidth: 1, borderColor: colors.border.primary, alignItems: 'center', justifyContent: 'center' },
  headerCopy: { flex: 1 },
  title: { color: colors.text.primary, fontSize: 23, lineHeight: 29, fontWeight: '700', letterSpacing: -0.5, flexShrink: 1 },
  subtitle: { color: colors.text.secondary, fontSize: 13, lineHeight: 19, marginTop: 3 },
  doctorCard: { flexDirection: 'row', alignItems: 'center', gap: 13, padding: 17, backgroundColor: colors.surface.primary, borderRadius: 19, borderWidth: 1, borderColor: colors.border.primary },
  avatar: { width: 48, height: 48, borderRadius: 15, backgroundColor: colors.primary[50], alignItems: 'center', justifyContent: 'center' },
  doctorDetails: { flex: 1, gap: 2 },
  doctorName: { color: colors.text.primary, fontSize: 16, fontWeight: '700' },
  muted: { color: colors.text.secondary, fontSize: 13, lineHeight: 19, textAlign: 'center' },
  qrCard: { alignItems: 'center', padding: 20, gap: 12, backgroundColor: colors.surface.primary, borderRadius: 22, borderWidth: 1, borderColor: colors.border.primary },
  qrImage: { width: '100%', maxWidth: 250, aspectRatio: 1, backgroundColor: colors.surface.primary },
  qrTitle: { color: colors.text.primary, fontSize: 17, fontWeight: '700' },
  linkBox: { width: '100%', padding: 12, borderRadius: 12, backgroundColor: colors.background.secondary },
  linkText: { color: colors.primary[700], fontSize: 12, lineHeight: 18 },
  expiry: { color: colors.text.tertiary, fontSize: 12 },
  loading: { minHeight: 230, alignItems: 'center', justifyContent: 'center', gap: 12 },
  actions: { flexDirection: 'row', gap: 10 },
  secondaryButton: { flex: 1, minHeight: 48, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 7, borderRadius: 13, backgroundColor: colors.primary[50] },
  secondaryText: { color: colors.primary[700], fontSize: 13, lineHeight: 18, fontWeight: '700', textAlign: 'center', flexShrink: 1 },
  primaryButton: { flex: 1, minHeight: 48, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 7, borderRadius: 13, backgroundColor: colors.primary[600] },
  primaryText: { color: colors.text.primaryInverse, fontSize: 13, lineHeight: 18, fontWeight: '700', textAlign: 'center', flexShrink: 1 },
  disabled: { opacity: 0.45 },
  refreshButton: { minHeight: 44, flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 7 },
  refreshText: { color: colors.text.secondary, fontSize: 13, fontWeight: '600' },
  infoBox: { flexDirection: 'row', alignItems: 'flex-start', gap: 9, padding: 14, borderRadius: 14, backgroundColor: colors.surface.secondary },
  infoText: { flex: 1, color: colors.text.secondary, fontSize: 12, lineHeight: 18 },
  errorBox: { padding: 13, borderRadius: 12, backgroundColor: colors.error[50], borderWidth: 1, borderColor: colors.error[200] },
  errorText: { color: colors.error[700], fontSize: 13 },
  notice: { color: colors.success[700], fontSize: 13, textAlign: 'center' },
});

export default QRCodeScreen;
