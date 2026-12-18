/**
 * LOOMED — экран группового звонка (mesh WebRTC).
 *
 * Пользователь: пациент или врач в групповом чате. Задача экрана: войти в
 * групповой звонок, видеть участников и код сверки SAS, выключить микрофон и
 * выйти одним нажатием. Направление — система LOOMED (тёплые нейтрали +
 * зелёный акцент), как у 1:1 звонка: крупный код сверки и честная подпись
 * защиты канала. Запоминающееся: плитка «Вы» и код сверки группы.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  View,
  Text,
  TouchableOpacity,
  StyleSheet,
  SafeAreaView,
  ActivityIndicator,
} from 'react-native';
import { MaterialIcons } from '@expo/vector-icons';
import { RTCView } from 'react-native-webrtc';
import { useAuth } from '../hooks/useAuth';
import { chatService } from '../services/chatService';
import { createGroupCallSession } from '../services/groupCallSession';
import { colors } from '../styles/colors';
import { spacing } from '../styles/spacing';

const STATE_LABEL = {
  idle: 'Подготовка…',
  joining: 'Подключаемся к группе…',
  joined: 'Ожидаем участников…',
  negotiating: 'Соединяем защищённые каналы…',
  connected: 'Групповой звонок идёт',
  ended: 'Звонок завершён',
  failed: 'Звонок остановлен',
};

const ERROR_TEXT = {
  GROUP_MEDIA_FAILED: 'Нет доступа к микрофону или камере',
  GROUP_JOIN_FAILED: 'Не удалось войти в групповой звонок',
  GROUP_FULL: 'В звонке уже максимум участников',
  GROUP_PEER_KEY_INVALID: 'Участник прислал некорректный ключ',
  GROUP_KEY_CHANGED: 'Ключ участника неожиданно изменился — звонок остановлен',
  GROUP_WEBRTC_UNAVAILABLE: 'Устройство не поддерживает WebRTC',
  GROUP_OFFER_FAILED: 'Не удалось согласовать соединение',
  GROUP_ANSWER_FAILED: 'Не удалось ответить на соединение',
  GROUP_RTC_SEND_FAILED: 'Сигнал соединения не дошёл до участника',
};

const shortPeerName = (userId) => {
  const tail = String(userId || '').slice(-4);
  return tail ? `Участник ${tail}` : 'Участник';
};

const formatDuration = (total) => {
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
};

const GroupCallScreen = ({ navigation, route }) => {
  const { chatId, callId, name = 'Групповой чат', video = false } = route.params || {};
  const { token, user } = useAuth();
  const [callState, setCallState] = useState('idle');
  const [sas, setSas] = useState('');
  const [participants, setParticipants] = useState([]);
  const [remoteStreams, setRemoteStreams] = useState({});
  const [errorText, setErrorText] = useState('');
  const [muted, setMuted] = useState(false);
  const [seconds, setSeconds] = useState(0);
  const sessionRef = useRef(null);
  const mountedRef = useRef(true);

  useEffect(() => () => {
    mountedRef.current = false;
    const session = sessionRef.current;
    sessionRef.current = null;
    if (session) {
      try {
        session.leave();
      } catch (error) {
        /* сессия уже завершена */
      }
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    const prepare = async () => {
      try {
        const socket = await chatService.connectWebSocket(token || undefined);
        if (cancelled || !socket) return;
        const session = createGroupCallSession({
          socket,
          chatId,
          callId,
          myUserId: user?.id,
          video: Boolean(video),
          onState: (next) => {
            if (mountedRef.current) setCallState(next);
          },
          onParticipants: (list) => {
            if (mountedRef.current) setParticipants(list);
          },
          onRemoteStream: (peerId, stream) => {
            if (!mountedRef.current) return;
            setRemoteStreams((prev) => ({ ...prev, [String(peerId)]: stream }));
          },
          onSas: (code) => {
            if (mountedRef.current) setSas(code);
          },
          onError: (code) => {
            if (!mountedRef.current) return;
            const key = typeof code === 'string' ? code : (code && code.code);
            if (ERROR_TEXT[key]) setErrorText(ERROR_TEXT[key]);
          },
        });
        sessionRef.current = session;
        const result = await session.join();
        if (result && result.error === 'media_failed' && mountedRef.current) {
          setErrorText(ERROR_TEXT.GROUP_MEDIA_FAILED);
        }
      } catch (error) {
        if (!mountedRef.current) return;
        setCallState('failed');
        setErrorText('Не удалось подключиться к серверу звонков');
      }
    };
    prepare();
    return () => {
      cancelled = true;
    };
  }, [chatId, callId, token, user?.id, video]);

  useEffect(() => {
    if (callState !== 'connected') return undefined;
    const timer = setInterval(() => setSeconds((value) => value + 1), 1000);
    return () => clearInterval(timer);
  }, [callState]);

  const toggleMute = useCallback(() => {
    const next = !muted;
    setMuted(next);
    if (sessionRef.current) sessionRef.current.setMuted(next);
  }, [muted]);

  const handleLeave = useCallback(() => {
    const session = sessionRef.current;
    sessionRef.current = null;
    if (session) {
      try {
        session.leave();
      } catch (error) {
        /* сессия уже завершена */
      }
    }
    navigation.goBack();
  }, [navigation]);

  const renderTile = (participant) => {
    const stream = remoteStreams[String(participant.userId)];
    const streamUrl = stream && typeof stream.toURL === 'function' ? stream.toURL() : null;
    const showVideo = Boolean(streamUrl && participant.video && !participant.self);
    const label = participant.self ? 'Вы' : shortPeerName(participant.userId);
    return (
      <View key={participant.userId} style={styles.tile}>
        {showVideo ? (
          <RTCView streamURL={streamUrl} style={StyleSheet.absoluteFill} objectFit="cover" />
        ) : (
          <View style={styles.tileAvatar}>
            <MaterialIcons
              name={participant.self ? 'person' : 'person-outline'}
              size={30}
              color={colors.text.primaryInverse}
            />
          </View>
        )}
        <View style={styles.tileCaption}>
          <Text style={styles.tileName} numberOfLines={1}>{label}</Text>
          <Text style={styles.tileState} numberOfLines={1}>
            {participant.self
              ? (muted ? 'микрофон выключен' : 'в звонке')
              : (participant.transport === 'mesh' && participant.state !== 'connected'
                ? 'подключение…'
                : 'в звонке')}
          </Text>
        </View>
      </View>
    );
  };

  return (
    <SafeAreaView style={styles.container}>
      <View style={styles.header}>
        <Text style={styles.title} numberOfLines={1}>{name}</Text>
        <Text style={styles.stateLabel}>
          {STATE_LABEL[callState] || STATE_LABEL.idle}
          {callState === 'connected' ? ` · ${formatDuration(seconds)}` : ''}
        </Text>
        <Text style={styles.countLabel}>
          Участников: {participants.length || 1}
        </Text>
      </View>

      {participants.length > 1 ? (
        <View style={styles.grid}>{participants.map(renderTile)}</View>
      ) : (
        <View style={styles.center}>
          <View style={styles.avatar}>
            {callState === 'failed' ? (
              <MaterialIcons name="call-end" size={40} color={colors.text.primaryInverse} />
            ) : (
              <ActivityIndicator size="large" color={colors.text.primaryInverse} />
            )}
          </View>
        </View>
      )}

      {errorText ? <Text style={styles.errorText}>{errorText}</Text> : null}

      {sas ? (
        <View style={styles.sasCard}>
          <Text style={styles.sasCaption}>Код сверки группы</Text>
          <Text style={styles.sasCode}>{sas}</Text>
          <Text style={styles.sasHint}>
            У всех участников код должен совпадать — сверьте голосом
          </Text>
        </View>
      ) : null}

      <View style={styles.controls}>
        <TouchableOpacity
          style={[styles.controlButton, muted && styles.controlActive]}
          onPress={toggleMute}
          accessibilityLabel={muted ? 'Включить микрофон' : 'Выключить микрофон'}
        >
          <MaterialIcons name={muted ? 'mic-off' : 'mic'} size={26} color={colors.text.primaryInverse} />
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.controlButton, styles.leaveButton]}
          onPress={handleLeave}
          accessibilityLabel="Покинуть групповой звонок"
        >
          <MaterialIcons name="call-end" size={30} color={colors.text.primaryInverse} />
        </TouchableOpacity>
      </View>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.secondary[900],
    paddingHorizontal: spacing[4],
  },
  header: {
    alignItems: 'center',
    paddingTop: spacing[4],
    paddingBottom: spacing[2],
    gap: spacing[1],
  },
  title: {
    color: colors.text.primaryInverse,
    fontSize: 22,
    fontWeight: '700',
  },
  stateLabel: {
    color: colors.secondary[300],
    fontSize: 14,
    textAlign: 'center',
  },
  countLabel: {
    color: colors.secondary[300],
    fontSize: 13,
    fontVariant: ['tabular-nums'],
  },
  center: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  avatar: {
    width: 96,
    height: 96,
    borderRadius: 48,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.primary[600],
  },
  grid: {
    flex: 1,
    flexDirection: 'row',
    flexWrap: 'wrap',
    alignContent: 'center',
    justifyContent: 'center',
    gap: spacing[2],
    paddingVertical: spacing[3],
  },
  tile: {
    width: '46%',
    aspectRatio: 1,
    borderRadius: spacing[4],
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.secondary[800],
  },
  tileAvatar: {
    width: 64,
    height: 64,
    borderRadius: 32,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.primary[600],
  },
  tileCaption: {
    position: 'absolute',
    left: 0,
    right: 0,
    bottom: 0,
    paddingHorizontal: spacing[2],
    paddingVertical: spacing[1],
    backgroundColor: 'rgba(0,0,0,0.45)',
  },
  tileName: {
    color: colors.text.primaryInverse,
    fontSize: 13,
    fontWeight: '600',
  },
  tileState: {
    color: colors.secondary[300],
    fontSize: 11,
  },
  errorText: {
    color: colors.error[300],
    fontSize: 14,
    textAlign: 'center',
    paddingHorizontal: spacing[4],
    paddingBottom: spacing[2],
  },
  sasCard: {
    alignItems: 'center',
    padding: spacing[4],
    borderRadius: spacing[4],
    backgroundColor: colors.secondary[800],
    marginBottom: spacing[4],
  },
  sasCaption: {
    color: colors.secondary[300],
    fontSize: 13,
  },
  sasCode: {
    color: colors.text.primaryInverse,
    fontSize: 34,
    fontWeight: '700',
    letterSpacing: 4,
    fontVariant: ['tabular-nums'],
    marginVertical: spacing[1],
  },
  sasHint: {
    color: colors.secondary[300],
    fontSize: 12,
    textAlign: 'center',
  },
  controls: {
    flexDirection: 'row',
    justifyContent: 'center',
    gap: spacing[6],
    paddingBottom: spacing[6],
  },
  controlButton: {
    width: 64,
    height: 64,
    borderRadius: 32,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: colors.secondary[700],
  },
  controlActive: {
    backgroundColor: colors.primary[500],
  },
  leaveButton: {
    backgroundColor: colors.error[600],
  },
});

export default GroupCallScreen;
