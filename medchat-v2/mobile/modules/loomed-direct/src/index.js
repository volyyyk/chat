import { requireOptionalNativeModule } from 'expo-modules-core';

export {
  DIRECT_QR_PREFIX,
  DIRECT_PORT,
  DIRECT_HEADER_BYTES,
  DIRECT_CHUNK_BYTES,
  DIRECT_IOS_SERVICE_TYPE,
  DIRECT_TRANSPORTS,
  encodeUint64BE,
  decodeUint64BE,
  resumeOffsetFor,
  buildDirectQr,
  parseDirectQr,
  directTransportPlan,
  chunkRanges,
  DIRECT_GO_HOST,
  directLinkRole,
  normalizeDirectPeers,
} from './directProtocol.js';

let cached = null;
let loaded = false;

export function getDirectNative() {
  if (loaded) return cached;
  loaded = true;
  try {
    cached = requireOptionalNativeModule('LoomedDirect');
  } catch {
    cached = null;
  }
  return cached;
}

export function directEventEmitter(native) {
  if (!native) return null;
  const Ctor = globalThis.expo && globalThis.expo.EventEmitter;
  if (!Ctor) return null;
  return new Ctor(native);
}
