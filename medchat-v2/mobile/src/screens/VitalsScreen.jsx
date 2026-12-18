/**
 * Показатели здоровья (мобильный): список последних измерений, ручной ввод
 * и удаление. Контракт: GET/POST/DELETE /api/vitals, GET /api/vitals/summary.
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

const TYPES = [
  ['heart_rate', 'Пульс'],
  ['blood_pressure', 'Давление'],
  ['oxygen_saturation', 'Сатурация'],
  ['temperature', 'Температура'],
  ['glucose', 'Глюкоза'],
  ['weight', 'Вес'],
];

const FLAG_LABEL = { normal: 'Норма', low: 'Низко', high: 'Высоко', critical: 'Критично' };
const typeLabel = (type) => (TYPES.find(([t]) => t === type) || [type, type])[1];

const VitalsScreen = ({ navigation }) => {
  const { token } = useAuth();
  const [items, setItems] = useState([]);
  const [summary, setSummary] = useState(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [type, setType] = useState('heart_rate');
  const [value, setValue] = useState('');
  const [secondary, setSecondary] = useState('');
  const [busy, setBusy] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError('');
    try {
      const [list, sum] = await Promise.all([
        apiRequest(token, 'GET', '/api/vitals?limit=50'),
        apiRequest(token, 'GET', '/api/vitals/summary'),
      ]);
      const listData = list && list.data;
      setItems(Array.isArray(listData) ? listData : (listData && listData.items) || []);
      setSummary((sum && sum.data) || null);
    } catch (err) {
      setError(err.message || 'Не удалось загрузить показатели');
    } finally {
      setLoading(false);
    }
  }, [token]);

  useEffect(() => { load(); }, [load]);

  const addVital = useCallback(async () => {
    setError('');
    setNotice('');
    const numeric = Number(String(value).replace(',', '.'));
    if (!Number.isFinite(numeric) || numeric <= 0) {
      setError('Введите числовое значение');
      return;
    }
    setBusy(true);
    try {
      const body = { type, value: numeric };
      if (type === 'blood_pressure') body.secondaryValue = Number(String(secondary).replace(',', '.'));
      await apiRequest(token, 'POST', '/api/vitals', body);
      setValue('');
      setSecondary('');
      setNotice('Показатель сохранён');
      await load();
    } catch (err) {
      setError(err.message || 'Не удалось сохранить показатель');
    } finally {
      setBusy(false);
    }
  }, [token, type, value, secondary, load]);

  const removeVital = useCallback(async (id) => {
    setError('');
    try {
      await apiRequest(token, 'DELETE', '/api/vitals/' + encodeURIComponent(id));
      await load();
    } catch (err) {
      setError(err.message || 'Не удалось удалить показатель');
    }
  }, [token, load]);

  return (
    <SafeAreaView style={styles.container}>
      <View style={styles.header}>
        <TouchableOpacity onPress={() => navigation.goBack()} style={styles.backButton}>
          <MaterialIcons name="arrow-back" size={24} color={colors.text.primary} />
        </TouchableOpacity>
        <Text style={textStyles.h4}>Показатели здоровья</Text>
        <View style={{ width: 40 }} />
      </View>
      <ScrollView
        contentContainerStyle={styles.content}
        refreshControl={<RefreshControl refreshing={loading} onRefresh={load} />}
      >
        {error ? <Text style={styles.error}>{error}</Text> : null}
        {notice ? <Text style={styles.notice}>{notice}</Text> : null}
        {summary && (summary.latest || []).length > 0 ? (
          <View style={cardStyles.cardBase}>
            <Text style={styles.sectionTitle}>Последние значения</Text>
            {(summary.latest || []).map((v) => (
              <Text key={v.type} style={textStyles.body}>
                {typeLabel(v.type)}: {v.value}
                {v.secondaryValue != null ? ' / ' + v.secondaryValue : ''} {v.unit || ''}
                {' — '}{FLAG_LABEL[v.flag] || v.flag || ''}
              </Text>
            ))}
          </View>
        ) : null}

        <View style={cardStyles.cardBase}>
          <Text style={styles.sectionTitle}>Добавить показатель</Text>
          <View style={styles.chips}>
            {TYPES.map(([key, label]) => (
              <TouchableOpacity
                key={key}
                style={[styles.chip, type === key && styles.chipActive]}
                onPress={() => setType(key)}
              >
                <Text style={type === key ? styles.chipTextActive : styles.chipText}>{label}</Text>
              </TouchableOpacity>
            ))}
          </View>
          <TextInput
            mode="outlined"
            style={styles.input}
            placeholder="Значение"
            keyboardType="decimal-pad"
            value={value}
            onChangeText={setValue}
          />
          {type === 'blood_pressure' ? (
            <TextInput
              mode="outlined"
              style={styles.input}
              placeholder="Диастолическое"
              keyboardType="number-pad"
              value={secondary}
              onChangeText={setSecondary}
            />
          ) : null}
          <TouchableOpacity style={buttonStyles.buttonPrimary} onPress={addVital} disabled={busy}>
            {busy ? <ActivityIndicator color={colors.text.primaryInverse} /> : <Text style={buttonStyles.buttonPrimaryText}>Сохранить</Text>}
          </TouchableOpacity>
        </View>

        <View style={cardStyles.cardBase}>
          <Text style={styles.sectionTitle}>История</Text>
          {loading && items.length === 0 ? <ActivityIndicator /> : null}
          {!loading && items.length === 0 ? <Text style={textStyles.caption}>Показателей пока нет.</Text> : null}
          {items.map((v) => (
            <View key={v.id} style={styles.itemRow}>
              <Text style={textStyles.body}>
                {typeLabel(v.type)}: {v.value}
                {v.secondaryValue != null ? ' / ' + v.secondaryValue : ''} {v.unit || ''}
                {' · '}{FLAG_LABEL[v.flag] || v.flag || '—'}
              </Text>
              <TouchableOpacity onPress={() => removeVital(v.id)} accessibilityLabel="Удалить показатель">
                <MaterialIcons name="delete-outline" size={22} color={colors.error[500]} />
              </TouchableOpacity>
            </View>
          ))}
        </View>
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
  sectionTitle: { ...textStyles.h5, marginBottom: spacing[2] },
  chips: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing[2], marginBottom: spacing[2] },
  chip: { paddingHorizontal: spacing[3], paddingVertical: spacing[1], borderRadius: 16, borderWidth: 1, borderColor: colors.border.secondary },
  chipActive: { backgroundColor: colors.primary[600], borderColor: colors.primary[600] },
  chipText: { ...textStyles.caption },
  chipTextActive: { ...textStyles.caption, color: colors.text.primaryInverse },
  input: { marginBottom: spacing[2] },
  itemRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingVertical: spacing[1] },
  error: { ...textStyles.caption, color: colors.error[500] },
  notice: { ...textStyles.caption, color: colors.primary[600] },
});

export default VitalsScreen;
