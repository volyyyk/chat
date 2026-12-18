/**
 * MedChat Mobile App - Chat Screen
 * Main chat interface for messaging
 */

import React, { useState, useEffect, useRef, useCallback } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, SafeAreaView, FlatList, TextInput, KeyboardAvoidingView, Platform, ActivityIndicator, Modal, Pressable } from 'react-native';
import { Alert } from '../utils/alert';
import { MaterialIcons, MaterialCommunityIcons } from '@expo/vector-icons';
import { useChat } from '../hooks/useChat';
import { useAuth } from '../hooks/useAuth';
import { database } from '../services/database';
import { colors } from '../styles/colors';
import { spacing } from '../styles/spacing';
import { textStyles, buttonStyles, chatStyles } from '../styles/commonStyles';
import { formatMessageTime, formatFileSize, formatDoctorInfo, formatFileRetentionWarning } from '../utils/formatters';
import { parsePatientIdentifier, isFileExpired } from '../utils/helpers';
import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system/legacy';
import * as Sharing from 'expo-sharing';
import * as ImagePicker from 'expo-image-picker';
import { AudioModule, RecordingPresets, setAudioModeAsync, useAudioPlayer, useAudioPlayerStatus, useAudioRecorder } from 'expo-audio';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { paymentService } from '../services/paymentService';
import { getChatKeys, chatFingerprint } from '../services/e2eCryptoService';
import { apiRequest } from '../services/apiRequest';
import { ensureDeliveredFile } from '../services/incomingFiles';
import { highlightTriggers } from '../services/triggerHighlight';
import { statusLabel } from '../services/messageStatus';
import { chatService } from '../services/chatService';

// Honest marker for Double Ratchet payloads (этап 7 ROADMAP_NATIVE):
// desktop- и iOS-клиенты при включённом тумблере кладут ratchet-wire внутрь
// E2E-конверта как JSON {"t":"r1","k":keyId,"w":wire}. RN-клиент ratchet-
// сессию не держит (склейка — desktop/iOS), поэтому вместо сырого JSON
// показываем честную плашку; обычные тексты не задеты.
const RATCHET_BADGE = '🔒 Сообщение Double Ratchet — расшифровка в клиентах с ratchet-склейкой (desktop/iOS)';
const isRatchetPayload = (text) => {
  if (typeof text !== 'string' || text.indexOf('"t"') === -1) return false;
  try {
    const parsed = JSON.parse(text);
    return !!(parsed && parsed.t === 'r1' && typeof parsed.k === 'string' && typeof parsed.w === 'string');
  } catch (e) {
    return false;
  }
};

const createCallId = () => {
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  return 'call_' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
};

const createGroupCallId = () => {
  const bytes = new Uint8Array(8);
  globalThis.crypto.getRandomValues(bytes);
  return 'gcall_' + Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
};

