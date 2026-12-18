/**
 * Patient Files Screen (doctor view)
 * Files attached to the patient card, sortable by time and name
 */

import React, { useState, useEffect, useCallback } from 'react';
import {
  View, Text, FlatList, TouchableOpacity, StyleSheet, SafeAreaView,
  ActivityIndicator, RefreshControl,
} from 'react-native';
import { Alert } from '../utils/alert';
import { MaterialIcons } from '@expo/vector-icons';
import * as DocumentPicker from 'expo-document-picker';
import * as Sharing from 'expo-sharing';
import { useAuth } from '../hooks/useAuth';
import { useChat } from '../hooks/useChat';
import { existingDurableUri, saveFetchedFile } from '../services/incomingFiles';
import { fetchAndDecryptFile } from '../services/e2eCryptoService';
import { downloadMcf2File } from '../services/mcf2Transport';
import { apiRequest } from '../services/apiRequest';
import { fileService } from '../services/fileService';
import { colors } from '../styles/colors';
import { spacing } from '../styles/spacing';
import { textStyles, buttonStyles, cardStyles } from '../styles/commonStyles';

const formatSize = (bytes) => {
  if (!bytes && bytes !== 0) return '';
  if (bytes < 1024) return bytes + ' Б';
  if (bytes < 1024 * 1024) return (bytes / 1024).toFixed(1) + ' КБ';
  return (bytes / 1024 / 1024).toFixed(1) + ' МБ';
};

