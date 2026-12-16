/**
 * Перенос данных между собственными устройствами напрямую, без сервера:
 * Android — Wi-Fi Direct + TCP, iOS — MultipeerConnectivity (TLS .required).
 * Транспорт даёт нативный модуль LoomedDirect; шифрование снимка, проверка
 * SHA-512 и восстановление — те же, что у relay-переноса (transferService).
 *
 * Возобновление: принимающая сторона хранит частичный файл по destPath и
 * при повторном подключении продолжает с его размера (см. нативные модули).
 */
import * as FileSystem from 'expo-file-system/legacy';
import { Platform, PermissionsAndroid } from 'react-native';
import {
  DIRECT_TRANSPORTS,
  buildDirectQr,
  parseDirectQr,
  directTransportPlan,
} from '../../modules/loomed-direct/src/directProtocol';
import { getDirectNative } from '../../modules/loomed-direct/src/index';
import { bytesToBase64, base64ToBytes } from './e2eCryptoService';
import {
  exportLocalSnapshot,
  encryptSnapshot,
  decryptBlob,
  restoreLocalSnapshot,
  sha512Hex,
} from './transferService';
import { createTraceId, traceEvent } from './trace';

export function directCapabilities() {
  const native = getDirectNative();
  const platform = Platform.OS;
  const wifiDirectSupported = platform === 'android' && Boolean(native && native.isSupported());
  const multipeerSupported = platform === 'ios' && Boolean(native);
  return {
    native,
    platform,
    available: Boolean(native),
    wifiDirectSupported,
    multipeerSupported,
    transports: directTransportPlan({ platform, wifiDirectSupported, multipeerSupported }),
  };
}

export async function ensureDirectPermissions() {
  if (Platform.OS !== 'android') return true;
  const permission = Platform.Version >= 33
    ? PermissionsAndroid.PERMISSIONS.NEARBY_WIFI_DEVICES
    : PermissionsAndroid.PERMISSIONS.ACCESS_FINE_LOCATION;
  if (!permission) return true;
  if (await PermissionsAndroid.check(permission)) return true;
  const result = await PermissionsAndroid.request(permission);
  return result === PermissionsAndroid.RESULTS.GRANTED;
}

export function directDestinationPath() {
  return FileSystem.cacheDirectory + 'loomed-direct-' + Date.now() + '.bin';
}

/**
 * Старое устройство: собрать зашифрованный снимок в файл и QR с ключом.
 * Ключ шифрования уходит только в QR, транспорт несёт лишь шифротекст.
 */
export async function prepareDirectSend(userId) {
  const traceId = createTraceId('dtr');
  try {
    const { snapshot, manifest } = await exportLocalSnapshot(userId);
    const encrypted = encryptSnapshot(snapshot);
    const path = FileSystem.cacheDirectory + 'loomed-direct-' + Date.now() + '.bin';
    await FileSystem.writeAsStringAsync(path, encrypted.payloadB64, {
      encoding: FileSystem.EncodingType.Base64,
    });
    const qrValue = buildDirectQr({
      keyB64: encrypted.keyB64,
      sha512: encrypted.sha512,
      size: encrypted.totalBytes,
    });
    traceEvent({
      traceId,
      component: 'transfer',
      eventType: 'direct.prepared',
      result: 'ok',
      metadata: {
        transport: 'direct',
        chats: manifest.chats,
        messages: manifest.messages,
        files: manifest.files,
        bytes: encrypted.totalBytes,
      },
    });
    return {
      traceId,
      path,
      qrValue,
      manifest,
      totalBytes: encrypted.totalBytes,
      cleanup: async () => {
        try {
          await FileSystem.deleteAsync(path, { idempotent: true });
        } catch {
          // Временный файл удалится системой.
        }
      },
    };
  } catch (error) {
    traceEvent({
      traceId,
      component: 'transfer',
      eventType: 'direct.prepare',
      result: 'error',
      errorCode: 'DIRECT_PREPARE_FAILED',
    });
    throw error;
  }
}

export async function sendDirectFile(native, connectionId, prepared) {
  try {
    const bytes = await native.sendFile(connectionId, prepared.path);
    traceEvent({
      traceId: prepared.traceId,
      component: 'transfer',
      eventType: 'direct.sent',
      result: 'ok',
      metadata: {
        transport: native.wifiDirect ? DIRECT_TRANSPORTS.ANDROID : DIRECT_TRANSPORTS.IOS,
        bytes: Number(bytes),
      },
    });
    return { bytes: Number(bytes), manifest: prepared.manifest };
  } catch (error) {
    traceEvent({
      traceId: prepared.traceId,
      component: 'transfer',
      eventType: 'direct.send',
      result: 'error',
      errorCode: 'DIRECT_SEND_FAILED',
    });
    throw error;
  }
}

/**
 * Новое устройство: принять файл по прямому каналу, проверить SHA-512
 * шифротекста, расшифровать и восстановить чаты, сообщения, файлы и ключи.
 * При обрыве частичный файл остаётся, повторный вызов продолжит с его размера.
 */
export async function receiveDirectFile({ native, connectionId, qrValue, destPath }) {
  const parsedQr = parseDirectQr(qrValue);
  if (!parsedQr) {
    throw new Error('Повреждённый QR прямой передачи');
  }
  const traceId = createTraceId('dtr');
  const target = destPath || directDestinationPath();
  try {
    await native.receiveFile(connectionId, target, parsedQr.size);
    const payloadB64 = await FileSystem.readAsStringAsync(target, {
      encoding: FileSystem.EncodingType.Base64,
    });
    const wire = base64ToBytes(payloadB64);
    if (wire.length !== parsedQr.size || sha512Hex(wire) !== parsedQr.sha512) {
      await FileSystem.deleteAsync(target, { idempotent: true }).catch(() => {});
      throw new Error('Файл переноса повреждён (не совпала контрольная сумма)');
    }
    const { parsed } = decryptBlob(bytesToBase64(wire), parsedQr.keyB64);
    const restored = await restoreLocalSnapshot(parsed);
    await FileSystem.deleteAsync(target, { idempotent: true }).catch(() => {});
    traceEvent({
      traceId,
      component: 'transfer',
      eventType: 'direct.received',
      result: 'ok',
      metadata: {
        chats: restored.chats,
        messages: restored.messages,
        files: restored.files,
        leftOnOldDevice: restored.leftOnOldDevice,
        impossibleToRestore: restored.impossibleToRestore,
      },
    });
    return {
      traceId,
      report: {
        transferred: {
          chats: restored.chats,
          messages: restored.messages,
          files: restored.files,
          fileBytes: restored.fileBytes,
          settings: restored.settings,
        },
        leftOnOldDevice: restored.leftOnOldDevice,
        skippedFiles: restored.skippedFiles,
        unavailableFiles: restored.unavailableFiles,
        impossibleToRestore: restored.impossibleToRestore,
      },
    };
  } catch (error) {
    traceEvent({
      traceId,
      component: 'transfer',
      eventType: 'direct.receive',
      result: 'error',
      errorCode: 'DIRECT_RECEIVE_FAILED',
    });
    throw error;
  }
}
