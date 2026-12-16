import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  View, Text, TouchableOpacity, StyleSheet, SafeAreaView, ScrollView, Share, Modal,
} from 'react-native';
import * as Clipboard from 'expo-clipboard';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { MaterialIcons } from '@expo/vector-icons';
import { colors } from '../styles/colors';
import { spacing } from '../styles/spacing';
import { textStyles, buttonStyles, cardStyles } from '../styles/commonStyles';
import { auditEvents, getTraceLog, summarize } from '../services/trace';
import { getTraceSync, startTraceSync } from '../services/traceSync';
import { Alert } from '../utils/alert';

const MODE_STORAGE_KEY = 'loomed.trace.mode';

const DiagnosticsScreen = ({ navigation }) => {
  const log = getTraceLog();
  const [events, setEvents] = useState([]);
  const [mode, setMode] = useState('simple');
  const [pendingReport, setPendingReport] = useState(null);
  const [busy, setBusy] = useState(false);
  const [syncStatus, setSyncStatus] = useState(() => getTraceSync().status());
  const [syncing, setSyncing] = useState(false);
  const [serverEvents, setServerEvents] = useState([]);
  const [serverCursor, setServerCursor] = useState(null);
  const [serverLoading, setServerLoading] = useState(false);
  const [serverError, setServerError] = useState('');
  const [pendingServerReport, setPendingServerReport] = useState(null);

  const refresh = useCallback(async () => {
    await log.ensureLoaded();
    setEvents(log.list({ limit: 500 }).slice().reverse());
    try {
      const saved = await AsyncStorage.getItem(MODE_STORAGE_KEY);
      if (saved === 'simple' || saved === 'detailed') setMode(saved);
    } catch {
      /* режим по умолчанию — простой */
    }
  }, [log]);

  useEffect(() => { refresh(); }, [refresh]);

  useEffect(() => {
    const sync = startTraceSync({ log });
    sync.init().then(() => {
      setSyncStatus(sync.status());
      if (sync.pending().length) sync.flush().catch(() => {});
    }).catch(() => {});
    const unsubscribe = sync.subscribe(setSyncStatus);
    return unsubscribe;
  }, [log]);

  const syncNow = async () => {
    setSyncing(true);
    try {
      const sync = getTraceSync();
      const status = await sync.flush({ force: true });
      setSyncStatus(status);
      await refresh();
      if (status.lastStatus === 'auth_required') {
        Alert.alert('Нужен вход', 'Очередь сохранена на устройстве и уйдёт после входа в аккаунт.');
      } else if (status.pending > 0) {
        Alert.alert('Очередь сохранена', `Будут отправлены позже: ${status.pending}.`);
      } else {
        Alert.alert('Готово', 'Разрешённые события Trace отправлены на сервер.');
      }
    } catch (error) {
      Alert.alert('Нет связи', 'Очередь сохранена на устройстве.');
    } finally {
      setSyncing(false);
    }
  };

  const loadServerEvents = async (cursor = null) => {
    setServerLoading(true);
    setServerError('');
    try {
      const data = await getTraceSync().listServer({ limit: 50, cursor: cursor || undefined });
      const items = Array.isArray(data.events) ? data.events : [];
      setServerEvents((prev) => (cursor ? [...prev, ...items] : items));
      setServerCursor(data.nextCursor || null);
    } catch (error) {
      setServerError(error && error.status ? `Сервер отклонил запрос (HTTP ${error.status}).` : 'Нет связи с сервером. Очередь не затронута.');
    } finally {
      setServerLoading(false);
    }
  };

  const prepareServerReport = () => {
    if (!serverEvents.length) return;
    setPendingServerReport({
      content: JSON.stringify({
        generatedAt: new Date().toISOString(),
        source: 'server-trace',
        eventCount: serverEvents.length,
        events: serverEvents,
      }, null, 2),
      check: `Событий вашего аккаунта: ${serverEvents.length}. Только разрешённые поля: без текста сообщений, файлов, медицинских данных и секретов.`,
    });
  };

  const shareServerReport = async () => {
    const content = pendingServerReport && pendingServerReport.content;
    if (!content) return;
    setPendingServerReport(null);
    try {
      await Share.share({ message: content, title: 'Loomed server Trace' });
    } catch (error) {
      try {
        await Clipboard.setStringAsync(content);
        Alert.alert('Готово', 'Отчёт скопирован в буфер обмена.');
      } catch (copyError) {
        Alert.alert('Ошибка', 'Не удалось открыть отправку отчёта.');
      }
    }
  };

  const checks = useMemo(() => auditEvents(log.events), [events, log]);
  const stats = useMemo(() => summarize(log.events), [events, log]);

  const switchMode = async (next) => {
    setMode(next);
    try {
      await AsyncStorage.setItem(MODE_STORAGE_KEY, next);
    } catch {
      /* выбор режима не критичен для работы приложения */
    }
  };

  const prepareReport = async () => {
    setBusy(true);
    try {
      await log.ensureLoaded();
      const content = log.report({ format: mode === 'detailed' ? 'json' : 'text' });
      setPendingReport({
        content,
        check: checks.length
          ? `Найдено несоответствий: ${checks.length}. Проверьте раздел «Проверка» перед отправкой.`
          : 'Несоответствий ACK, доставки, удаления и сохранения не найдено.',
      });
    } catch (error) {
      Alert.alert('Ошибка', 'Не удалось подготовить отчёт Trace.');
    } finally {
      setBusy(false);
    }
  };

  const sharePrepared = async () => {
    const content = pendingReport && pendingReport.content;
    if (!content) return;
    setPendingReport(null);
    try {
      await Share.share({ message: content, title: 'Loomed Trace' });
    } catch (error) {
      try {
        await Clipboard.setStringAsync(content);
        Alert.alert('Готово', 'Отчёт скопирован в буфер обмена.');
      } catch (copyError) {
        Alert.alert('Ошибка', 'Не удалось открыть отправку отчёта.');
      }
    }
  };

  const clearLogs = () => {
    Alert.alert('Очистить журнал?', 'Будут удалены только диагностические записи Trace.', [
      { text: 'Отмена', style: 'cancel' },
      { text: 'Очистить', style: 'destructive', onPress: async () => {
        await log.clear();
        await refresh();
      } },
    ]);
  };

  return (
    <SafeAreaView style={styles.container}>
      <View style={styles.header}>
        <TouchableOpacity onPress={() => navigation.goBack()} style={styles.backButton}>
          <MaterialIcons name="arrow-back" size={24} color={colors.text.primary} />
        </TouchableOpacity>
        <Text style={[textStyles.h3, styles.title]}>Диагностика и Trace</Text>
      </View>
      <View style={styles.intro}>
        <MaterialIcons name="bug-report" size={28} color={colors.primary[600]} />
        <Text style={[textStyles.bodySmall, styles.description]}>
          Локальный журнал событий чата, файлов, сопряжения, переноса и API.
          Содержимое сообщений, пароли, токены и приватные ключи не записываются;
          хранятся последние 500 событий.
        </Text>
      </View>
      <View style={styles.modeRow}>
        {['simple', 'detailed'].map((value) => (
          <TouchableOpacity
            key={value}
            onPress={() => switchMode(value)}
            accessibilityRole="button"
            accessibilityState={{ selected: mode === value }}
            style={[styles.modeButton, mode === value && styles.modeButtonActive]}
          >
            <Text style={[styles.modeText, mode === value && styles.modeTextActive]}>
              {value === 'simple' ? 'Простой' : 'Подробный'}
            </Text>
          </TouchableOpacity>
        ))}
      </View>
      <View style={styles.summary}>
        <Text style={[textStyles.bodySmall, styles.summaryText]}>
          Событий: {stats.total} · ошибок: {stats.errors} · предупреждений: {stats.warnings}
        </Text>
        <Text style={[textStyles.bodySmall, checks.length ? styles.checkWarn : styles.checkOk]}>
          {checks.length
            ? `Несоответствий: ${checks.length} — ${checks[0].detail}`
            : 'Несоответствий ACK, доставки, удаления и сохранения нет'}
        </Text>
      </View>
      <View style={styles.syncPanel}>
        <Text style={[textStyles.bodySmall, styles.syncTitle]}>Серверный Trace</Text>
        <Text style={[textStyles.bodySmall, styles.syncStatus]}>
          В очереди: {syncStatus.pending} · отправлено: {syncStatus.sentTotal}
          {syncStatus.lastStatus === 'offline' ? ' · нет сети' : ''}
          {syncStatus.lastStatus === 'auth_required' ? ' · нужен вход' : ''}
          {syncStatus.lastError ? ` · ${syncStatus.lastError}` : ''}
        </Text>
        {serverError ? <Text style={[textStyles.bodySmall, styles.checkWarn]}>{serverError}</Text> : null}
        <View style={styles.syncButtons}>
          <TouchableOpacity style={[buttonStyles.buttonPrimary, styles.syncButton]} onPress={syncNow} disabled={syncing}>
            <Text style={buttonStyles.buttonPrimaryText}>{syncing ? 'Отправка…' : 'Синхронизировать'}</Text>
          </TouchableOpacity>
          <TouchableOpacity style={[buttonStyles.buttonSecondary, styles.syncButton]} onPress={() => loadServerEvents(null)} disabled={serverLoading}>
            <Text style={styles.secondaryText}>{serverLoading ? 'Загрузка…' : 'Серверные события'}</Text>
          </TouchableOpacity>
        </View>
        {serverEvents.length > 0 ? (
          <TouchableOpacity style={[buttonStyles.buttonSecondary, styles.syncButton]} onPress={prepareServerReport}>
            <Text style={styles.secondaryText}>Экспорт серверных событий ({serverEvents.length})</Text>
          </TouchableOpacity>
        ) : null}
        {serverCursor ? (
          <TouchableOpacity style={styles.clearButton} onPress={() => loadServerEvents(serverCursor)} disabled={serverLoading}>
            <Text style={styles.secondaryText}>Показать ещё</Text>
          </TouchableOpacity>
        ) : null}
        {serverEvents.slice(0, 10).map((entry, index) => (
          <Text key={entry.eventId || `${entry.traceId}-${index}`} style={styles.meta}>
            {entry.eventType} · {entry.result || '—'} · {entry.traceId}
            {entry.expiresAt ? ` · до ${entry.expiresAt}` : ''}
          </Text>
        ))}
      </View>
      <View style={styles.actions}>
        <TouchableOpacity style={[buttonStyles.buttonPrimary, styles.action]} onPress={prepareReport} disabled={busy}>
          <MaterialIcons name="description" size={18} color={colors.text.primaryInverse} />
          <Text style={buttonStyles.buttonPrimaryText}>{busy ? 'Подготовка…' : 'Просмотреть отчёт'}</Text>
        </TouchableOpacity>
        <TouchableOpacity onPress={clearLogs} style={styles.clearButton}>
          <Text style={styles.clear}>Очистить журнал</Text>
        </TouchableOpacity>
      </View>
      <ScrollView contentContainerStyle={styles.list}>
        {events.map((entry, index) => (
          <View key={entry.timestamp + index} style={[cardStyles.cardBase, styles.entry]}>
            <Text style={styles.event}>{entry.eventType} · {entry.result || '—'}</Text>
            {mode === 'detailed' ? (
              <Text style={styles.meta}>
                {entry.timestamp} · {entry.component || '-'} · trace={entry.traceId}
                {entry.errorCode ? ` · code=${entry.errorCode}` : ''}
                {entry.durationMs !== undefined ? ` · ${entry.durationMs}ms` : ''}
              </Text>
            ) : (
              <Text style={styles.meta}>{entry.timestamp} · trace={entry.traceId}</Text>
            )}
          </View>
        ))}
        {!events.length && <Text style={styles.empty}>Пока нет записей. Повтори действие, на котором возникает ошибка.</Text>}
      </ScrollView>
      <Modal visible={Boolean(pendingReport)} transparent animationType="fade" onRequestClose={() => setPendingReport(null)}>
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={[textStyles.h5, styles.modalTitle]}>Проверьте отчёт перед отправкой</Text>
            <Text style={[textStyles.bodySmall, styles.modalCheck]}>{pendingReport && pendingReport.check}</Text>
            <ScrollView style={styles.preview}>
              <Text style={styles.previewText}>{pendingReport ? pendingReport.content : ''}</Text>
            </ScrollView>
            <View style={styles.modalActions}>
              <TouchableOpacity style={[buttonStyles.buttonSecondary, styles.modalButton]} onPress={() => setPendingReport(null)}>
                <Text style={styles.secondaryText}>Отмена</Text>
              </TouchableOpacity>
              <TouchableOpacity style={[buttonStyles.buttonPrimary, styles.modalButton]} onPress={sharePrepared}>
                <Text style={buttonStyles.buttonPrimaryText}>Отправить отчёт</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>
      <Modal visible={Boolean(pendingServerReport)} transparent animationType="fade" onRequestClose={() => setPendingServerReport(null)}>
        <View style={styles.modalBackdrop}>
          <View style={styles.modalCard}>
            <Text style={[textStyles.h5, styles.modalTitle]}>Подтвердите экспорт серверного Trace</Text>
            <Text style={[textStyles.bodySmall, styles.modalCheck]}>{pendingServerReport && pendingServerReport.check}</Text>
            <ScrollView style={styles.preview}>
              <Text style={styles.previewText}>{pendingServerReport ? pendingServerReport.content : ''}</Text>
            </ScrollView>
            <View style={styles.modalActions}>
              <TouchableOpacity style={[buttonStyles.buttonSecondary, styles.modalButton]} onPress={() => setPendingServerReport(null)}>
                <Text style={styles.secondaryText}>Отмена</Text>
              </TouchableOpacity>
              <TouchableOpacity style={[buttonStyles.buttonPrimary, styles.modalButton]} onPress={shareServerReport}>
                <Text style={buttonStyles.buttonPrimaryText}>Подтвердить и отправить</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background.primary },
  header: { flexDirection: 'row', alignItems: 'center', padding: spacing[4] },
  backButton: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center', marginRight: spacing[2] },
  title: { color: colors.text.primary },
  intro: { flexDirection: 'row', alignItems: 'center', gap: spacing[3], marginHorizontal: spacing[4], padding: spacing[3], backgroundColor: colors.surface.primary, borderRadius: spacing[3] },
  description: { flex: 1, color: colors.text.secondary },
  modeRow: { flexDirection: 'row', gap: spacing[2], paddingHorizontal: spacing[4], paddingTop: spacing[4] },
  modeButton: { flex: 1, minHeight: 44, alignItems: 'center', justifyContent: 'center', borderRadius: spacing[2], borderWidth: 1, borderColor: colors.border.primary },
  modeButtonActive: { backgroundColor: colors.primary[600], borderColor: colors.primary[600] },
  modeText: { color: colors.text.secondary, fontWeight: '600' },
  modeTextActive: { color: colors.text.primaryInverse },
  summary: { paddingHorizontal: spacing[4], paddingTop: spacing[3], gap: spacing[1] },
  summaryText: { color: colors.text.secondary },
  checkOk: { color: colors.primary[700] },
  checkWarn: { color: colors.error[600] },
  syncPanel: { margin: spacing[4], marginBottom: 0, padding: spacing[3], gap: spacing[2], backgroundColor: colors.surface.primary, borderRadius: spacing[3] },
  syncTitle: { color: colors.text.primary, fontWeight: '700' },
  syncStatus: { color: colors.text.secondary },
  syncButtons: { flexDirection: 'row', gap: spacing[2] },
  syncButton: { flex: 1, minHeight: 44, alignItems: 'center', justifyContent: 'center', paddingHorizontal: spacing[2] },
  actions: { padding: spacing[4], gap: spacing[2] },
  action: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: spacing[2] },
  clearButton: { minHeight: 44, alignItems: 'center', justifyContent: 'center' },
  clear: { color: colors.error[600], fontWeight: '600' },
  secondaryText: { color: colors.primary[700], fontWeight: '600' },
  list: { paddingHorizontal: spacing[4], paddingBottom: spacing[6], gap: spacing[2] },
  entry: { padding: spacing[3] },
  event: { color: colors.text.primary, fontWeight: '600' },
  meta: { color: colors.text.tertiary, fontSize: 11, marginTop: spacing[1] },
  empty: { color: colors.text.secondary, textAlign: 'center', padding: spacing[6] },
  modalBackdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.5)', justifyContent: 'center', padding: spacing[4] },
  modalCard: { backgroundColor: colors.surface.primary, borderRadius: spacing[3], padding: spacing[4], maxHeight: '80%' },
  modalTitle: { color: colors.text.primary, marginBottom: spacing[2] },
  modalCheck: { color: colors.text.secondary, marginBottom: spacing[2] },
  preview: { maxHeight: 220, backgroundColor: colors.background.primary, borderRadius: spacing[2], padding: spacing[2] },
  previewText: { color: colors.text.secondary, fontSize: 11, fontFamily: 'monospace' },
  modalActions: { flexDirection: 'row', gap: spacing[2], marginTop: spacing[3] },
  modalButton: { flex: 1, minHeight: 44, alignItems: 'center', justifyContent: 'center' },
});

export default DiagnosticsScreen;