const formatDate = (iso) => {
  if (!iso) return '';
  try {
    const d = new Date(iso);
    return d.toLocaleString('ru-RU', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit' });
  } catch (e) {
    return '';
  }
};

const PatientFilesScreen = ({ navigation, route }) => {
  const { chatId, patientId, patientName } = route.params || {};
  const { token, user } = useAuth();
  const { sendFile, messages } = useChat(chatId);
  const [files, setFiles] = useState([]);
  const [isLoading, setIsLoading] = useState(true);
  const [isUploading, setIsUploading] = useState(false);
  const [sortBy, setSortBy] = useState('time'); // 'time' | 'name'
  const [error, setError] = useState(null);

  const loadFiles = useCallback(async () => {
    try {
      setIsLoading(true);
      setError(null);
      const params = chatId ? { chatId } : {};
      const result = await fileService.list(token, params);
      if (!result.success) throw new Error(result.message);
      setFiles(result.files || []);
    } catch (err) {
      setError(err.message);
    } finally {
      setIsLoading(false);
    }
  }, [token, chatId]);

  useEffect(() => {
    loadFiles();
  }, [loadFiles]);

  const getDisplayName = (file) => {
    const linkedMessage = messages.find(
      (message) => message.file && message.file.id === file.id && (message.fileKey || message.mcf2Key)
    );
    return linkedMessage?.content || file.originalFilename || file.originalName || file.name || 'Файл';
  };

  const sortedFiles = () => {
    const copy = [...files];
    if (sortBy === 'name') {
      copy.sort((a, b) => getDisplayName(a).localeCompare(getDisplayName(b), 'ru'));
    } else {
      copy.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
    }
    return copy;
  };

  const handleSort = () => {
    setSortBy(sortBy === 'time' ? 'name' : 'time');
  };

  const handlePickFile = async () => {
    try {
      if (!chatId) {
        Alert.alert('Нужен защищённый чат', 'Чтобы передать медицинский файл, откройте файлы из защищённого чата пациента.');
        return;
      }
      const result = await DocumentPicker.getDocumentAsync({ copyToCacheDirectory: true });
      if (result.canceled || !result.assets?.[0]) return;
      const asset = result.assets[0];

      Alert.alert(
        'Отправить файл',
        'Файл будет зашифрован на устройстве и доступен участникам защищённого чата. Срок хранения — 3 дня. Продолжить?',
        [
          { text: 'Отмена', style: 'cancel' },
          {
            text: 'Отправить',
            onPress: async () => {
              setIsUploading(true);
              try {
                const sent = await sendFile({
                  uri: asset.uri,
                  name: asset.name || 'file',
                  type: asset.mimeType || 'application/octet-stream',
                  size: asset.size || 0,
                }, {
                  type: 'doctor_upload',
                  category: 'document',
                  visibility: 'shared',
                  autoDelete: true,
                  deleteAfterDays: 3,
                });
                if (!sent) {
                  Alert.alert('Ошибка', 'Не удалось отправить файл. Проверьте E2E-ключи участников чата и повторите попытку.');
                  return;
                }
                await loadFiles();
              } finally {
                setIsUploading(false);
              }
            },
          },
        ]
      );
    } catch (err) {
      setIsUploading(false);
      Alert.alert('Ошибка', err.message);
    }
  };

  const shareLocalFile = async (localUri) => {
    if (await Sharing.isAvailableAsync()) {
      await Sharing.shareAsync(localUri);
    } else {
      Alert.alert('Готово', 'Файл расшифрован и сохранён в хранилище приложения');
    }
  };

  const handleDownload = async (file) => {
    try {
      const linkedMessage = messages.find(
        (message) => message.file && message.file.id === file.id && (message.fileKey || message.mcf2Key)
      );
      if (!linkedMessage || (!linkedMessage.fileKey && !linkedMessage.mcf2Key)) {
        throw new Error('Не найден ключ E2E. Убедитесь, что сообщение с файлом загружено и доступно на этом устройстве.');
      }
      const target = linkedMessage.file || file;

      // Долговременная копия в каталоге приложения: из кэша делиться файлом
      // нельзя — ОС вправе очистить его в любой момент.
      const saved = await existingDurableUri({ item: linkedMessage, file: target });
      if (saved) {
        await shareLocalFile(saved);
        return;
      }

      const remoteUrl = target.url || target.uri || fileService.getDownloadUrl(file.id);
      // Шифротекст скачивается с Bearer-заголовком: токен в URL не попадает.
      let payload;
      if (linkedMessage.mcf2Key) {
        const downloaded = await downloadMcf2File({ token, fileId: target.id || file.id, key: linkedMessage.mcf2Key });
        payload = downloaded && downloaded.bytes;
      } else {
        payload = await fetchAndDecryptFile(remoteUrl, linkedMessage.fileKey, { Authorization: 'Bearer ' + token });
      }
      if (!payload) throw new Error('Файл не удалось расшифровать: данные повреждены или ключ недоступен.');

      const localUri = await saveFetchedFile({
        item: linkedMessage,
        file: target,
        userId: user && user.id,
        request: (path, body) => apiRequest(token, 'POST', path, body),
        bytes: payload,
      });
      if (!localUri) throw new Error('Файл не удалось сохранить в хранилище приложения.');

      await shareLocalFile(localUri);
    } catch (err) {
      Alert.alert('Ошибка', err.message || 'Не удалось скачать и расшифровать файл');
    }
  };

  const handleDelete = (file) => {
    Alert.alert('Удалить файл?', (file.originalName || file.name || '') + ' будет удален безвозвратно.', [
      { text: 'Отмена', style: 'cancel' },
      {
        text: 'Удалить',
        style: 'destructive',
        onPress: async () => {
          const result = await fileService.remove(token, file.id);
          if (!result.success) {
            Alert.alert('Ошибка', result.message);
            return;
          }
          loadFiles();
        },
      },
    ]);
  };

  const renderFile = ({ item }) => (
    <View style={[cardStyles.cardBase, cardStyles.cardElevated, styles.fileCard]}>
      <MaterialIcons name="description" size={28} color={colors.primary[600]} />
      <View style={styles.fileInfo}>
        <Text style={[textStyles.bodySmall, styles.fileName]} numberOfLines={1}>
          {getDisplayName(item)}
        </Text>
        <Text style={[textStyles.caption, styles.fileMeta]}>
          {formatSize(item.size)} · {formatDate(item.createdAt)}
        </Text>
      </View>
      <TouchableOpacity style={styles.fileAction} onPress={() => handleDownload(item)}>
        <MaterialIcons name="download" size={22} color={colors.text.secondary} />
      </TouchableOpacity>
      <TouchableOpacity style={styles.fileAction} onPress={() => handleDelete(item)}>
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
        <View style={styles.headerText}>
          <Text style={[textStyles.h5, styles.headerTitle]} numberOfLines={1}>
            {patientName || 'Файлы пациента'}
          </Text>
          <Text style={[textStyles.caption, styles.headerSubtitle]}>Файлы и информация</Text>
        </View>
      </View>

      <View style={styles.toolbar}>
        <TouchableOpacity style={styles.sortButton} onPress={handleSort}>
          <MaterialIcons name="sort" size={20} color={colors.primary[600]} />
          <Text style={styles.sortText}>
            Сортировка: {sortBy === 'time' ? 'по времени' : 'по названию'}
          </Text>
        </TouchableOpacity>
        <Text style={[textStyles.caption, styles.countText]}>Всего: {files.length}</Text>
      </View>

      {isUploading && (
        <View style={styles.uploadingRow}>
          <ActivityIndicator size="small" color={colors.primary[600]} />
          <Text style={[textStyles.caption, styles.uploadingText]}>Загрузка файла...</Text>
        </View>
      )}

      {isLoading ? (
        <View style={styles.center}>
          <ActivityIndicator size="large" color={colors.primary[600]} />
        </View>
      ) : error ? (
        <View style={styles.center}>
          <MaterialIcons name="error" size={48} color={colors.error[500]} />
          <Text style={[textStyles.bodySmall, styles.errorText]}>{error}</Text>
        </View>
      ) : (
        <FlatList
          data={sortedFiles()}
          keyExtractor={(item) => item.id}
          renderItem={renderFile}
          contentContainerStyle={styles.listContent}
          refreshControl={<RefreshControl refreshing={isLoading} onRefresh={loadFiles} />}
          ListEmptyComponent={
            <View style={styles.center}>
              <MaterialIcons name="folder-open" size={48} color={colors.text.tertiary} />
              <Text style={[textStyles.bodySmall, styles.emptyText]}>Файлов пока нет</Text>
            </View>
          }
        />
      )}

      <TouchableOpacity
        style={[buttonStyles.buttonPrimary, buttonStyles.buttonMedium, styles.uploadButton]}
        onPress={handlePickFile}
        disabled={isUploading}
      >
        <Text style={buttonStyles.buttonPrimaryText}>Загрузить новый файл</Text>
      </TouchableOpacity>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: { flex: 1, backgroundColor: colors.background.primary },
  center: { flex: 1, alignItems: 'center', justifyContent: 'center', padding: spacing[4] },
  header: {
    flexDirection: 'row', alignItems: 'center',
    paddingHorizontal: spacing[4], paddingTop: spacing[4], paddingBottom: spacing[2],
  },
  backButton: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center', marginRight: spacing[2] },
  headerText: { flex: 1 },
  headerTitle: { color: colors.text.primary },
  headerSubtitle: { color: colors.text.tertiary },
  toolbar: {
    flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between',
    paddingHorizontal: spacing[4], marginBottom: spacing[2],
  },
  sortButton: { minHeight: 44, flexDirection: 'row', alignItems: 'center', paddingHorizontal: spacing[2] },
  sortText: { marginLeft: spacing[1], color: colors.primary[600], fontSize: 13 },
  countText: { color: colors.text.tertiary },
  uploadingRow: {
    flexDirection: 'row', alignItems: 'center',
    paddingHorizontal: spacing[4], paddingVertical: spacing[1],
  },
  uploadingText: { marginLeft: spacing[2], color: colors.text.secondary },
  listContent: { paddingHorizontal: spacing[4], paddingBottom: spacing[6] },
  fileCard: {
    flexDirection: 'row', alignItems: 'center',
    padding: spacing[3], marginBottom: spacing[2],
  },
  fileInfo: { flex: 1, marginLeft: spacing[3], marginRight: spacing[2] },
  fileName: { color: colors.text.primary },
  fileMeta: { color: colors.text.tertiary, marginTop: spacing[0.5] },
  fileAction: { width: 44, height: 44, alignItems: 'center', justifyContent: 'center', marginLeft: spacing[1] },
  uploadButton: {
    margin: spacing[4], alignItems: 'center',
  },
  errorText: { marginTop: spacing[2], color: colors.text.secondary, textAlign: 'center' },
  emptyText: { marginTop: spacing[2], color: colors.text.tertiary },
});

export default PatientFilesScreen;
