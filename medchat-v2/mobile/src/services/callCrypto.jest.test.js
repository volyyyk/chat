/**
 * Криптография звонка на мобильном: совпадение с веб-векторами и стойкость кадров.
 */
const {
  bytesToBase64,
  base64ToBytes,
  utf8Encode,
  deriveCallSession,
  computeSas,
  createFrameCipher,
} = require('./callCrypto');

const keyB64 = (fill) => bytesToBase64(new Uint8Array(32).fill(fill));

describe('callCrypto (mobile) совместим с web', () => {
  test('X25519 + HKDF дают те же ключи и SAS, что и веб-модуль', () => {
    const secA = keyB64(1);
    const secB = keyB64(2);
    const pubA = 'pOCSkrZRwni5dyxWn1+puxPZBrRqtoyd+dwrRAn4ogk=';
    const pubB = 'zo060cy2M+x7cMF4FKXHbs0CloUFDTRHRboFhw5YfVk=';

    const caller = deriveCallSession({
      callId: 'call_cross_1',
      role: 'caller',
      mySecretKey: secA,
      peerPublicKey: pubB,
    });
    const callee = deriveCallSession({
      callId: 'call_cross_1',
      role: 'callee',
      mySecretKey: secB,
      peerPublicKey: pubA,
    });

    expect(caller.sas).toBe('679 062');
    expect(callee.sas).toBe('679 062');
    expect(bytesToBase64(caller.sendKeys.audio)).toBe('2J60d61bq7OrRtuWUMg9HIuIL6HwKhRvPFp2jNWR4po=');
    expect(bytesToBase64(callee.sendKeys.audio)).toBe('3mBZrS0j09dFfP8JzHR2Zq9LQvQ+cfzRnMuJgfvGNF4=');
    expect(bytesToBase64(callee.recvKeys.audio)).toBe(bytesToBase64(caller.sendKeys.audio));
    expect(bytesToBase64(caller.recvKeys.video)).toBe(bytesToBase64(callee.sendKeys.video));
  });

  test('SAS стабилен при любом порядке публичных ключей', () => {
    const a = computeSas({ callId: 'call_x', publicKeys: ['aaa', 'bbb'] });
    const b = computeSas({ callId: 'call_x', publicKeys: ['bbb', 'aaa'] });
    expect(a).toBe(b);
    expect(a).toMatch(/^\d{3} \d{3}$/);
  });

  test('кадры: шифрование/расшифровка, защита от повтора и подмены', () => {
    const key = new Uint8Array(32).fill(7);
    const sender = createFrameCipher({ key, callId: 'call_1', kind: 'audio' });
    const receiver = createFrameCipher({ key, callId: 'call_1', kind: 'audio' });
    const frame = sender.encrypt(new Uint8Array([10, 20, 30, 40]));
    expect(frame.length).toBe(12 + 16 + 4);
    expect(Array.from(receiver.decrypt(frame))).toEqual([10, 20, 30, 40]);

    expect(() => receiver.decrypt(frame)).toThrow('CALL_FRAME_REPLAY');

    const next = sender.encrypt(new Uint8Array([1, 2, 3]));
    const tampered = new Uint8Array(next);
    tampered[tampered.length - 1] ^= 0xff;
    expect(() => receiver.decrypt(tampered)).toThrow('CALL_FRAME_AUTH_FAILED');
  });

  test('base64 и UTF-8 кодируют кириллицу без TextEncoder', () => {
    const text = 'Звонок LOOMED — тест';
    const bytes = utf8Encode(text);
    expect(base64ToBytes(bytesToBase64(bytes))).toEqual(bytes);
    expect(utf8Encode('abc')).toEqual(new Uint8Array([97, 98, 99]));
  });
});
