import native from './native.js';
import { createMedcoreCrypto } from './crypto.js';

export { bytesToBase64, base64ToBytes, MedcoreCryptoError, ERROR_CODES, createMedcoreCrypto } from './crypto.js';
export const { OlmAccount, OlmSession, mlsInvoke } = createMedcoreCrypto(native);
