/**
 * DevicePairingScreen (§5.3) — сопряжение устройств на мобильном клиенте.
 *
 * Роль «старое» устройство: создание сессии, показ QR, подтверждение клейма,
 * отчёт о переносе. Роль «новое»: сканирование QR камерой (expo-camera, тот же
 * паттерн, что в AddChatScreen), claim, ожидание подтверждения, обмен.
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ActivityIndicator,
  Image,
  KeyboardAvoidingView,
  Linking,
  Platform,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  TouchableOpacity,
  View,
} from 'react-native';
import { CameraView, useCameraPermissions } from 'expo-camera';

import { useAuth } from '../context/AuthContext';
import { textStyles, buttonStyles } from '../styles/commonStyles';
import { colors } from '../styles/colors';
import { spacing } from '../styles/spacing';
import {
  createPairingSession,
  getPairingStatus,
  claimPairing,
  pollPairing,
  approvePairing,
  rejectPairing,
  exchangePairing,
  submitTransferReport,
  getTransferReport,
} from '../services/devicePairing';
import { traceEvent } from '../services/trace';
import DirectTransferPanel from '../components/DirectTransferPanel';

const POLL_MS = 2000;

export default function DevicePairingScreen({ route, navigation }) {
  const { user, token } = useAuth();
  const params = route.params || {};
  const [mode, setMode] = useState(params.mode || 'old');
  const [transport, setTransport] = useState(params.transport === 'direct' ? 'direct' : 'relay');

  return (
    <KeyboardAvoidingView
      style={styles.flex}
      behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
    >
      <ScrollView
        style={styles.flex}
        contentContainerStyle={styles.container}
        keyboardShouldPersistTaps="handled"
      >
        <Text style={textStyles.h1}>Сопряжение устройств</Text>
        <Text style={textStyles.bodySmall}>
          Ключ аккаунта передаётся напрямую между устройствами в зашифрованном виде.
          Сервер не видит секретов.
        </Text>
        <View style={styles.transportTabs}>
          <TouchableOpacity
            style={[styles.transportTab, transport === 'relay' && styles.transportTabActive]}
            onPress={() => setTransport('relay')}
          >
            <Text style={transport === 'relay' ? styles.transportTabTextActive : styles.transportTabText}>
              Через сервер
            </Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={[styles.transportTab, transport === 'direct' && styles.transportTabActive]}
            onPress={() => setTransport('direct')}
          >
            <Text style={transport === 'direct' ? styles.transportTabTextActive : styles.transportTabText}>
              Напрямую
            </Text>
          </TouchableOpacity>
        </View>
        {transport === 'direct' ? (
          <DirectTransferPanel
            userId={user && user.id}
            onFallback={() => setTransport('relay')}
          />
        ) : mode === 'old' ? (
          <InitiatorFlow token={token} userId={user && user.id} onSwitch={() => setMode('new')} />
        ) : (
          <JoinerFlow token={token} userId={user && user.id} onSwitch={() => setMode('old')} />
        )}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

function InitiatorFlow({ token, userId, onSwitch }) {
  const [session, setSession] = useState(null);
  const [phase, setPhase] = useState('idle'); // idle | waiting | confirm | exchange | done
  const [claimInfo, setClaimInfo] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const start = useCallback(async () => {
    setBusy(true);
    setError('');
    try {
      const data = await createPairingSession({ token, userId });
      setSession(data);
      setPhase('waiting');
    } catch (e) {
      setError(e.message || 'Не удалось создать сессию сопряжения');
    } finally {
      setBusy(false);
    }
  }, [token, userId]);

  useEffect(() => {
    if (!session || !['waiting', 'exchange'].includes(phase)) return undefined;
    let active = true;
    const timer = setInterval(async () => {
      try {
        const pairing = await getPairingStatus({ token, pairingId: session.pairingId });
        if (!active) return;
        if (pairing.status === 'claimed' && phase === 'waiting') {
          setClaimInfo(pairing);
          setPhase('confirm');
        } else if (pairing.status === 'consumed') {
          setPhase('done');
        }
      } catch (e) {
        // Истёкшая сессия отдаёт 404: останавливаемся и показываем это.
      }
    }, POLL_MS);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [session, phase, token]);

  const reset = () => {
    setSession(null);
    setClaimInfo(null);
    setPhase('idle');
  };

  return (
    <View>
      {phase === 'idle' && (
        <View>
          <Text style={textStyles.body}>
            Рядом должно быть новое устройство. Сессия живёт 10 минут, код
            одноразовый; подтверждение — вручную на этом устройстве.
          </Text>
          <TouchableOpacity style={buttonStyles.buttonPrimary} onPress={start} disabled={busy}>
            <Text style={buttonStyles.buttonPrimaryText}>
              {busy ? 'Создаём сессию…' : 'Создать QR-сопряжение'}
            </Text>
          </TouchableOpacity>
          {error ? <Text style={styles.error}>{error}</Text> : null}
          <TouchableOpacity onPress={onSwitch}>
            <Text style={styles.link}>Это новое устройство? Перейти к подключению</Text>
          </TouchableOpacity>
        </View>
      )}

      {phase === 'waiting' && session && (
        <View>
          {session.qrImage ? (
            <Image source={{ uri: session.qrImage }} style={styles.qr} accessibilityLabel="QR-код сопряжения" />
          ) : null}
          <Text style={textStyles.bodySmall}>
            Ждём сканирования. Сессия истекает в {session.expiresAt ? new Date(session.expiresAt).toLocaleTimeString('ru-RU') : '…'}.
          </Text>
          <TouchableOpacity style={buttonStyles.buttonSecondary} onPress={reset}>
            <Text style={buttonStyles.buttonSecondaryText}>Отменить</Text>
          </TouchableOpacity>
        </View>
      )}

      {phase === 'confirm' && claimInfo && (
        <View>
          <Text style={textStyles.h1}>Новое устройство просит доступ</Text>
          <Text style={textStyles.body}>
            Устройство: {claimInfo.newDeviceName || 'Без названия'}
          </Text>
          <Text style={textStyles.bodySmall}>
            Подтверждение переносит ключ аккаунта. Подтверждайте, только если вы
            сами открыли код на новом устройстве.
          </Text>
          <TouchableOpacity
            style={buttonStyles.buttonPrimary}
            onPress={async () => {
              setBusy(true);
              setError('');
              try {
                await approvePairing({
                  token,
                  userId,
                  pairingId: session.pairingId,
                  newEphemeralPublicKey: claimInfo.newEphemeralPublicKey,
                });
                setPhase('exchange');
              } catch (e) {
                setError(e.message || 'Подтверждение не удалось');
              } finally {
                setBusy(false);
              }
            }}
            disabled={busy}
          >
            <Text style={buttonStyles.buttonPrimaryText}>Подтвердить</Text>
          </TouchableOpacity>
          <TouchableOpacity
            style={buttonStyles.buttonSecondary}
            onPress={async () => {
              setBusy(true);
              try {
                await rejectPairing({ token, userId, pairingId: session.pairingId });
                reset();
              } catch (e) {
                setError(e.message || 'Отклонение не удалось');
                setBusy(false);
              }
            }}
            disabled={busy}
          >
            <Text style={buttonStyles.buttonSecondaryText}>Отклонить</Text>
          </TouchableOpacity>
          {error ? <Text style={styles.error}>{error}</Text> : null}
        </View>
      )}

      {phase === 'exchange' && (
        <Text style={textStyles.body}>
          Подтверждение выдано. Новое устройство завершает обмен — после его входа
          здесь появится отчёт о переносе.
        </Text>
      )}

      {phase === 'done' && session && <TransferReport token={token} pairingId={session.pairingId} />}
    </View>
  );
}

function TransferReport({ token, pairingId }) {
  const [report, setReport] = useState(null);

  useEffect(() => {
    let active = true;
    const timer = setInterval(async () => {
      try {
        const data = await getTransferReport({ token, pairingId });
        if (active && data && data.manifest) {
          setReport(data);
          clearInterval(timer);
        }
      } catch (e) {
        // Отчёт может появиться не сразу.
      }
    }, POLL_MS);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [token, pairingId]);

  if (!report) {
    return <Text style={textStyles.bodySmall}>Готовим отчёт о переносе…</Text>;
  }
  const manifest = report.manifest || {};
  const transferred = manifest.transferred || {};
  return (
    <View>
      <Text style={textStyles.h1}>Сопряжение завершено</Text>
      <Text style={textStyles.body}>
        Перенесено: {transferred.chats ?? 0} чатов, {transferred.messages ?? 0} сообщений,{' '}
        {transferred.files ?? 0} файлов.
      </Text>
    </View>
  );
}

function JoinerFlow({ token, userId, onSwitch }) {
  const [phase, setPhase] = useState('scan'); // scan | enter-code | waiting | done
  const [scannedCode, setScannedCode] = useState('');
  const [manualCode, setManualCode] = useState('');
  const [channelSecretKey, setChannelSecretKey] = useState(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [permission, requestPermission] = useCameraPermissions();
  const scanningRef = useRef(false);

  const consumeCode = useCallback(async (raw) => {
    const code = extractCode(raw);
    if (!code || scanningRef.current) return;
    scanningRef.current = true;
    setScannedCode(code);
    setBusy(true);
    setError('');
    try {
      const result = await claimPairing({
        code,
        newDeviceName: `${Platform.OS === 'ios' ? 'iPhone' : 'Android'} · ${new Date().toLocaleDateString('ru-RU')}`,
      });
      setChannelSecretKey(result.channelSecretKey);
      setPhase('waiting');
    } catch (e) {
      setError(e.message || 'Код не принят');
      scanningRef.current = false;
    } finally {
      setBusy(false);
    }
  }, []);

  // Poll подтверждения старым устройством.
  useEffect(() => {
    if (phase !== 'waiting' || !scannedCode) return undefined;
    let active = true;
    const timer = setInterval(async () => {
      try {
        const data = await pollPairing(scannedCode);
        if (!active) return;
        if (data && data.exchangeToken) {
          clearInterval(timer);
          const body = await exchangePairing({ exchangeToken: data.exchangeToken, channelSecretKey, userId });
          traceEvent({ component: 'pairing', eventType: 'pairing.reported', result: 'ok' });
          setPhase('done');
        }
      } catch (e) {
        if (active && (e.status === 404 || e.status === 410)) {
          clearInterval(timer);
          setError('Сессия сопряжения закрыта');
          setPhase('scan');
          scanningRef.current = false;
        }
      }
    }, POLL_MS);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [phase, scannedCode, channelSecretKey, userId]);

  if (phase === 'done') {
    return (
      <View>
        <Text style={textStyles.h1}>Устройство подключено</Text>
        <Text style={textStyles.body}>
          Ключ аккаунта перенесён и расшифрован на этом устройстве.
        </Text>
      </View>
    );
  }

  if (phase === 'waiting') {
    return (
      <View>
        <Text style={textStyles.h1}>Подтвердите на старом устройстве</Text>
        <Text style={textStyles.body}>
          Запрос отправлен. На старом устройстве появится окно «Новое устройство
          просит доступ» — подтвердите его там.
        </Text>
        {error ? <Text style={styles.error}>{error}</Text> : null}
      </View>
    );
  }

  if (phase === 'enter-code') {
    return (
      <View>
        <Text style={textStyles.body}>Вставьте ссылку сопряжения со старого устройства:</Text>
        <TextInput
          value={manualCode}
          onChangeText={setManualCode}
          placeholder="https://…/?pair=…"
          autoCapitalize="none"
          autoComplete="off"
        />
        <TouchableOpacity
          style={buttonStyles.buttonPrimary}
          onPress={() => consumeCode(manualCode)}
          disabled={busy}
        >
          <Text style={buttonStyles.buttonPrimaryText}>Продолжить</Text>
        </TouchableOpacity>
        <TouchableOpacity onPress={() => setPhase('scan')}>
          <Text style={styles.link}>Назад к сканированию</Text>
        </TouchableOpacity>
        {error ? <Text style={styles.error}>{error}</Text> : null}
      </View>
    );
  }

  // phase === 'scan'
  if (!permission) {
    return <ActivityIndicator />;
  }
  if (!permission.granted) {
    return (
      <View>
        <Text style={textStyles.bodySmall}>Для сканирования QR-кода нужен доступ к камере</Text>
        <TouchableOpacity style={buttonStyles.buttonPrimary} onPress={() => requestPermission()}>
          <Text style={buttonStyles.buttonPrimaryText}>Разрешить доступ к камере</Text>
        </TouchableOpacity>
        <TouchableOpacity onPress={() => setPhase('enter-code')}>
          <Text style={styles.link}>Вставить ссылку вручную</Text>
        </TouchableOpacity>
        {error ? <Text style={styles.error}>{error}</Text> : null}
      </View>
    );
  }
  return (
    <View style={styles.scannerContainer}>
      <CameraView
        onBarcodeScanned={({ data }) => consumeCode(data)}
        barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
        style={StyleSheet.absoluteFillObject}
      />
      <View style={styles.scannerFrame} />
      <Text style={[textStyles.bodySmall, styles.scannerHint]}>
        Наведите камеру на QR-код со старого устройства
      </Text>
      <TouchableOpacity onPress={() => setPhase('enter-code')}>
        <Text style={styles.link}>Вставить ссылку вручную</Text>
      </TouchableOpacity>
      <TouchableOpacity onPress={onSwitch}>
        <Text style={styles.link}>Это старое устройство? Создать сопряжение</Text>
      </TouchableOpacity>
      {error ? <Text style={styles.error}>{error}</Text> : null}
    </View>
  );
}

// Код приходит полной ссылкой (/settings/pair/<id>?c=… или ?pair=…) или самим кодом.
function extractCode(raw) {
  if (!raw) return '';
  const trimmed = String(raw).trim();
  const match = trimmed.match(/[?&](?:pair|c)=([A-Za-z0-9_-]+)/);
  if (match) return match[1];
  if (/^[A-Za-z0-9_-]{20,}$/.test(trimmed)) return trimmed;
  return '';
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  container: { padding: 16, paddingBottom: 40 },
  qr: { width: 240, height: 240, alignSelf: 'center', marginVertical: 12, borderRadius: 8 },
  error: { color: colors.error[600], marginTop: 8 },
  link: { color: colors.primary[600], marginTop: 12, textDecorationLine: 'underline' },
  scannerContainer: { height: 320, borderRadius: 8, overflow: 'hidden', marginTop: 12 },
  scannerFrame: { ...StyleSheet.absoluteFillObject, borderWidth: 2, borderColor: 'rgba(255,255,255,0.6)', borderRadius: 8 },
  scannerHint: { marginTop: 8, textAlign: 'center' },
  transportTabs: { flexDirection: 'row', marginVertical: 12 },
  transportTab: {
    flex: 1,
    paddingVertical: 10,
    borderRadius: 8,
    borderWidth: 1,
    borderColor: colors.border.primary,
    alignItems: 'center',
    marginRight: 8,
  },
  transportTabActive: { backgroundColor: colors.primary[600], borderColor: colors.primary[600] },
  transportTabText: { color: colors.text.primary, fontSize: 14 },
  transportTabTextActive: { color: colors.text.primaryInverse, fontSize: 14, fontWeight: '600' },
});
