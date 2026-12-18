/**
 * LOOMED — экран 1:1 звонка (аудио/видео).
 *
 * Пользователь: пациент или врач в переписке. Задача экрана: совершить или
 * принять звонок, показать код сверки SAS и завершить его одним нажатием.
 * Настроение: спокойный, клинический, доверительный. Направление — система
 * LOOMED (тёплые нейтрали + зелёный акцент). Запоминающееся: крупный код
 * сверки по центру и честная подпись защиты канала.
 */
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { View, Text, TouchableOpacity, StyleSheet, SafeAreaView, ActivityIndicator } from 'react-native';
import { MaterialIcons } from '@expo/vector-icons';
import { RTCView } from 'react-native-webrtc';
import { useAuth } from '../hooks/useAuth';
import { chatService } from '../services/chatService';
import { createCallSession } from '../services/callSession';
import { colors } from '../styles/colors';
import { spacing } from '../styles/spacing';

const STATE_LABEL = {
  idle: 'Подготовка…',
  calling: 'Вызываем собеседника…',
  negotiating: 'Соединяем защищённый канал…',
  connected: 'Защищено DTLS-SRTP — сверьте код голосом',
  reconnecting: 'Переподключение…',
  ended: 'Звонок завершён',
  failed: 'Звонок остановлен',
};

const formatDuration = (total) => {
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
};

const CallScreen = ({ navigation, route }) => {
  const {
    chatId,
    callId,
    peerId,
    peerName = 'Собеседник',
    video = false,
    mode = 'outgoing',
    invite = null,
  } = route.params || {};
  const { token, user } = useAuth();
  const [phase, setPhase] = useState(mode === 'incoming' ? 'ringing' : 'starting');
  const [callState, setCallState] = useState('idle');
  const [sas, setSas] = useState('');
  const [errorText, setErrorText] = useState('');
  const [muted, setMuted] = useState(false);
  const [videoOn, setVideoOn] = useState(Boolean(video));
  const [localStream, setLocalStream] = useState(null);
  const [remoteStream, setRemoteStream] = useState(null);
  const [seconds, setSeconds] = useState(0);
  const sessionRef = useRef(null);
  const mountedRef = useRef(true);

  useEffect(() => () => {
    mountedRef.current = false;
    if (sessionRef.current) sessionRef.current.close(false);
  }, []);

  useEffect(() => {
    let cancelled = false;
    const prepare = async () => {
      try {
        const socket = await chatService.connectWebSocket(token || undefined);
        if (cancelled || !socket) return;
        const session = createCallSession({
          socket,
          chatId,
          callId,
          myUserId: user?.id,
          peerId,
          video: Boolean(video),
          role: mode === 'incoming' ? 'callee' : 'caller',
          onState: (next) => {
            if (!mountedRef.current) return;
            setCallState(next);
            setLocalStream(sessionRef.current?.localStream || null);
            if (next === 'connected') setPhase('active');
            if (next === 'ended') {
              setTimeout(() => {
                if (mountedRef.current) navigation.goBack();
              }, 600);
            }
          },
          onRemoteStream: (stream) => {
            if (mountedRef.current) setRemoteStream(stream);
          },
          onSas: (code) => {
            if (mountedRef.current) setSas(code);
          },
          onError: (err) => {
            if (mountedRef.current) setErrorText(err?.message || 'Не удалось выполнить звонок');
          },
        });
        sessionRef.current = session;
        if (mode === 'outgoing') {
          setPhase('active');
          setCallState('calling');
          await session.start();
          if (mountedRef.current) setLocalStream(session.localStream || null);
        }
      } catch (err) {
        if (!mountedRef.current) return;
        setCallState('failed');
        setErrorText('Не удалось подключиться к серверу звонков');
      }
    };
    prepare();
    return () => {
      cancelled = true;
    };
  }, [chatId, callId, peerId, token, user, mode, video]);

  useEffect(() => {
    if (callState !== 'connected') return undefined;
    const timer = setInterval(() => setSeconds((value) => value + 1), 1000);
    return () => clearInterval(timer);
  }, [callState]);

  const handleAccept = useCallback(async () => {
    const session = sessionRef.current;
    if (!session) return;
    setPhase('active');
    setCallState('negotiating');
    await session.acceptInvite(invite || {});
    if (mountedRef.current) setLocalStream(session.localStream || null);
  }, [invite]);

  const handleDecline = useCallback(() => {
    if (sessionRef.current) sessionRef.current.decline();
    navigation.goBack();
  }, [navigation]);

  const handleHangup = useCallback(() => {
    if (sessionRef.current) sessionRef.current.hangup();
    navigation.goBack();
  }, [navigation]);

  const toggleMute = useCallback(() => {
    const next = !muted;
    setMuted(next);
    if (sessionRef.current) sessionRef.current.setMuted(next);
  }, [muted]);

  const toggleVideo = useCallback(() => {
    const next = !videoOn;
    setVideoOn(next);
    if (sessionRef.current) sessionRef.current.setVideoEnabled(next);
  }, [videoOn]);

  const remoteUrl = remoteStream && typeof remoteStream.toURL === 'function' ? remoteStream.toURL() : null;
  const localUrl = localStream && typeof localStream.toURL === 'function' ? localStream.toURL() : null;

  return (
    <SafeAreaView style={styles.container}>
      {remoteUrl && video ? (
        <RTCView streamURL={remoteUrl} style={StyleSheet.absoluteFill} objectFit="cover" />
      ) : null}

      <View style={styles.overlay}>
        <View style={styles.header}>
          <Text style={styles.peerName} numberOfLines={1}>{peerName}</Text>
          <Text style={styles.stateLabel}>
            {phase === 'ringing' ? 'Входящий звонок' : (STATE_LABEL[callState] || STATE_LABEL.idle)}
          </Text>
          {callState === 'connected' ? (
            <Text style={styles.timer}>{formatDuration(seconds)}</Text>
          ) : null}
        </View>

        <View style={styles.center}>
          {!remoteUrl && phase !== 'ringing' ? (
            <View style={styles.avatar}>
              {callState === 'failed' ? (
                <MaterialIcons name="call-end" size={40} color={colors.text.primaryInverse} />
              ) : (
                <ActivityIndicator size="large" color={colors.text.primaryInverse} />
              )}
            </View>
          ) : null}
          {errorText ? <Text style={styles.errorText}>{errorText}</Text> : null}
          {sas ? (
            <View style={styles.sasCard}>
              <Text style={styles.sasCaption}>Код сверки</Text>
              <Text style={styles.sasCode}>{sas}</Text>
              <Text style={styles.sasHint}>Продиктуйте код собеседнику голосом — коды должны совпасть</Text>
            </View>
          ) : null}
        </View>

        {localUrl && videoOn ? (
          <RTCView streamURL={localUrl} style={styles.localPreview} objectFit="cover" mirror zOrder={1} />
        ) : null}

        <View style={styles.controls}>
          {phase === 'ringing' ? (
            <>
              <TouchableOpacity style={[styles.controlButton, styles.declineButton]} onPress={handleDecline} accessibilityLabel="Отклонить звонок">
                <MaterialIcons name="call-end" size={30} color={colors.text.primaryInverse} />
              </TouchableOpacity>
              <TouchableOpacity style={[styles.controlButton, styles.acceptButton]} onPress={handleAccept} accessibilityLabel="Принять звонок">
                <MaterialIcons name="call" size={30} color={colors.text.primaryInverse} />
              </TouchableOpacity>
            </>
          ) : (
            <>
              <TouchableOpacity
                style={[styles.controlButton, muted && styles.controlActive]}
                onPress={toggleMute}
                accessibilityLabel={muted ? 'Включить микрофон' : 'Выключить микрофон'}
              >
                <MaterialIcons name={muted ? 'mic-off' : 'mic'} size={26} color={colors.text.primaryInverse} />
              </TouchableOpacity>
              {video ? (
                <TouchableOpacity
                  style={[styles.controlButton, !videoOn && styles.controlActive]}
                  onPress={toggleVideo}
                  accessibilityLabel={videoOn ? 'Выключить камеру' : 'Включить камеру'}
                >
                  <MaterialIcons name={videoOn ? 'videocam' : 'videocam-off'} size={26} color={colors.text.primaryInverse} />
                </TouchableOpacity>
              ) : null}
              <TouchableOpacity style={[styles.controlButton, styles.declineButton]} onPress={handleHangup} accessibilityLabel="Завершить звонок">
                <MaterialIcons name="call-end" size={30} color={colors.text.primaryInverse} />
              </TouchableOpacity>
            </>
          )}
        </View>
      </View>
    </SafeAreaView>
  );
};

