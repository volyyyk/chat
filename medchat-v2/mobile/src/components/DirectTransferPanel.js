/**
 * Прямой перенос данных между собственными устройствами без сервера:
 * Android — Wi-Fi Direct, iOS — MultipeerConnectivity. Подтверждение на
 * старом устройстве обязательно, ключ шифрования едет только в QR.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { ActivityIndicator, StyleSheet, Text, TouchableOpacity, View } from 'react-native';
import { CameraView, useCameraPermissions } from 'expo-camera';
import QRCode from 'react-native-qrcode-svg';

import { textStyles, buttonStyles } from '../styles/commonStyles';
import { colors } from '../styles/colors';
import { getDirectNative, directEventEmitter } from '../../modules/loomed-direct/src/index';
import { parseDirectQr } from '../../modules/loomed-direct/src/directProtocol';
import {
  directCapabilities,
  ensureDirectPermissions,
  prepareDirectSend,
  directDestinationPath,
} from '../services/directTransfer';
import { startSenderLink, startReceiverLink } from '../services/directSession';

function formatBytes(value) {
  const bytes = Number(value) || 0;
  if (bytes < 1024 * 1024) return Math.round(bytes / 1024) + ' КБ';
  return (bytes / (1024 * 1024)).toFixed(1) + ' МБ';
}

function transportLabel(platform) {
  return platform === 'ios' ? 'MultipeerConnectivity (локальная сеть/Bluetooth)' : 'Wi-Fi Direct';
}

export default function DirectTransferPanel({ userId, onFallback }) {
  const [role, setRole] = useState('old');
  const native = getDirectNative();
  const capabilities = directCapabilities();

  if (!capabilities.available) {
    return (
      <View>
        <Text style={textStyles.body}>
          Прямой канал недоступен в этой сборке приложения. Используйте перенос через
          зашифрованный relay или обновите приложение.
        </Text>
        {onFallback ? (
          <TouchableOpacity style={buttonStyles.buttonPrimary} onPress={onFallback}>
            <Text style={buttonStyles.buttonPrimaryText}>Перейти к переносу через сервер</Text>
          </TouchableOpacity>
        ) : null}
      </View>
    );
  }

  return (
    <View>
      <Text style={textStyles.bodySmall}>
        Канал: {transportLabel(capabilities.platform)}. Данные передаются напрямую между
        устройствами, зашифрованы ключом из QR-кода и проверяются по SHA-512.
      </Text>
      <View style={styles.tabs}>
        <TouchableOpacity
          style={[styles.tab, role === 'old' && styles.tabActive]}
          onPress={() => setRole('old')}
        >
          <Text style={role === 'old' ? styles.tabTextActive : styles.tabText}>Это старое устройство</Text>
        </TouchableOpacity>
        <TouchableOpacity
          style={[styles.tab, role === 'new' && styles.tabActive]}
          onPress={() => setRole('new')}
        >
          <Text style={role === 'new' ? styles.tabTextActive : styles.tabText}>Это новое устройство</Text>
        </TouchableOpacity>
      </View>
      {role === 'old' ? (
        <DirectSender
          userId={userId}
          native={native}
          platform={capabilities.platform}
          onFallback={onFallback}
        />
      ) : (
        <DirectReceiver
          native={native}
          platform={capabilities.platform}
          onFallback={onFallback}
        />
      )}
    </View>
  );
}

function DirectSender({ userId, native, platform, onFallback }) {
  const [phase, setPhase] = useState('idle');
  const [prepared, setPrepared] = useState(null);
  const [invitation, setInvitation] = useState(null);
  const [progress, setProgress] = useState(null);
  const [result, setResult] = useState(null);
  const [error, setError] = useState('');
  const linkRef = useRef(null);

  const stopLink = useCallback(() => {
    if (linkRef.current) {
      linkRef.current.cancel();
      linkRef.current = null;
    }
  }, []);

  useEffect(() => () => {
    stopLink();
    try {
      native.stopDiscovery();
      native.disconnect();
    } catch {
      // Модуль уже освобождён.
    }
  }, [native, stopLink]);

  const start = useCallback(async () => {
    setError('');
    setResult(null);
    setProgress(null);
    setInvitation(null);
    try {
      const granted = await ensureDirectPermissions();
      if (!granted) {
        setError('Нужно разрешение на поиск устройств поблизости');
        return;
      }
      setPhase('preparing');
      const ready = await prepareDirectSend(userId);
      setPrepared(ready);
      const emitter = directEventEmitter(native);
      const link = startSenderLink({
        native,
        platform,
        prepared: ready,
        emitter,
        onStatus: (value) => setPhase(value),
        onProgress: (payload) => setProgress(payload),
        onInvitation: (peer) => setInvitation(peer),
      });
      linkRef.current = link;
      link.promise.then(
        (done) => {
          setResult(done);
          setPhase('done');
        },
        (e) => {
          setError(e.message || 'Передача прервана');
          setPhase('error');
        }
      );
    } catch (e) {
      setError(e.message || 'Не удалось подготовить перенос');
      setPhase('error');
    }
  }, [native, platform, userId]);

  const reset = useCallback(async () => {
    stopLink();
    if (prepared && prepared.cleanup) await prepared.cleanup();
    try {
      native.stopDiscovery();
      native.disconnect();
    } catch {
      // Игнорируем.
    }
    setPrepared(null);
    setInvitation(null);
    setProgress(null);
    setResult(null);
    setError('');
    setPhase('idle');
  }, [native, prepared, stopLink]);

  if (phase === 'idle') {
    return (
      <View>
        <Text style={textStyles.body}>
          Создайте одноразовый QR. Новое устройство отсканирует его, а вы подтвердите
          передачу на этом устройстве.
        </Text>
        <TouchableOpacity style={buttonStyles.buttonPrimary} onPress={start}>
          <Text style={buttonStyles.buttonPrimaryText}>Создать QR прямой передачи</Text>
        </TouchableOpacity>
        {error ? <Text style={styles.error}>{error}</Text> : null}
      </View>
    );
  }

  return (
    <View>
      {prepared ? (
        <View style={styles.qrBox}>
          <QRCode value={prepared.qrValue} size={220} backgroundColor={colors.background.primary} />
          <Text style={textStyles.bodySmall}>
            Чатов: {prepared.manifest.chats}, сообщений: {prepared.manifest.messages}, файлов:{' '}
            {prepared.manifest.files}, размер: {formatBytes(prepared.totalBytes)}
          </Text>
        </View>
      ) : null}
      {phase === 'preparing' ? <ActivityIndicator /> : null}
      {(phase === 'discovering' || phase === 'waiting-peer' || phase === 'connecting') && (
        <Text style={textStyles.bodySmall}>
          {phase === 'discovering' ? 'Ищем новое устройство рядом…' : 'Устанавливаем прямой канал…'}
        </Text>
      )}
      {invitation && phase === 'confirm' ? (
        <View style={styles.confirmBox}>
          <Text style={textStyles.h2 || textStyles.body}>Новое устройство: {invitation}</Text>
          <Text style={textStyles.bodySmall}>
            Подтверждайте, только если вы сами открыли QR на новом устройстве.
          </Text>
          <TouchableOpacity
            style={buttonStyles.buttonPrimary}
            onPress={() => {
              setInvitation(null);
              if (linkRef.current) linkRef.current.confirmInvitation(true);
            }}
          >
            <Text style={buttonStyles.buttonPrimaryText}>Подтвердить передачу</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={buttonStyles.buttonSecondary}
            onPress={() => {
              setInvitation(null);
              if (linkRef.current) linkRef.current.confirmInvitation(false);
            }}
          >
            <Text style={buttonStyles.buttonSecondaryText}>Отклонить</Text>
          </TouchableOpacity>
        </View>
      ) : null}
      {phase === 'sending' || progress ? (
        <Text style={textStyles.bodySmall}>
          Передача: {progress ? formatBytes(progress.bytes) + ' из ' + formatBytes(progress.total) : '…'}
        </Text>
      ) : null}
      {result ? (
        <Text style={textStyles.body}>
          Передано {formatBytes(result.bytes)}. Данные остаются на старом устройстве.
        </Text>
      ) : null}
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {phase === 'error' && onFallback ? (
        <TouchableOpacity style={buttonStyles.buttonSecondary} onPress={onFallback}>
          <Text style={buttonStyles.buttonSecondaryText}>Перейти к переносу через сервер</Text>
        </TouchableOpacity>
      ) : null}
      {phase !== 'confirm' ? (
        <TouchableOpacity style={buttonStyles.buttonSecondary} onPress={reset}>
          <Text style={buttonStyles.buttonSecondaryText}>Завершить</Text>
        </TouchableOpacity>
      ) : null}
    </View>
  );
}

function DirectReceiver({ native, platform, onFallback }) {
  const [permission, requestPermission] = useCameraPermissions();
  const [phase, setPhase] = useState('scan');
  const [qrValue, setQrValue] = useState('');
  const [peers, setPeers] = useState([]);
  const [progress, setProgress] = useState(null);
  const [report, setReport] = useState(null);
  const [error, setError] = useState('');
  const linkRef = useRef(null);
  const linkPhaseRef = useRef('scan');

  const stopLink = useCallback(() => {
    if (linkRef.current) {
      linkRef.current.cancel();
      linkRef.current = null;
    }
  }, []);

  useEffect(() => () => {
    stopLink();
    try {
      native.stopDiscovery();
      native.disconnect();
    } catch {
      // Модуль уже освобождён.
    }
  }, [native, stopLink]);

  const onScanned = useCallback(async ({ data }) => {
    if (linkPhaseRef.current !== 'scan') return;
    const parsed = parseDirectQr(data);
    if (!parsed) return;
    linkPhaseRef.current = 'discovering';
    setQrValue(data);
    setPhase('discovering');
    setError('');
    try {
      const granted = await ensureDirectPermissions();
      if (!granted) {
        linkPhaseRef.current = 'scan';
        setPhase('scan');
        setError('Нужно разрешение на поиск устройств поблизости');
        return;
      }
      const emitter = directEventEmitter(native);
      const link = startReceiverLink({
        native,
        platform,
        qrValue: data,
        destPath: directDestinationPath(),
        emitter,
        onStatus: (value, detail) => {
          if (value === 'peers') {
            setPeers(detail || []);
            linkPhaseRef.current = 'peers';
            setPhase('peers');
          } else if (value === 'receiving' || value === 'connecting' || value === 'inviting' || value === 'waiting-peer') {
            linkPhaseRef.current = value;
            setPhase(value);
          } else if (value === 'error') {
            linkPhaseRef.current = 'error';
            setPhase('error');
          }
        },
        onProgress: (payload) => setProgress(payload),
      });
      linkRef.current = link;
      link.promise.then(
        (done) => {
          linkPhaseRef.current = 'done';
          setReport(done.report);
          setPhase('done');
        },
        (e) => {
          linkPhaseRef.current = 'error';
          setError(e.message || 'Передача прервана');
          setPhase('error');
        }
      );
    } catch (e) {
      linkPhaseRef.current = 'error';
      setError(e.message || 'Не удалось начать приём');
      setPhase('error');
    }
  }, [native, platform]);

  const retry = useCallback(() => {
    stopLink();
    linkPhaseRef.current = 'scan';
    setPeers([]);
    setQrValue('');
    setProgress(null);
    setReport(null);
    setError('');
    setPhase('scan');
  }, [stopLink]);

  if (phase === 'scan') {
    if (!permission) return <ActivityIndicator />;
    if (!permission.granted) {
      return (
        <View>
          <Text style={textStyles.bodySmall}>Для сканирования QR-кода нужен доступ к камере</Text>
          <TouchableOpacity style={buttonStyles.buttonPrimary} onPress={() => requestPermission()}>
            <Text style={buttonStyles.buttonPrimaryText}>Разрешить доступ к камере</Text>
          </TouchableOpacity>
          {error ? <Text style={styles.error}>{error}</Text> : null}
        </View>
      );
    }
    return (
      <View style={styles.scannerContainer}>
        <CameraView
          onBarcodeScanned={onScanned}
          barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
          style={StyleSheet.absoluteFillObject}
        />
        <View style={styles.scannerFrame} />
        {error ? <Text style={[styles.error, styles.scannerHint]}>{error}</Text> : null}
      </View>
    );
  }

  return (
    <View>
      {phase === 'discovering' ? (
        <Text style={textStyles.bodySmall}>Ищем старое устройство рядом…</Text>
      ) : null}
      {phase === 'peers' ? (
        <View>
          <Text style={textStyles.body}>
            {peers.length ? 'Выберите старое устройство:' : 'Устройства поблизости не найдены. Проверьте Wi-Fi и разрешения.'}
          </Text>
          {peers.map((peer) => (
            <TouchableOpacity
              key={peer.id}
              style={buttonStyles.buttonPrimary}
              onPress={() => linkRef.current && linkRef.current.connectToPeer(peer.id)}
            >
              <Text style={buttonStyles.buttonPrimaryText}>{peer.name}</Text>
            </TouchableOpacity>
          ))}
        </View>
      ) : null}
      {phase === 'inviting' || phase === 'connecting' || phase === 'waiting-peer' ? (
        <Text style={textStyles.bodySmall}>
          Подтвердите передачу на старом устройстве…
        </Text>
      ) : null}
      {phase === 'receiving' || progress ? (
        <Text style={textStyles.bodySmall}>
          Приём: {progress ? formatBytes(progress.bytes) + ' из ' + formatBytes(progress.total) : '…'}
        </Text>
      ) : null}
      {report ? (
        <View>
          <Text style={textStyles.body}>Перенос завершён и проверен.</Text>
          <Text style={textStyles.bodySmall}>
            Чатов: {report.transferred.chats}, сообщений: {report.transferred.messages}, файлов:{' '}
            {report.transferred.files}
          </Text>
          {report.leftOnOldDevice ? (
            <Text style={textStyles.bodySmall}>Осталось на старом устройстве: {report.leftOnOldDevice}</Text>
          ) : null}
          {report.impossibleToRestore ? (
            <Text style={textStyles.bodySmall}>Восстановить невозможно: {report.impossibleToRestore}</Text>
          ) : null}
        </View>
      ) : null}
      {error ? <Text style={styles.error}>{error}</Text> : null}
      {(phase === 'error' || phase === 'peers') && onFallback ? (
        <TouchableOpacity style={buttonStyles.buttonSecondary} onPress={onFallback}>
          <Text style={buttonStyles.buttonSecondaryText}>Перейти к переносу через сервер</Text>
        </TouchableOpacity>
      ) : null}
      {phase !== 'peers' ? (
        <TouchableOpacity style={buttonStyles.buttonSecondary} onPress={retry}>
          <Text style={buttonStyles.buttonSecondaryText}>
            {phase === 'error' ? 'Повторить (возобновит с места обрыва)' : 'Начать заново'}
          </Text>
        </TouchableOpacity>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  tabs: { flexDirection: 'row', marginVertical: 12 },
  tab: {
    flex: 1,
    paddingVertical: 10,
    paddingHorizontal: 8,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: colors.border.primary,
    marginRight: 8,
    alignItems: 'center',
  },
  tabActive: { backgroundColor: colors.primary[600], borderColor: colors.primary[600] },
  tabText: { color: colors.text.primary, fontSize: 13 },
  tabTextActive: { color: colors.text.primaryInverse, fontSize: 13, fontWeight: '600' },
  qrBox: { alignItems: 'center', marginVertical: 12, padding: 12, backgroundColor: colors.background.primary, borderRadius: 8 },
  confirmBox: { marginVertical: 12, gap: 8 },
  error: { color: colors.error[600], marginTop: 8, marginBottom: 8 },
  scannerContainer: { height: 320, borderRadius: 8, overflow: 'hidden', marginTop: 12 },
  scannerFrame: { ...StyleSheet.absoluteFillObject, borderWidth: 2, borderColor: 'rgba(255,255,255,0.6)', borderRadius: 8 },
  scannerHint: { position: 'absolute', bottom: 12, left: 12, right: 12, textAlign: 'center' },
});