const ChatScreen = ({ navigation, route }) => {
  const { chatId } = route.params || {};
  const { user, token } = useAuth();
  const {
    messages,
    isLoading,
    error,
    hasMore,
    isSending,
    convenientTime,
    doctorInfo,
    patientInfo,
    isGroupChat,
    files,
    isTyping,
    messagesEndRef,
    loadMoreMessages,
    sendMessage,
    sendFile,
    deleteForBoth,
    messageStatuses,
    loadChatInfo,
    loadFiles,
    markMessagesAsRead,
    setTypingStatus,
    clearError,
    mlsStatus,
    mlsNotice,
  } = useChat(chatId);

  const [newMessage, setNewMessage] = useState('');
  const [highlightedIds, setHighlightedIds] = useState(() => new Set());
  const [showEmojiPicker, setShowEmojiPicker] = useState(false);
  const [showFileMenu, setShowFileMenu] = useState(false);
  const [selectedFile, setSelectedFile] = useState(null);
  const [isUploading, setIsUploading] = useState(false);
  const [showDoctorInfo, setShowDoctorInfo] = useState(false);
  const [showFiles, setShowFiles] = useState(false);
  // E2E safety number of the chat (null while loading or non-E2E chat).
  const [chatSafetyNumber, setChatSafetyNumber] = useState(null);
  const [incomingCall, setIncomingCall] = useState(null);
  const [incomingGroupCall, setIncomingGroupCall] = useState(null);
  const callSocketRef = useRef(null);
  const groupCallActiveRef = useRef(false);

  const peerUser = user?.role === 'patient' ? doctorInfo : patientInfo;
  const peerId = peerUser?.userId || null;
  const peerName = user?.role === 'patient'
    ? (doctorInfo?.fullName || 'Врач')
    : (patientInfo?.fullName || 'Пациент');
  const canCall = !isGroupChat && Boolean(peerId);

  // Voice message state
  const [isRecording, setIsRecording] = useState(false);
  const [recording, setRecording] = useState(false);
  const [recordingSeconds, setRecordingSeconds] = useState(0);
  const [playingId, setPlayingId] = useState(null);
  const audioRecorder = useAudioRecorder(RecordingPresets.HIGH_QUALITY);
  const audioPlayer = useAudioPlayer(null);
  const audioPlayerStatus = useAudioPlayerStatus(audioPlayer);
  const recordingTimerRef = useRef(null);

  const flatListRef = useRef(null);

  useEffect(() => {
    if (!audioPlayerStatus.playing && audioPlayerStatus.duration > 0 && audioPlayerStatus.currentTime >= audioPlayerStatus.duration) {
      setPlayingId(null);
    }
  }, [audioPlayerStatus.playing, audioPlayerStatus.duration, audioPlayerStatus.currentTime]);

  useEffect(() => () => {
    clearInterval(recordingTimerRef.current);
    audioPlayer.pause();
  }, [audioPlayer]);

  // Load chat info
  useEffect(() => {
    if (chatId) {
      loadChatInfo();
      loadFiles();
      markMessagesAsRead();
    }
  }, [chatId, loadChatInfo, loadFiles, markMessagesAsRead]);

  // Входящие 1:1 звонки приходят по сокету чата (сигналинг call:signal).
  useEffect(() => {
    if (!chatId || !token) return undefined;
    let cancelled = false;
    const onSignal = (msg) => {
      if (!msg || msg.kind !== 'invite') return;
      if (String(msg.chatId) !== String(chatId)) return;
      if (String(msg.from) === String(user?.id)) return;
      if (cancelled) return;
      setIncomingCall((prev) => {
        if (prev) {
          // Уже есть входящий/активный звонок — вежливо отклоняем новый.
          callSocketRef.current?.emit('call:signal', {
            chatId, callId: msg.callId, to: msg.from, kind: 'decline', payload: {},
          }, () => {});
          return prev;
        }
        return {
          chatId,
          callId: msg.callId,
          from: msg.from,
          video: Boolean(msg.payload && msg.payload.video),
          sdp: msg.payload && msg.payload.sdp,
          pub: msg.payload && msg.payload.pub,
          e2ee: msg.payload && msg.payload.e2ee,
        };
      });
    };
    // Групповые звонки: любой участник группы объявляет себя через group_join — показываем плашку.
    const onGroupSignal = (msg) => {
      if (!msg || msg.kind !== 'group_join') return;
      if (String(msg.chatId) !== String(chatId)) return;
      if (String(msg.from) === String(user?.id)) return;
      if (cancelled || groupCallActiveRef.current) return;
      const remoteCallId = String(msg.callId || '');
      if (!remoteCallId) return;
      setIncomingGroupCall((prev) => {
        if (prev) return prev;
        return {
          chatId,
          callId: remoteCallId,
          from: String(msg.from),
          video: Boolean(msg.payload && msg.payload.video),
        };
      });
    };
    chatService.on('call:signal', onSignal);
    chatService.on('call:group', onGroupSignal);
    chatService.connectWebSocket(token).then((socket) => {
      if (!cancelled) callSocketRef.current = socket;
    }).catch(() => {});
    return () => {
      cancelled = true;
      chatService.off('call:signal', onSignal);
      chatService.off('call:group', onGroupSignal);
    };
  }, [chatId, token, user?.id]);

  useEffect(() => {
    if (!navigation || typeof navigation.addListener !== 'function') return undefined;
    return navigation.addListener('focus', () => {
      groupCallActiveRef.current = false;
      setIncomingGroupCall(null);
    });
  }, [navigation]);

  const startCall = useCallback((withVideo) => {
    if (!canCall || !peerId) return;
    setIncomingCall(null);
    navigation.navigate('Call', {
      mode: 'outgoing',
      chatId,
      callId: createCallId(),
      peerId,
      peerName,
      video: Boolean(withVideo),
    });
  }, [canCall, peerId, peerName, chatId, navigation]);

  const acceptIncomingCall = useCallback(() => {
    if (!incomingCall) return;
    const invite = incomingCall;
    setIncomingCall(null);
    navigation.navigate('Call', {
      mode: 'incoming',
      chatId,
      callId: invite.callId,
      peerId: invite.from,
      peerName,
      video: invite.video,
      invite: { sdp: invite.sdp, pub: invite.pub, video: invite.video, e2ee: invite.e2ee },
    });
  }, [incomingCall, chatId, peerName, navigation]);

  const declineIncomingCall = useCallback(() => {
    if (!incomingCall) return;
    callSocketRef.current?.emit('call:signal', {
      chatId,
      callId: incomingCall.callId,
      to: incomingCall.from,
      kind: 'decline',
      payload: {},
    }, () => {});
    setIncomingCall(null);
  }, [incomingCall, chatId]);

  const groupCallTitle = patientInfo?.login || doctorInfo?.fullName || 'Групповой чат';

  const startGroupCall = useCallback(() => {
    if (!isGroupChat) return;
    setIncomingGroupCall(null);
    groupCallActiveRef.current = true;
    navigation.navigate('GroupCall', {
      chatId,
      callId: createGroupCallId(),
      name: groupCallTitle,
      video: false,
    });
  }, [isGroupChat, chatId, groupCallTitle, navigation]);

  const joinIncomingGroupCall = useCallback(() => {
    if (!incomingGroupCall) return;
    const target = incomingGroupCall;
    setIncomingGroupCall(null);
    groupCallActiveRef.current = true;
    navigation.navigate('GroupCall', {
      chatId,
      callId: target.callId,
      name: groupCallTitle,
      video: false,
    });
  }, [incomingGroupCall, chatId, groupCallTitle, navigation]);

  // E2E safety number (fingerprint of the chat's active key set, этап 7
  // ROADMAP_NATIVE): best-effort - an aid for out-of-band verification,
  // never blocks the chat.
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const token = await AsyncStorage.getItem('authToken');
        if (!token || !chatId) return;
        const keys = await getChatKeys(token, chatId);
        const fp = chatFingerprint(keys);
        if (!cancelled) setChatSafetyNumber(fp);
      } catch (e) {
        // best-effort: without the fingerprint the chat still works
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [chatId]);

  // Mark messages as read when screen is focused
  useEffect(() => {
    const unsubscribe = navigation.addListener('focus', () => {
      if (chatId) {
        markMessagesAsRead();
      }
    });

    return unsubscribe;
  }, [navigation, chatId, markMessagesAsRead]);

  // Scroll to bottom when messages change
  useEffect(() => {
    if (messages.length > 0 && flatListRef.current) {
      setTimeout(() => {
        flatListRef.current.scrollToEnd({ animated: true });
      }, 100);
    }
  }, [messages]);

  // Handle typing status
  const handleMessageChange = useCallback((text) => {
    setNewMessage(text);
    setTypingStatus(text.length > 0);
  }, [setTypingStatus]);

  // Send message (with paid-message check for patients)
  const handleSendMessage = useCallback(async () => {
    if (!newMessage.trim() || isSending) return;

    const message = newMessage.trim();
    setNewMessage('');
    setShowEmojiPicker(false);

    // Patients: check the free period before sending
    if (user?.role === 'patient') {
      try {
        const token = await AsyncStorage.getItem('authToken');
        const check = await paymentService.checkFree(token, chatId);
        if (check.success && check.isFree === false) {
          // Free period is over: redirect to payment screen,
          // the pending message is sent after successful payment
          navigation.navigate('Payment', { chatId, pendingMessage: message });
          return;
        }
      } catch (err) {
        // Fail-open: if the check service is unavailable, send anyway
        console.warn('checkFree failed, sending anyway:', err.message);
      }
    }

    try {
      await sendMessage(message);
    } catch (err) {
      console.error('Error sending message:', err);
    }
  }, [newMessage, isSending, sendMessage, user, chatId, navigation]);

  // Start voice recording
  const startVoiceRecording = useCallback(async () => {
    try {
      const permission = await AudioModule.requestRecordingPermissionsAsync();
      if (!permission.granted) {
        Alert.alert('Ошибка', 'Нет разрешения на микрофон');
        return;
      }

      await setAudioModeAsync({
        allowsRecording: true,
        playsInSilentMode: true,
      });

      await audioRecorder.prepareToRecordAsync();
      audioRecorder.record();
      setRecording(true);
      setIsRecording(true);
      setRecordingSeconds(0);
      recordingTimerRef.current = setInterval(() => {
        setRecordingSeconds((s) => s + 1);
      }, 1000);
    } catch (err) {
      console.error('Error starting recording:', err);
      Alert.alert('Ошибка', 'Не удалось начать запись');
    }
  }, [audioRecorder]);

  // Stop voice recording and send the voice message
  const stopVoiceRecording = useCallback(async (send) => {
    if (!recording) return;

    clearInterval(recordingTimerRef.current);
    setIsRecording(false);

    try {
      await audioRecorder.stop();
      const uri = audioRecorder.uri;
      setRecording(false);

      if (!send || !uri) return;

      const info = await FileSystem.getInfoAsync(uri);
      const voiceFile = {
        uri,
        name: `voice_${Date.now()}.m4a`,
        type: 'audio/m4a',
        size: info.exists ? info.size : 0,
      };

      setIsUploading(true);
      await sendFile(voiceFile);
    } catch (err) {
      console.error('Error sending voice message:', err);
      Alert.alert('Ошибка', 'Не удалось отправить голосовое сообщение');
    } finally {
      await setAudioModeAsync({ allowsRecording: false, playsInSilentMode: true }).catch(() => {});
      setRecording(false);
      setIsRecording(false);
      setIsUploading(false);
    }
  }, [recording, audioRecorder, sendFile]);

  // Resolve a message file to a LOCAL file:// URI.
  // Файл сохраняется в долговременный каталог приложения, и только после этого
  // уходит ack на релей; кэш получением не считается.
  const resolveLocalFileUri = useCallback(async (item) => {
    const file = item && item.file;
    if (!file) return null;
    const token = await AsyncStorage.getItem('authToken');
    return ensureDeliveredFile({
      item,
      file,
      token,
      userId: user && user.id,
      request: (path, body) => apiRequest(token, 'POST', path, body),
    });
  }, [user]);

  // Open / share a document message (E2E or legacy)
  const handleDownloadFile = useCallback(async (item) => {
    try {
      const uri = await resolveLocalFileUri(item);
      if (!uri) {
        Alert.alert('Ошибка', 'Не удалось получить файл');
        return;
      }
      const mime = String(
        item.fileMimeType || item.file?.type || item.file?.mimeType || 'application/octet-stream'
      );
      if (await Sharing.isAvailableAsync()) {
        await Sharing.shareAsync(uri, {
          mimeType: mime,
          dialogTitle: item.content || 'Файл',
        });
      } else {
        Alert.alert('Файл сохранён', 'Файл сохранён в хранилище приложения');
      }
    } catch (err) {
      console.error('Error opening file:', err);
      Alert.alert('Ошибка', 'Не удалось открыть файл');
    }
  }, [resolveLocalFileUri]);

  // Play / stop a voice message (E2E audio is decrypted to a local URI first)
  const togglePlayVoice = useCallback(async (item) => {
    const file = item && item.file;
    if (!file) return;
    try {
      const fileKey = file.id || file.name;
      if (playingId === fileKey) {
        audioPlayer.pause();
        setPlayingId(null);
        return;
      }

      const uri = await resolveLocalFileUri(item);
      if (!uri) {
        Alert.alert('Ошибка', 'Не удалось расшифровать аудио');
        return;
      }

      audioPlayer.replace(uri);
      audioPlayer.play();
      setPlayingId(fileKey);
    } catch (err) {
      console.error('Error playing voice message:', err);
      Alert.alert('Ошибка', 'Не удалось воспроизвести сообщение');
    }
  }, [audioPlayer, playingId, resolveLocalFileUri]);

  // Pick file
  const pickFile = useCallback(async (type = 'document') => {
    try {
      let result;

      if (type === 'image') {
        const { status } = await ImagePicker.requestMediaLibraryPermissionsAsync();
        if (status !== 'granted') {
          Alert.alert('Ошибка', 'Нет разрешения на доступ к фото');
          return;
        }

        result = await ImagePicker.launchImageLibraryAsync({
          mediaTypes: ['images'],
          allowsMultipleSelection: false,
          quality: 0.8,
        });

        if (result.canceled) return;

        result = {
          uri: result.assets[0].uri,
          name: result.assets[0].fileName || `image_${Date.now()}.jpg`,
          type: result.assets[0].type || 'image/jpeg',
          size: result.assets[0].fileSize || 0,
        };
      } else {
        result = await DocumentPicker.getDocumentAsync({
          type: ['application/pdf', 'text/plain', 'image/*'],
          copyToCacheDirectory: true,
        });

        if (result.canceled) return;

        result = {
          uri: result.assets[0].uri,
          name: result.assets[0].name,
          type: result.assets[0].mimeType,
          size: result.assets[0].size,
        };
      }

      setSelectedFile(result);
      setShowFileMenu(false);

      // Ask for confirmation before sending
      Alert.alert(
        'Отправить файл?',
        `Файл: ${result.name}\nРазмер: ${formatFileSize(result.size)}`,
        [
          { text: 'Отмена', style: 'cancel' },
          {
            text: 'Отправить',
            onPress: async () => {
              setIsUploading(true);
              try {
                await sendFile(result);
                setSelectedFile(null);
              } catch (err) {
                Alert.alert('Ошибка', 'Не удалось отправить файл');
              } finally {
                setIsUploading(false);
              }
            },
          },
        ]
      );
    } catch (err) {
      console.error('Error picking file:', err);
      Alert.alert('Ошибка', 'Не удалось выбрать файл');
    }
  }, [sendFile]);

  // Render message bubble
  const renderMessageContent = useCallback(({ item }) => {
    const isPatient = user?.role === 'patient';
    const isMyMessage = isPatient 
      ? item.sender === 'patient' 
      : item.sender === 'doctor';

    // Determine message style based on sender
    const bubbleStyle = isMyMessage
      ? [chatStyles.messageBubble, chatStyles.messageBubblePatient]
      : [chatStyles.messageBubble, chatStyles.messageBubbleDoctor];

    const textStyle = isMyMessage
      ? [chatStyles.messageText, chatStyles.messageTextPatient]
      : [chatStyles.messageText, chatStyles.messageTextDoctor];

    // E2E file messages hide the real MIME type from the server (the wire
    // file is always application/octet-stream); the original type rides
    // inside the encrypted envelope as item.fileMimeType.
    const rawFileType = String(item.fileMimeType || item.file?.type || item.file?.mimeType || '');

    // Handle file messages (audio is handled by the voice branch below)
    if (item.file && rawFileType.indexOf('audio') !== 0) {
      // For E2E files the server-side file name is 'payload.bin'; the real
      // name was decrypted from the envelope into item.content.
      const shownName = item.isEncrypted && item.content ? item.content : item.file.name || 'Файл';
      return (
        <View style={bubbleStyle}>
          <View style={styles.fileMessage}>
            <MaterialIcons
              name="insert-drive-file"
              size={24}
              color={isMyMessage ? colors.text.primaryInverse : colors.primary[600]}
            />
            <View style={styles.fileInfo}>
              <Text style={textStyle} numberOfLines={1}>
                {shownName}
              </Text>
              <Text style={[textStyle, styles.fileSize]}>
                {formatFileSize(item.file.size || 0)}
              </Text>
            </View>
            <TouchableOpacity
              style={styles.downloadButton}
              onPress={() => handleDownloadFile(item)}
            >
              <MaterialIcons
                name="download"
                size={20}
                color={isMyMessage ? colors.text.primaryInverse : colors.primary[600]}
              />
            </TouchableOpacity>
          </View>
          <Text style={[chatStyles.messageTime, isMyMessage && styles.myMessageTime]}>
            {formatMessageTime(item.createdAt)}
          </Text>
        </View>
      );
    }

    // Handle voice messages (E2E voice keeps the original audio/* type in
    // item.fileMimeType, decrypted from the envelope)
    if (item.file && rawFileType.indexOf('audio') === 0) {
      const isPlaying = playingId === (item.file.id || item.file.name);
      return (
        <View style={bubbleStyle}>
          <TouchableOpacity
            style={styles.voiceMessage}
            onPress={() => togglePlayVoice(item)}
          >
            <MaterialIcons
              name={isPlaying ? 'pause' : 'play-arrow'}
              size={28}
              color={isMyMessage ? colors.text.primaryInverse : colors.primary[600]}
            />
            <View style={styles.voiceInfo}>
              <Text style={textStyle}>Голосовое сообщение</Text>
              <Text style={[textStyle, styles.fileSize]}>
                {formatMessageTime(item.createdAt)}
              </Text>
            </View>
          </TouchableOpacity>
          <View style={styles.messageFooter}>
            <Text style={[chatStyles.messageTime, isMyMessage && styles.myMessageTime]}>
              {formatMessageTime(item.createdAt)}
            </Text>
          </View>
        </View>
      );
    }

    // Handle system messages
    if (item.sender === 'system') {
      return (
        <View style={[chatStyles.messageBubble, chatStyles.messageBubbleSystem]}>
          <Text style={[chatStyles.messageText, chatStyles.messageTextSystem]}>
            {item.content}
          </Text>
          <Text style={[chatStyles.messageTime, styles.systemMessageTime]}>
            {formatMessageTime(item.createdAt)}
          </Text>
        </View>
      );
    }

    // Regular text message. Ratchet-payload → честная плашка (RN не держит
    // ratchet-сессию — этап 7), обычный текст рендерится как раньше.
    const isRatchet = isRatchetPayload(item.content);
    return (
      <View style={bubbleStyle}>
        <Text style={textStyle}>{isRatchet ? RATCHET_BADGE : item.content}</Text>
        <View style={styles.messageFooter}>
          <Text style={[chatStyles.messageTime, isMyMessage && styles.myMessageTime]}>
            {formatMessageTime(item.createdAt)}
          </Text>
        </View>
      </View>
    );
  }, [user, playingId, togglePlayVoice, handleDownloadFile]);

  // Подсветка триггеров — только локальное состояние: текст не уходит на сервер.
  const toggleHighlight = useCallback((messageId) => {
    setHighlightedIds((prev) => {
      const next = new Set(prev);
      if (next.has(messageId)) next.delete(messageId);
      else next.add(messageId);
      return next;
    });
  }, []);

  // «Удалить у обоих» и подсветка триггеров: долгое нажатие на своё сообщение.
  // Локальная копия удаляется сразу, остальные устройства получают команду по
  // pending-списку; подсветка — локальная, текст на сервер не уходит.
  const handleMessageActions = useCallback((item) => {
    const highlighted = highlightedIds.has(item.id);
    Alert.alert(
      'Сообщение',
      'Удаление затрагивает собеседника и отменить его нельзя.',
      [
        { text: 'Отмена', style: 'cancel' },
        {
          text: highlighted ? 'Убрать подсветку' : 'Подсветить триггеры',
          onPress: () => toggleHighlight(item.id),
        },
        {
          text: 'Удалить у обоих',
          style: 'destructive',
          onPress: () => {
            deleteForBoth(item.id).catch((err) => {
              Alert.alert('Ошибка', err.message || 'Не удалось удалить сообщение');
            });
          },
        },
      ]
    );
  }, [deleteForBoth, highlightedIds, toggleHighlight]);

  const renderMessageBubble = useCallback(({ item }) => {
    const bubble = renderMessageContent({ item });
    const isMine = user?.role === 'patient' ? item.sender === 'patient' : item.sender === 'doctor';
    if (!isMine) return bubble;
    const status = item.localStatus ? statusLabel(item.localStatus) : statusLabel(messageStatuses[item.id]);
    return (
      <Pressable
        onLongPress={() => handleMessageActions(item)}
        delayLongPress={400}
        accessibilityRole="button"
        accessibilityHint="Долгое нажатие открывает действия с сообщением"
      >
        {bubble}
        {highlightedIds.has(item.id) && (
          <View style={styles.triggerBlock}>
            <Text style={styles.triggerText}>
              {highlightTriggers(item.content).map((segment, index) =>
                segment.category ? (
                  <Text key={index} style={styles['trigger_' + segment.category]}>
                    {segment.text}
                  </Text>
                ) : (
                  segment.text
                )
              )}
            </Text>
          </View>
        )}
        {!!status && <Text style={styles.messageStatus}>{status}</Text>}
      </Pressable>
    );
  }, [user, renderMessageContent, handleMessageActions, highlightedIds, messageStatuses]);

  // Render header
  const renderHeader = useCallback(() => {
    if (!doctorInfo && !patientInfo) return null;

    const isPatient = user?.role === 'patient';
    const name = isPatient
      ? formatDoctorInfo(doctorInfo, {}, {})
      : patientInfo?.login || 'Пациент';

    return (
      <TouchableOpacity
        style={chatStyles.chatHeader}
        onPress={() => setShowDoctorInfo(true)}
      >
        <View style={chatStyles.chatHeaderLeft}>
          <TouchableOpacity onPress={() => navigation.goBack()} style={chatStyles.chatHeaderBack}>
            <MaterialIcons name="arrow-back" size={24} color={colors.text.primary} />
          </TouchableOpacity>
          <View style={chatStyles.chatHeaderInfo}>
            <Text style={chatStyles.chatHeaderTitle} numberOfLines={1}>
              {name}
            </Text>
            {isPatient && convenientTime && (
              <Text style={chatStyles.chatHeaderSubtitle} numberOfLines={1}>
                {convenientTime}
              </Text>
            )}
          </View>
        </View>

        <View style={chatStyles.chatHeaderActions}>
          {canCall && (
            <>
              <TouchableOpacity
                style={styles.headerAction}
                onPress={() => startCall(false)}
                accessibilityLabel="Аудиозвонок"
              >
                <MaterialIcons name="call" size={24} color={colors.primary[600]} />
              </TouchableOpacity>
              <TouchableOpacity
                style={styles.headerAction}
                onPress={() => startCall(true)}
                accessibilityLabel="Видеозвонок"
              >
                <MaterialIcons name="videocam" size={24} color={colors.primary[600]} />
              </TouchableOpacity>
            </>
          )}
          {isGroupChat && (
            <TouchableOpacity
              style={styles.headerAction}
              onPress={startGroupCall}
              accessibilityLabel="Групповой звонок"
            >
              <MaterialIcons name="groups" size={24} color={colors.primary[600]} />
            </TouchableOpacity>
          )}
          {chatSafetyNumber && (
            <TouchableOpacity
              style={styles.headerAction}
              onPress={() =>
                Alert.alert(
                  'Код безопасности',
                  chatSafetyNumber +
                    '\n\nСверьте этот код с собеседником (лично или по телефону): если коды совпадают — ключи не подменены, и переписку читаете только вы.'
                )
              }
            >
              <MaterialIcons name="verified-user" size={24} color={colors.primary[600]} />
            </TouchableOpacity>
          )}
          <TouchableOpacity style={styles.headerAction} onPress={() => setShowFiles(true)}>
            <MaterialIcons name="attach-file" size={24} color={colors.text.primary} />
          </TouchableOpacity>
          <TouchableOpacity style={styles.headerAction} onPress={() => navigation.navigate('Settings')}>
            <MaterialIcons name="more-vert" size={24} color={colors.text.primary} />
          </TouchableOpacity>
        </View>
      </TouchableOpacity>
    );
  }, [doctorInfo, patientInfo, user, convenientTime, navigation, chatSafetyNumber, canCall, startCall]);

  // Render input bar
  const renderInputBar = useCallback(() => {
    return (
      <KeyboardAvoidingView
        behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
        keyboardVerticalOffset={Platform.OS === 'ios' ? 80 : 0}
        style={styles.inputBarContainer}
      >
        <View style={chatStyles.inputBarContainer}>
          {showEmojiPicker && (
            <View style={styles.emojiPicker}>
              <Text>Emoji picker placeholder</Text>
              <TouchableOpacity
                style={styles.emojiClose}
                onPress={() => setShowEmojiPicker(false)}
              >
                <MaterialIcons name="close" size={24} color={colors.text.primary} />
              </TouchableOpacity>
            </View>
          )}

          <View style={chatStyles.inputBar}>
            <TouchableOpacity
              style={chatStyles.emojiButton}
              onPress={() => setShowEmojiPicker(!showEmojiPicker)}
            >
              <MaterialCommunityIcons
                name="emoticon-happy-outline"
                size={24}
                color={colors.text.tertiary}
              />
            </TouchableOpacity>

            <TextInput
              style={[chatStyles.inputBarText, textStyles.inputText]}
              placeholder="Введите сообщение..."
              value={newMessage}
              onChangeText={handleMessageChange}
              onSubmitEditing={handleSendMessage}
              placeholderTextColor={colors.chat.inputPlaceholder}
              multiline
              blurOnSubmit={false}
              autoCapitalize="sentences"
              autoCorrect
            />

            {isUploading ? (
              <ActivityIndicator size="small" color={colors.primary[600]} />
            ) : isRecording ? (
              <View style={styles.recordingRow}>
                <TouchableOpacity
                  style={styles.recordingCancelButton}
                  onPress={() => stopVoiceRecording(false)}
                >
                  <MaterialIcons name="close" size={22} color={colors.error[500]} />
                </TouchableOpacity>
                <View style={styles.recordingIndicator}>
                  <View style={styles.recordingDot} />
                  <Text style={styles.recordingTime}>{recordingSeconds} сек</Text>
                </View>
                <TouchableOpacity
                  style={[chatStyles.sendButton, styles.recordingSendButton]}
                  onPress={() => stopVoiceRecording(true)}
                >
                  <MaterialIcons name="send" size={24} color={colors.text.primaryInverse} />
                </TouchableOpacity>
              </View>
            ) : newMessage.trim().length === 0 ? (
              <TouchableOpacity
                style={chatStyles.emojiButton}
                onPress={startVoiceRecording}
              >
                <MaterialIcons name="mic" size={24} color={colors.text.tertiary} />
              </TouchableOpacity>
            ) : (
              <TouchableOpacity
                style={chatStyles.sendButton}
                onPress={handleSendMessage}
                disabled={isSending}
              >
                <MaterialIcons name="send" size={24} color={colors.text.primaryInverse} />
              </TouchableOpacity>
            )}
          </View>

          <TouchableOpacity
            style={styles.fileButton}
            onPress={() => setShowFileMenu(true)}
          >
            <MaterialIcons name="attach-file" size={24} color={colors.text.tertiary} />
          </TouchableOpacity>
        </View>
      </KeyboardAvoidingView>
    );
  }, [
    newMessage,
    showEmojiPicker,
    isUploading,
    isSending,
    isRecording,
    recordingSeconds,
    recording,
    handleMessageChange,
    handleSendMessage,
    startVoiceRecording,
    stopVoiceRecording,
  ]);

  // Render convenient time overlay
  const renderConvenientTime = useCallback(() => {
    if (!convenientTime || user?.role !== 'patient') return null;

    return (
      <View style={chatStyles.convenientTimeContainer}>
        <Text style={chatStyles.convenientTimeText}>{convenientTime}</Text>
      </View>
    );
  }, [convenientTime, user]);

  // Render file menu
  const renderFileMenu = useCallback(() => {
    return (
      <Modal
        visible={showFileMenu}
        transparent
        animationType="fade"
        onRequestClose={() => setShowFileMenu(false)}
      >
        <TouchableOpacity
          style={styles.modalOverlay}
          activeOpacity={1}
          onPressOut={() => setShowFileMenu(false)}
        >
          <View style={styles.modalContent}>
            <Text style={[textStyles.h5, styles.modalTitle]}>Выберите файл</Text>
            
            <TouchableOpacity
              style={[buttonStyles.buttonGhost, styles.modalButton]}
              onPress={() => {
                setShowFileMenu(false);
                pickFile('image');
              }}
            >
              <MaterialIcons name="image" size={24} color={colors.text.primary} />
              <Text style={[buttonStyles.buttonGhostText, styles.modalButtonText]}>
                Фото
              </Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={[buttonStyles.buttonGhost, styles.modalButton]}
              onPress={() => {
                setShowFileMenu(false);
                pickFile('document');
              }}
            >
              <MaterialIcons name="description" size={24} color={colors.text.primary} />
              <Text style={[buttonStyles.buttonGhostText, styles.modalButtonText]}>
                Документ
              </Text>
            </TouchableOpacity>

            <TouchableOpacity
              style={[buttonStyles.buttonGhost, styles.modalButton]}
              onPress={() => setShowFileMenu(false)}
            >
              <MaterialIcons name="close" size={24} color={colors.text.tertiary} />
              <Text style={[buttonStyles.buttonGhostText, styles.modalButtonText, styles.cancelText]}>
                Отмена
              </Text>
            </TouchableOpacity>
          </View>
        </TouchableOpacity>
      </Modal>
    );
  }, [showFileMenu, pickFile]);

  // Render doctor info modal
  const renderDoctorInfoModal = useCallback(() => {
    if (!doctorInfo) return null;

    return (
      <Modal
        visible={showDoctorInfo}
        transparent
        animationType="slide"
        onRequestClose={() => setShowDoctorInfo(false)}
      >
        <View style={styles.modalOverlay}>
          <View style={[styles.modalContent, styles.doctorInfoModal]}>
            <TouchableOpacity
              style={styles.modalClose}
              onPress={() => setShowDoctorInfo(false)}
            >
              <MaterialIcons name="close" size={24} color={colors.text.primary} />
            </TouchableOpacity>

            <View style={styles.doctorInfoHeader}>
              <View style={styles.doctorInfoAvatar}>
                <MaterialIcons name="account-circle" size={48} color={colors.primary[600]} />
              </View>
              <Text style={[textStyles.h4, styles.doctorInfoName]}>
                {formatDoctorInfo(doctorInfo, {}, {})}
              </Text>
            </View>

            <View style={styles.doctorInfoDetails}>
              <View style={styles.doctorInfoRow}>
                <MaterialIcons name="local-hospital" size={20} color={colors.text.secondary} />
                <Text style={[textStyles.bodySmall, styles.doctorInfoText]}>
                  Клиника: {doctorInfo.clinicName || 'Неизвестно'}
                </Text>
              </View>
              <View style={styles.doctorInfoRow}>
                <MaterialIcons name="work" size={20} color={colors.text.secondary} />
                <Text style={[textStyles.bodySmall, styles.doctorInfoText]}>
                  Специальность: {doctorInfo.specialtyName || 'Неизвестно'}
                </Text>
              </View>
              <View style={styles.doctorInfoRow}>
                <MaterialIcons name="schedule" size={20} color={colors.text.secondary} />
                <Text style={[textStyles.bodySmall, styles.doctorInfoText]}>
                  Удобное время: {convenientTime}
                </Text>
              </View>
            </View>

            <View style={styles.doctorInfoWarning}>
              <MaterialIcons name="info" size={20} color={colors.warning[600]} />
              <Text style={[textStyles.caption, styles.warningText]}>
                {formatFileRetentionWarning()}
              </Text>
            </View>
          </View>
        </View>
      </Modal>
    );
  }, [showDoctorInfo, doctorInfo, convenientTime]);

  // Render files modal
  const renderFilesModal = useCallback(() => {
    if (!files || files.length === 0) return null;

    return (
      <Modal
        visible={showFiles}
        transparent
        animationType="slide"
        onRequestClose={() => setShowFiles(false)}
      >
        <View style={styles.modalOverlay}>
          <View style={[styles.modalContent, styles.filesModal]}>
            <View style={styles.filesHeader}>
              <Text style={[textStyles.h4, styles.filesTitle]}>Файлы</Text>
              <TouchableOpacity
                style={styles.modalClose}
                onPress={() => setShowFiles(false)}
              >
                <MaterialIcons name="close" size={24} color={colors.text.primary} />
              </TouchableOpacity>
            </View>

            <FlatList
              data={files.filter(f => !isFileExpired(f.createdAt))}
              renderItem={({ item }) => (
                <View style={styles.fileItem}>
                  <MaterialIcons name="insert-drive-file" size={24} color={colors.primary[600]} />
                  <View style={styles.fileItemInfo}>
                    <Text style={[textStyles.bodySmall, styles.fileItemName]} numberOfLines={1}>
                      {item.name}
                    </Text>
                    <Text style={[textStyles.caption, styles.fileItemSize]}>
                      {formatFileSize(item.size)} • {formatMessageTime(item.createdAt)}
                    </Text>
                  </View>
                  <TouchableOpacity
                    style={styles.fileItemAction}
                    onPress={() => Alert.alert('Действие', 'Функция будет доступна скоро')}
                  >
                    <MaterialIcons name="more-vert" size={20} color={colors.text.tertiary} />
                  </TouchableOpacity>
                </View>
              )}
              keyExtractor={(item) => item.id}
              ListEmptyComponent={(
                <View style={styles.emptyFiles}>
                  <Text style={[textStyles.bodySmall, styles.emptyFilesText]}>
                    Нет файлов
                  </Text>
                </View>
              )}
            />
          </View>
        </View>
      </Modal>
    );
  }, [showFiles, files]);

  // Render typing indicator
  const renderTypingIndicator = useCallback(() => {
    if (!isTyping) return null;

    return (
      <View style={[chatStyles.messageBubble, chatStyles.messageBubbleDoctor]}>
        <View style={styles.typingIndicator}>
          <ActivityIndicator size="small" color={colors.text.tertiary} />
          <Text style={[chatStyles.messageText, chatStyles.messageTextDoctor, styles.typingText]}>
            Печатает...
          </Text>
        </View>
      </View>
    );
  }, [isTyping]);

  // Render loading more indicator
  const renderLoadingMore = useCallback(() => {
    if (!hasMore || isLoading) return null;

    return (
      <View style={chatStyles.loadingMore}>
        <ActivityIndicator size="small" color={colors.primary[600]} />
      </View>
    );
  }, [hasMore, isLoading]);

  // Render error
  const renderError = useCallback(() => {
    const mlsVisible = mlsStatus === 'syncing' || mlsStatus === 'needs_invite' || mlsStatus === 'error' || !!mlsNotice;
    if (!error && !mlsVisible) return null;

    return (
      <View style={chatStyles.errorContainer}>
        {error ? (
          <>
            <MaterialIcons name="error" size={24} color={colors.error[500]} />
            <Text style={[textStyles.bodySmall, chatStyles.errorText]}>{error}</Text>
            <TouchableOpacity onPress={clearError}>
              <Text style={[textStyles.link, styles.clearError]}>Очистить</Text>
            </TouchableOpacity>
          </>
        ) : (
          <>
            <MaterialIcons name="sync" size={24} color={colors.primary[600]} />
            <Text style={[textStyles.bodySmall, chatStyles.errorText]}>
              {mlsStatus === 'syncing' ? 'Синхронизация MLS-группы…' : mlsNotice}
            </Text>
          </>
        )}
      </View>
    );
  }, [error, clearError, mlsStatus, mlsNotice]);

  // Main render
  return (
    <SafeAreaView style={styles.container}>
      {renderHeader()}

      {incomingCall ? (
        <View style={styles.incomingCallBanner}>
          <View style={styles.incomingCallInfo}>
            <Text style={styles.incomingCallTitle}>
              Входящий {incomingCall.video ? 'видеозвонок' : 'аудиозвонок'}
            </Text>
            <Text style={styles.incomingCallSubtitle} numberOfLines={1}>{peerName}</Text>
          </View>
          <TouchableOpacity
            style={[styles.incomingCallButton, styles.incomingDecline]}
            onPress={declineIncomingCall}
            accessibilityLabel="Отклонить звонок"
          >
            <MaterialIcons name="call-end" size={22} color={colors.text.primaryInverse} />
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.incomingCallButton, styles.incomingAccept]}
            onPress={acceptIncomingCall}
            accessibilityLabel="Принять звонок"
          >
            <MaterialIcons name="call" size={22} color={colors.text.primaryInverse} />
          </TouchableOpacity>
        </View>
      ) : null}

      {incomingGroupCall ? (
        <View style={styles.incomingCallBanner}>
          <View style={styles.incomingCallInfo}>
            <Text style={styles.incomingCallTitle}>Групповой звонок</Text>
            <Text style={styles.incomingCallSubtitle} numberOfLines={1}>
              Участник {String(incomingGroupCall.from).slice(-4)} начал звонок
            </Text>
          </View>
          <TouchableOpacity
            style={[styles.incomingCallButton, styles.incomingDecline]}
            onPress={() => setIncomingGroupCall(null)}
            accessibilityLabel="Скрыть приглашение в групповой звонок"
          >
            <MaterialIcons name="close" size={22} color={colors.text.primaryInverse} />
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.incomingCallButton, styles.incomingAccept]}
            onPress={joinIncomingGroupCall}
            accessibilityLabel="Присоединиться к групповому звонку"
          >
            <MaterialIcons name="call" size={22} color={colors.text.primaryInverse} />
          </TouchableOpacity>
        </View>
      ) : null}

      {isLoading && messages.length === 0 ? (
        <View style={chatStyles.loadingContainer}>
          <ActivityIndicator size="large" color={colors.primary[600]} />
        </View>
      ) : (
        <FlatList
          ref={flatListRef}
          data={messages}
          renderItem={renderMessageBubble}
          keyExtractor={(item) => item.id}
          ListHeaderComponent={renderTypingIndicator}
          ListFooterComponent={renderLoadingMore}
          ListEmptyComponent={(
            <View style={chatStyles.emptyState}>
              <MaterialIcons name="chat" size={48} color={colors.text.tertiary} />
              <Text style={[textStyles.h4, chatStyles.emptyStateTitle]}>
                Нет сообщений
              </Text>
              <Text style={[textStyles.bodySmall, chatStyles.emptyStateSubtitle]}>
                Начните чат с врачом
              </Text>
            </View>
          )}
          contentContainerStyle={styles.messagesContainer}
          keyboardShouldPersistTaps="handled"
          showsVerticalScrollIndicator={false}
          inverted
          onEndReached={loadMoreMessages}
          onEndReachedThreshold={0.5}
        />
      )}

      {renderError()}
      {renderConvenientTime()}
      {renderInputBar()}
      {renderFileMenu()}
      {renderDoctorInfoModal()}
      {renderFilesModal()}
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  // Локальная подсветка триггеров (§7.1): три категории, цвет только у слова.
  triggerBlock: {
    marginTop: spacing[1],
    paddingVertical: spacing[1],
    paddingHorizontal: spacing[2],
    borderRadius: 10,
    backgroundColor: colors.neutral[50],
    borderWidth: StyleSheet.hairlineWidth,
    borderColor: colors.neutral[200],
  },
  triggerText: {
    fontSize: 14,
    lineHeight: 20,
    color: colors.neutral[800],
  },
  trigger_symptom: { backgroundColor: colors.error[100], color: colors.error[800], fontWeight: '600' },
  trigger_improvement: { backgroundColor: colors.success[100], color: colors.success[800], fontWeight: '600' },
  trigger_question: { backgroundColor: colors.primary[100], color: colors.primary[800], fontWeight: '600' },
  messageStatus: {
    fontSize: 11,
    letterSpacing: 0.4,
    color: colors.text.tertiary,
    marginTop: spacing[1],
    paddingHorizontal: spacing[1],
    textAlign: 'right',
  },
  container: {
    flex: 1,
    backgroundColor: colors.background.primary,
  },
  
  messagesContainer: {
    paddingTop: spacing[2],
  },
  
  inputBarContainer: {
    position: 'relative',
  },
  
  fileMessage: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[2],
  },
  
  fileInfo: {
    flex: 1,
  },
  
  fileSize: {
    fontSize: 11,
    opacity: 0.7,
  },

  voiceMessage: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[2],
  },

  voiceInfo: {
    flex: 1,
  },

  recordingRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[2],
  },

  recordingCancelButton: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },

  recordingIndicator: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[1],
    paddingHorizontal: spacing[2],
  },

  recordingDot: {
    width: 8,
    height: 8,
    borderRadius: 4,
    backgroundColor: colors.error[500],
  },

  recordingTime: {
    fontSize: 13,
    color: colors.text.primary,
  },

  recordingSendButton: {
    opacity: 1,
  },
  
  downloadButton: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  
  messageFooter: {
    flexDirection: 'row',
    alignItems: 'center',
    marginTop: spacing[1],
  },
  
  myMessageTime: {
    color: colors.text.primaryInverse,
  },
  
  systemMessageTime: {
    color: colors.text.tertiary,
  },
  
  messageStatus: {
    marginLeft: spacing[2],
  },
  
  typingIndicator: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[1],
  },
  
  typingText: {
    fontStyle: 'italic',
    color: colors.text.tertiary,
  },
  
  fileButton: {
    position: 'absolute',
    right: spacing[2],
    bottom: spacing[2],
    padding: spacing[2],
    backgroundColor: colors.surface.secondary,
    borderRadius: spacing[2],
  },
  
  headerAction: {
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  
  emojiPicker: {
    position: 'absolute',
    bottom: spacing[12],
    left: 0,
    right: 0,
    backgroundColor: colors.surface.primary,
    padding: spacing[2],
    borderRadius: spacing[2],
    borderWidth: 1,
    borderColor: colors.border.primary,
  },
  
  emojiClose: {
    position: 'absolute',
    top: spacing[1],
    right: spacing[1],
    padding: spacing[1],
  },
  
  modalOverlay: {
    flex: 1,
    backgroundColor: colors.overlay.dark,
    alignItems: 'center',
    justifyContent: 'center',
  },
  
  modalContent: {
    backgroundColor: colors.surface.primary,
    borderRadius: spacing[3],
    padding: spacing[4],
    minWidth: 280,
    maxWidth: '90%',
  },
  
  modalTitle: {
    marginBottom: spacing[3],
    color: colors.text.primary,
    textAlign: 'center',
  },
  
  modalButton: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: spacing[2],
    marginVertical: spacing[1],
    borderRadius: spacing[2],
  },
  
  modalButtonText: {
    marginLeft: spacing[2],
    color: colors.text.primary,
  },
  
  cancelText: {
    color: colors.text.tertiary,
  },
  
  modalClose: {
    position: 'absolute',
    top: spacing[2],
    right: spacing[2],
    width: 44,
    height: 44,
    alignItems: 'center',
    justifyContent: 'center',
  },
  
  doctorInfoModal: {
    maxWidth: '95%',
    maxHeight: '80%',
  },
  
  doctorInfoHeader: {
    alignItems: 'center',
    marginBottom: spacing[3],
  },
  
  doctorInfoAvatar: {
    marginBottom: spacing[2],
  },
  
  doctorInfoName: {
    color: colors.text.primary,
  },
  
  doctorInfoDetails: {
    marginBottom: spacing[3],
  },
  
  doctorInfoRow: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: spacing[2],
    backgroundColor: colors.surface.secondary,
    borderRadius: spacing[2],
    marginBottom: spacing[1],
  },
  
  doctorInfoText: {
    marginLeft: spacing[2],
    color: colors.text.primary,
  },
  
  doctorInfoWarning: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: spacing[2],
    backgroundColor: colors.warning[50],
    borderRadius: spacing[2],
  },
  
  warningText: {
    marginLeft: spacing[2],
    color: colors.warning[800],
  },
  
  filesModal: {
    maxWidth: '95%',
    maxHeight: '80%',
  },
  
  filesHeader: {
    flexDirection: 'row',
    justifyContent: 'space-between',
    alignItems: 'center',
    marginBottom: spacing[2],
    paddingBottom: spacing[2],
    borderBottomWidth: 1,
    borderBottomColor: colors.border.primary,
  },
  
  filesTitle: {
    color: colors.text.primary,
  },
  
  fileItem: {
    flexDirection: 'row',
    alignItems: 'center',
    padding: spacing[2],
    backgroundColor: colors.surface.secondary,
    borderRadius: spacing[2],
    marginBottom: spacing[1],
  },
  
  fileItemInfo: {
    flex: 1,
    marginLeft: spacing[2],
  },
  
  fileItemName: {
    color: colors.text.primary,
  },
  
  fileItemSize: {
    color: colors.text.tertiary,
  },
  
  fileItemAction: {
    padding: spacing[1],
  },
  
  emptyFiles: {
    alignItems: 'center',
    justifyContent: 'center',
    padding: spacing[4],
  },
  
  emptyFilesText: {
    color: colors.text.tertiary,
  },
  
  clearError: {
    marginLeft: spacing[2],
  },

  incomingCallBanner: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: spacing[2],
    marginHorizontal: spacing[3],
    marginBottom: spacing[2],
    paddingHorizontal: spacing[3],
    paddingVertical: spacing[2],
    borderRadius: spacing[3],
    backgroundColor: colors.primary[700],
  },

  incomingCallInfo: {
    flex: 1,
  },

  incomingCallTitle: {
    color: colors.text.primaryInverse,
    fontSize: 14,
    fontWeight: '600',
  },

  incomingCallSubtitle: {
    color: colors.secondary[200],
    fontSize: 12,
  },

  incomingCallButton: {
    width: 44,
    height: 44,
    borderRadius: 22,
    alignItems: 'center',
    justifyContent: 'center',
  },

  incomingDecline: {
    backgroundColor: colors.error[600],
  },

  incomingAccept: {
    backgroundColor: colors.primary[500],
  },
});

export default ChatScreen;

