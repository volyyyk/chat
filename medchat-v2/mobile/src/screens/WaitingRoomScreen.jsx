/**
 * Виртуальная приёмная (мобильный): пациент встаёт в очередь и отменяет
 * запись; врач/админ видит очередь (сортировка triage на сервере), вызывает
 * пациента и завершает приём.
 */
import React, { useCallback, useEffect, useState } from 'react';
import {
  View, Text, TouchableOpacity, SafeAreaView, ScrollView,
  StyleSheet, ActivityIndicator, RefreshControl,
} from 'react-native';
import { TextInput } from 'react-native-paper';
import { MaterialIcons } from '@expo/vector-icons';
import { useAuth } from '../hooks/useAuth';
import { apiRequest } from '../services/apiRequest';
import { colors } from '../styles/colors';
import { spacing } from '../styles/spacing';
import { textStyles, buttonStyles, cardStyles } from '../styles/commonStyles';

const LEVEL_LABEL = { emergency: 'Экстренно', urgent: 'Срочно', semi_urgent: 'Полу-срочно', routine: 'Планово' };
const STATUS_LABEL = { waiting: 'Ожидает', called: 'Вызван', in_consultation: 'На приёме', completed: 'Завершён', cancelled: 'Отменён' };
const STAFF_ROLES = ['doctor', 'clinic_admin', 'system_admin'];

