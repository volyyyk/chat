import React, { useCallback, useEffect, useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, SafeAreaView, ScrollView, Share } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { MaterialIcons } from '@expo/vector-icons';
import { colors } from '../styles/colors';
import { spacing } from '../styles/spacing';
import { textStyles, buttonStyles, cardStyles } from '../styles/commonStyles';
import { clearDiagnostics, formatDiagnostics, readDiagnostics } from '../services/diagnosticsLogger';
import { Alert } from '../utils/alert';

const DiagnosticsScreen = ({ navigation }) => {
  const [entries, setEntries] = useState([]);
  const [busy, setBusy] = useState(false);

  const refresh = useCallback(async () => {
    setEntries(await readDiagnostics());
  }, []);

  useEffect(() => { refresh(); }, [refresh]);

  const copyLogs = async () => {
    setBusy(true);
    try {
      const report = await formatDiagnostics();
      await Clipboard.setStringAsync(report);
      Alert.alert('Готово', 'Диагностический отчёт скопирован. Его можно вставить в сообщение.');
    } catch (error) {
      try {
        await Share.share({ message: await formatDiagnostics(), title: 'MedChat diagnostics' });
      } catch (shareError) {
        Alert.alert('Ошибка', 'Не удалось скопировать или открыть отправку отчёта.');
      }
    } finally {
      setBusy(false);
    }
  };

  const shareLogs = async () => {
    try {
      await Share.share({ message: await formatDiagnostics(), title: 'MedChat diagnostics' });
    } catch (error) {
      Alert.alert('Ошибка', 'Не удалось открыть отправку отчёта.');
    }
  };

  const clearLogs = () => {
    Alert.alert('Очистить журнал?', 'Будут удалены только диагностические записи.', [
      { text: 'Отмена', style: 'cancel' },
      { text: 'Очистить', style: 'destructive', onPress: async () => {
        await clearDiagnostics();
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
        <Text style={[textStyles.h3, styles.title]}>Диагностика</Text>
      </View>
      <View style={styles.intro}>
        <MaterialIcons name="bug-report" size={28} color={colors.primary[600]} />
        <Text style={[textStyles.bodySmall, styles.description]}>
          Временный журнал помогает найти ошибки входа, сети и шифрования. Пароли,
          токены, приватные ключи и содержимое сообщений не записываются.
        </Text>
      </View>
      <View style={styles.actions}>
        <TouchableOpacity style={[buttonStyles.buttonPrimary, styles.action]} onPress={copyLogs} disabled={busy}>
          <MaterialIcons name="content-copy" size={18} color={colors.text.primaryInverse} />
          <Text style={buttonStyles.buttonPrimaryText}>{busy ? 'Подготовка…' : 'Скопировать журнал'}</Text>
        </TouchableOpacity>
        <TouchableOpacity style={[buttonStyles.buttonSecondary, styles.action]} onPress={shareLogs}>
          <MaterialIcons name="share" size={18} color={colors.primary[700]} />
          <Text style={styles.secondaryText}>Поделиться</Text>
        </TouchableOpacity>
      </View>
      <View style={styles.listHeader}>
        <Text style={[textStyles.h5, styles.count]}>События: {entries.length}</Text>
        <TouchableOpacity onPress={clearLogs} style={styles.clearButton}><Text style={styles.clear}>Очистить</Text></TouchableOpacity>
      </View>
      <ScrollView contentContainerStyle={styles.list}>
        {entries.slice().reverse().map((entry, index) => (
          <View key={entry.at + index} style={[cardStyles.cardBase, styles.entry]}>
            <Text style={styles.event}>{entry.event}</Text>
            <Text style={styles.meta}>{entry.at}</Text>
            <Text style={styles.meta}>{Object.entries(entry).filter(([key]) => key !== 'at' && key !== 'event').map(([key, value]) => key + ': ' + value).join(' · ')}</Text>
          </View>
        ))}
        {!entries.length && <Text style={styles.empty}>Пока нет записей. Повтори действие, на котором возникает ошибка.</Text>}
      </ScrollView>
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
  actions: { padding: spacing[4], gap: spacing[2] },
  action: { flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: spacing[2] },
  secondaryText: { color: colors.primary[700], fontWeight: '600' },
  listHeader: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', paddingHorizontal: spacing[4], paddingVertical: spacing[2] },
  count: { color: colors.text.primary },
  clearButton: { minHeight: 44, alignSelf: 'flex-start', justifyContent: 'center', paddingHorizontal: spacing[2] },
  clear: { color: colors.error[600], fontWeight: '600' },
  list: { paddingHorizontal: spacing[4], paddingBottom: spacing[6], gap: spacing[2] },
  entry: { padding: spacing[3] },
  event: { color: colors.text.primary, fontWeight: '600' },
  meta: { color: colors.text.tertiary, fontSize: 11, marginTop: spacing[1] },
  empty: { color: colors.text.secondary, textAlign: 'center', padding: spacing[6] },
});
export default DiagnosticsScreen;
