/**
 * Backup Screen
 * Password-protected cloud backups
 */

import React, { useState, useEffect, useCallback } from 'react';
import {
  View, Text, TextInput, FlatList, TouchableOpacity, StyleSheet,
  SafeAreaView, ActivityIndicator, RefreshControl,
} from 'react-native';
import { Alert } from '../utils/alert';
import { MaterialIcons } from '@expo/vector-icons';
import { useAuth } from '../hooks/useAuth';
import { backupService } from '../services/backupService';
import { colors } from '../styles/colors';
import { spacing } from '../styles/spacing';
import { textStyles, buttonStyles, cardStyles } from '../styles/commonStyles';

const formatDate = (iso) => {
  if (!iso) return '';
  try {
    return new Date(iso).toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  } catch (e) {
    return '';
  }
};

const BackupScreen = ({ navigation }) => {
  const { token } = useAuth();
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [restorePassword, setRestorePassword] = useState('');
  const [accountPassword, setAccountPassword] = useState('');
  const [backups, setBackups] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isWorking, setIsWorking] = useState(false);

  const loadAll = useCallback(async () => {
    try {
      setIsLoading(true);
      const listResult = await backupService.list(token);
      if (listResult.success) setBackups(listResult.backups);
      else Alert.alert('Ошибка', listResult.message || 'Не удалось загрузить резервные копии');
    } finally {
      setIsLoading(false);
    }
  }, [token]);

  useEffect(() => {
    loadAll();
  }, [loadAll]);

  const validatePassword = () => {
    if (password.length < 8) {
      Alert.alert('Пароль', 'Пароль должен быть не короче 8 символов');
      return false;
    }
    if (password !== confirmPassword) {
      Alert.alert('Пароль', 'Пароли не совпадают');
      return false;
    }
    return true;
  };

  const handleCreate = async () => {
    if (!validatePassword()) return;
    setIsWorking(true);
    const result = await backupService.create(token, password);
    setIsWorking(false);
    if (!result.success) {
      Alert.alert('Ошибка', result.message);
      return;
    }
    Alert.alert('Готово', 'Зашифрованная копия создана');
    setConfirmPassword('');
    loadAll();
  };

  const handleRestore = (backup) => {
    Alert.alert(
      'Восстановление',
      'Введите пароль от копии для восстановления данных. Текущие данные будут заменены.',
      [
        { text: 'Отмена', style: 'cancel' },
        {
          text: 'Восстановить',
          onPress: async () => {
            if (!restorePassword) {
              Alert.alert('Пароль', 'Введите пароль от копии в поле выше');
              return;
            }
            setIsWorking(true);
            const verify = await backupService.verifyPassword(token, backup.id, restorePassword);
            if (!verify.success || !verify.valid) {
              setIsWorking(false);
              Alert.alert('Ошибка', 'Неверный пароль копии');
              return;
            }
            const result = await backupService.restore(token, backup.id, restorePassword);
            setIsWorking(false);
            if (result.success) {
              Alert.alert('Готово', 'Данные восстановлены');
            } else {
              Alert.alert('Ошибка', result.message);
            }
          },
        },
      ]
    );
  };

  const handleDelete = (backup) => {
    if (!accountPassword) {
      Alert.alert('Пароль аккаунта', 'Введите пароль аккаунта в поле ниже для окончательного удаления копии');
      return;
    }
    Alert.alert('Удалить копию?', 'Файл и запись будут удалены без возможности восстановления.', [
      { text: 'Отмена', style: 'cancel' },
      {
        text: 'Удалить',
        style: 'destructive',
        onPress: async () => {
          setIsWorking(true);
          const result = await backupService.remove(token, backup.id, accountPassword);
          setIsWorking(false);
          if (!result.success) {
            Alert.alert('Ошибка', result.message);
            return;
          }
          setAccountPassword('');
          loadAll();
        },
      },
    ]);
  };

  const renderItem = ({ item }) => (
    <View style={[cardStyles.cardBase, cardStyles.cardElevated, styles.backupItem]}>
      <View style={styles.backupInfo}>
        <Text style={[textStyles.bodySmall, styles.backupName]}>
          Копия от {formatDate(item.createdAt)}
        </Text>
        <Text style={[textStyles.caption, styles.backupMeta]}>
          {item.name || 'Резервная копия'} · {item.status || 'completed'}
        </Text>
      </View>
      <TouchableOpacity style={styles.backupAction} onPress={() => handleRestore(item)}>
        <MaterialIcons name="restore" size={22} color={colors.primary[600]} />
      </TouchableOpacity>
      <TouchableOpacity style={styles.backupAction} onPress={() => handleDelete(item)}>
        <MaterialIcons name="delete-outline" size={22} color={colors.error[500]} />
      </TouchableOpacity>
    </View>
  );

  return (
    <SafeAreaView style={styles.container}>
      <View style={styles.header}>
        <TouchableOpacity onPress={() => navigation.goBack()} style={styles.backButton}>
          <MaterialIcons name="arrow-back" size={24} color={colors.text.primary} />
        </TouchableOpacity>
        <Text style={[textStyles.h4, styles.headerTitle]}>Резервные копии</Text>
      </View>

      {isWorking && (
        <View style={styles.workingRow}>
          <ActivityIndicator size="small" color={colors.primary[600]} />
        </View>
      )}

      {isLoading ? (
        <View style={styles.center}>
          <ActivityIndicator size="large" color={colors.primary[600]} />
        </View>
      ) : (
        <FlatList
          data={backups}
          keyExtractor={(item) => item.id}
          renderItem={renderItem}
          contentContainerStyle={styles.listContent}
          refreshControl={<RefreshControl refreshing={isLoading} onRefresh={loadAll} />}
          ListHeaderComponent={
            <View>
              <View style={[cardStyles.cardBase, cardStyles.cardElevated, styles.card]}>
                <Text style={[textStyles.bodySmall, styles.paragraph]}>
                  Копия шифруется на сервере с помощью AES-256-GCM.
                  Пароль передаётся только по HTTPS, используется для получения
                  ключа и не сохраняется. Без него восстановить данные невозможно.
                </Text>

                <Text style={[textStyles.bodySmall, styles.label]}>Пароль для новой копии</Text>
                <TextInput
                  style={styles.input}
                  placeholder="Минимум 8 символов"
                  placeholderTextColor={colors.text.tertiary}
                  value={password}
                  onChangeText={setPassword}
                  secureTextEntry
                />
                <Text style={[textStyles.bodySmall, styles.label]}>Подтвердите пароль</Text>
                <TextInput
                  style={styles.input}
                  placeholder="Повторите пароль"
                  placeholderTextColor={colors.text.tertiary}
                  value={confirmPassword}
                  onChangeText={setConfirmPassword}
                  secureTextEntry
                />

                <TouchableOpacity
                  style={[buttonStyles.buttonPrimary, buttonStyles.buttonMedium, styles.actionButton]}
                  onPress={handleCreate}
                  disabled={isWorking}
                >
                  <Text style={buttonStyles.buttonPrimaryText}>Создать облачную копию</Text>
                </TouchableOpacity>


              </View>

              <View style={[cardStyles.cardBase, cardStyles.cardElevated, styles.card]}>
                <Text style={[textStyles.caption, styles.switchNote]}>
                  Автоматическое резервное копирование пока не включено. Создавайте копии вручную и периодически проверяйте восстановление.
                </Text>
              </View>

              <Text style={[textStyles.bodySmall, styles.label]}>
                Пароль существующей копии (для восстановления)
              </Text>
              <TextInput
                style={styles.input}
                placeholder="Пароль от копии"
                placeholderTextColor={colors.text.tertiary}
                value={restorePassword}
                onChangeText={setRestorePassword}
                secureTextEntry
              />

              <Text style={[textStyles.bodySmall, styles.label]}>Пароль аккаунта (для окончательного удаления копии)</Text>
              <TextInput
                style={styles.input}
                placeholder="Пароль аккаунта"
                placeholderTextColor={colors.text.tertiary}
                value={accountPassword}
                onChangeText={setAccountPassword}
                secureTextEntry
              />

              <Text style={[textStyles.h5, styles.listTitle]}>Мои копии ({backups.length})</Text>
            </View>
          }
          ListEmptyComponent={
            <View style={styles.center}>
              <MaterialIcons name="cloud-off" size={48} color={colors.text.tertiary} />
              <Text style={[textStyles.bodySmall, styles.emptyText]}>Копий пока нет</Text>
            </View>
          }
        />
      )}
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background.primary },
  center: { alignItems: 'center', justifyContent: 'center', padding: spacing[4] },
  header: {
    flexDirection: 'row', alignItems: 'center',
    paddingHorizontal: spacing[4], paddingTop: spacing[4], paddingBottom: spacing[2],
  },
  backButton: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center', marginRight: spacing[2] },
  headerTitle: { color: colors.text.primary },
  workingRow: { alignItems: 'center', paddingVertical: spacing[1] },
  listContent: { paddingHorizontal: spacing[4], paddingBottom: spacing[8] },
  card: { padding: spacing[4], marginBottom: spacing[3] },
  paragraph: { color: colors.text.secondary, marginBottom: spacing[3], lineHeight: 20 },
  label: { color: colors.text.secondary, marginBottom: spacing[2] },
  input: {
    borderWidth: 1, borderColor: colors.border.primary,
    borderRadius: spacing[2], padding: spacing[3],
    color: colors.text.primary, backgroundColor: colors.surface.primary,
    marginBottom: spacing[3],
  },
  actionButton: { alignItems: 'center' },
  rowButtons: { flexDirection: 'row', flexWrap: 'wrap', gap: spacing[2] },
  halfButton: { flex: 1, alignItems: 'center' },
  switchRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  switchLabel: { color: colors.text.primary, flex: 1, marginRight: spacing[2] },
  switchNote: { color: colors.text.tertiary, marginTop: spacing[2] },
  listTitle: { color: colors.text.primary, marginVertical: spacing[3] },
  backupItem: {
    flexDirection: 'row', alignItems: 'center',
    padding: spacing[3], marginBottom: spacing[2],
  },
  backupInfo: { flex: 1 },
  backupName: { color: colors.text.primary },
  backupMeta: { color: colors.text.tertiary, marginTop: spacing[0.5] },
  backupAction: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center', marginLeft: spacing[1] },
  emptyText: { marginTop: spacing[2], color: colors.text.tertiary },
});

export default BackupScreen;