const WaitingRoomScreen = ({ navigation }) => {
  const { token, user } = useAuth();
  const isStaff = STAFF_ROLES.includes(user?.role);
  const [reason, setReason] = useState('');
  const [myEntry, setMyEntry] = useState(null);
  const [queue, setQueue] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      if (isStaff) {
        const res = await apiRequest(token, 'GET', '/api/waiting-room/queue');
        setQueue((res && res.data && res.data.items) || []);
      } else {
        const res = await apiRequest(token, 'GET', '/api/waiting-room/my');
        setMyEntry((res && res.data) || null);
      }
    } catch (err) {
      setError(err.message || 'Не удалось загрузить очередь');
    } finally {
      setLoading(false);
    }
  }, [token, isStaff]);

  useEffect(() => { load(); }, [load]);

  const join = useCallback(async () => {
    setError('');
    setNotice('');
    if (!reason.trim()) {
      setError('Опишите причину обращения');
      return;
    }
    setBusy(true);
    try {
      const res = await apiRequest(token, 'POST', '/api/waiting-room/join', { reason: reason.trim() });
      setMyEntry((res && res.data) || null);
      setReason('');
      setNotice('Вы в очереди');
    } catch (err) {
      setError(err.message || 'Не удалось встать в очередь');
    } finally {
      setBusy(false);
    }
  }, [token, reason]);

  const changeStatus = useCallback(async (id, status) => {
    setError('');
    try {
      await apiRequest(token, 'PATCH', '/api/waiting-room/' + encodeURIComponent(id) + '/status', { status });
      await load();
    } catch (err) {
      setError(err.message || 'Не удалось обновить статус');
    }
  }, [token, load]);

  const callPatient = useCallback(async (id) => {
    setError('');
    try {
      await apiRequest(token, 'POST', '/api/waiting-room/' + encodeURIComponent(id) + '/call', {});
      await load();
    } catch (err) {
      setError(err.message || 'Не удалось вызвать пациента');
    }
  }, [token, load]);

  const renderEntry = (entry) => {
    const triage = (entry && entry.triage) || {};
    return (
      <View key={entry.id} style={cardStyles.cardBase}>
        <Text style={textStyles.h5}>{entry.reason}</Text>
        <Text style={textStyles.caption}>
          {LEVEL_LABEL[triage.level] || triage.level || ''} · {STATUS_LABEL[entry.status] || entry.status}
        </Text>
        {triage.requiresImmediateCare ? (
          <Text style={styles.alert}>{triage.recommendedAction || 'Требуется немедленная помощь'}</Text>
        ) : null}
        {isStaff ? (
          <View style={styles.actions}>
            {entry.status === 'waiting' ? (
              <TouchableOpacity style={buttonStyles.buttonPrimary} onPress={() => callPatient(entry.id)}>
                <Text style={buttonStyles.buttonPrimaryText}>Вызвать</Text>
              </TouchableOpacity>
            ) : null}
            {['waiting', 'called'].includes(entry.status) ? (
              <TouchableOpacity style={buttonStyles.buttonSecondary} onPress={() => changeStatus(entry.id, 'in_consultation')}>
                <Text style={buttonStyles.buttonSecondaryText}>Начать приём</Text>
              </TouchableOpacity>
            ) : null}
            {entry.status === 'in_consultation' ? (
              <TouchableOpacity style={buttonStyles.buttonSecondary} onPress={() => changeStatus(entry.id, 'completed')}>
                <Text style={buttonStyles.buttonSecondaryText}>Завершить</Text>
              </TouchableOpacity>
            ) : null}
          </View>
        ) : null}
      </View>
    );
  };

  return (
    <SafeAreaView style={styles.container}>
      <View style={styles.header}>
        <TouchableOpacity onPress={() => navigation.goBack()} style={styles.backButton}>
          <MaterialIcons name="arrow-back" size={24} color={colors.text.primary} />
        </TouchableOpacity>
        <Text style={textStyles.h4}>Виртуальная приёмная</Text>
        <View style={{ width: 40 }} />
      </View>
      <ScrollView
        contentContainerStyle={styles.content}
        refreshControl={<RefreshControl refreshing={loading} onRefresh={load} />}
      >
        <Text style={textStyles.caption}>
          Очередь сортируется по жалобам автоматически. При экстренных симптомах звоните 103 или 112.
        </Text>
        {error ? <Text style={styles.error}>{error}</Text> : null}
        {notice ? <Text style={styles.notice}>{notice}</Text> : null}
        {loading ? <ActivityIndicator /> : null}

        {isStaff ? (
          queue.length === 0 ? <Text style={textStyles.caption}>Очередь пуста.</Text> : queue.map(renderEntry)
        ) : (
          <>
            {myEntry ? (
              <>
                {renderEntry(myEntry)}
                {['waiting', 'called'].includes(myEntry.status) ? (
                  <TouchableOpacity style={buttonStyles.buttonSecondary} onPress={() => changeStatus(myEntry.id, 'cancelled')}>
                    <Text style={buttonStyles.buttonSecondaryText}>Отменить запись</Text>
                  </TouchableOpacity>
                ) : null}
              </>
            ) : (
              <View style={cardStyles.cardBase}>
                <Text style={textStyles.h5}>Встать в очередь</Text>
                <TextInput
                  mode="outlined"
                  placeholder="Опишите жалобы: температура 38.5, болит горло 3 дня"
                  value={reason}
                  onChangeText={setReason}
                  multiline
                  numberOfLines={3}
                />
                <TouchableOpacity style={buttonStyles.buttonPrimary} onPress={join} disabled={busy}>
                  {busy ? <ActivityIndicator color={colors.text.primaryInverse} /> : <Text style={buttonStyles.buttonPrimaryText}>Встать в очередь</Text>}
                </TouchableOpacity>
              </View>
            )}
          </>
        )}
      </ScrollView>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background.primary },
  header: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingHorizontal: spacing[4], paddingVertical: spacing[3],
  },
  backButton: { width: 40, height: 40, alignItems: 'center', justifyContent: 'center' },
  content: { padding: spacing[4], gap: spacing[3] },
  actions: { flexDirection: 'row', gap: spacing[2], marginTop: spacing[2] },
  alert: { ...textStyles.caption, color: colors.error[500], marginTop: spacing[1] },
  error: { ...textStyles.caption, color: colors.error[500] },
  notice: { ...textStyles.caption, color: colors.primary[600] },
});

export default WaitingRoomScreen;
