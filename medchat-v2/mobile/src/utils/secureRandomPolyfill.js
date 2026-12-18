/**
 * Ensures `globalThis.crypto.getRandomValues` exists on React Native, where
 * Hermes ships no Web Crypto global. tweetnacl and the MCF2 file crypto
 * (modules/medcore-crypto/src/fileCrypto.mjs) read random bytes from it.
 */
import * as Crypto from 'expo-crypto';

const g = typeof globalThis !== 'undefined' ? globalThis : global;

if (!g.crypto) g.crypto = {};
if (typeof g.crypto.getRandomValues !== 'function') {
  g.crypto.getRandomValues = (typedArray) => Crypto.getRandomValues(typedArray);
}