const styles = StyleSheet.create({
  container: {
    flex: 1,
    backgroundColor: colors.secondary[900],
  },
  overlay: {
    flex: 1,
    justifyContent: 'space-between',
    paddingHorizontal: spacing[5],
    paddingVertical: spacing[6],
  },
  header: {
    alignItems: 'center',
    gap: spacing[1],
  },
  peerName: {
    color: colors.text.primaryInverse,
    fontSize: 22,
    fontWeight: '700',
  },
  stateLabel: {
    color: colors.secondary[300],
    fontSize: 14,
    textAlign: 'center',
  },
  timer: {
    color: colors.text.primaryInverse,
    fontSize: 16,
    fontVariant: ['tabular-nums'],
  },
  center: {
    alignItems: 'center',
    gap: spacing[4],
  },
  avatar: {
    width: 96,
    height: 96,
    borderRadius: 48,
    backgroundColor: colors.primary[600],
    alignItems: 'center',
    justifyContent: 'center',
  },
  errorText: {
    color: colors.error[300],
    fontSize: 14,
    textAlign: 'center',
  },
  sasCard: {
    backgroundColor: 'rgba(255,255,255,0.08)',
    borderRadius: spacing[3],
    paddingHorizontal: spacing[5],
    paddingVertical: spacing[4],
    alignItems: 'center',
    gap: spacing[1],
  },
  sasCaption: {
    color: colors.secondary[300],
    fontSize: 12,
    textTransform: 'uppercase',
    letterSpacing: 1,
  },
  sasCode: {
    color: colors.text.primaryInverse,
    fontSize: 34,
    fontWeight: '700',
    fontVariant: ['tabular-nums'],
    letterSpacing: 2,
  },
  sasHint: {
    color: colors.secondary[300],
    fontSize: 12,
    textAlign: 'center',
  },
  localPreview: {
    position: 'absolute',
    right: spacing[5],
    top: spacing[16],
    width: 108,
    height: 160,
    borderRadius: spacing[3],
    backgroundColor: colors.secondary[800],
    overflow: 'hidden',
  },
  controls: {
    flexDirection: 'row',
    justifyContent: 'center',
    alignItems: 'center',
    gap: spacing[5],
  },
  controlButton: {
    width: 64,
    height: 64,
    borderRadius: 32,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: 'rgba(255,255,255,0.16)',
  },
  controlActive: {
    backgroundColor: colors.primary[600],
  },
  declineButton: {
    backgroundColor: colors.error[600],
  },
  acceptButton: {
    backgroundColor: colors.primary[500],
  },
});

export default CallScreen;
