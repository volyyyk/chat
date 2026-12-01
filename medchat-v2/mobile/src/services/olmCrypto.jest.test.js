import { ALG, olmFlag, chooseAlg, planEncryption } from './olmCrypto';

const key = (userId, extra = {}) => ({
  userId,
  keyId: `${userId}:1`,
  algorithm: ALG,
  publicKey: `pub-${userId}`,
  ...extra,
});

describe('olmFlag', () => {
  it('включается только по явному true/1/"1"/"true"', () => {
    expect(olmFlag(true)).toBe(true);
    expect(olmFlag(1)).toBe(true);
    expect(olmFlag('1')).toBe(true);
    expect(olmFlag('true')).toBe(true);
    expect(olmFlag('yes')).toBe(false);
    expect(olmFlag(undefined, undefined)).toBe(false);
    expect(olmFlag(false, 'off')).toBe(false);
  });
});

describe('chooseAlg', () => {
  it('падает на x25519-box при пустом реестре', () => {
    expect(chooseAlg([], ['a'])).toBe('x25519-box');
    expect(chooseAlg(null, ['a'])).toBe('x25519-box');
  });

  it('выбирает olm-v1 только если у всех участников есть активный ключ', () => {
    expect(chooseAlg([key('a'), key('b')], ['a', 'b'])).toBe(ALG);
  });

  it('откатывается, если участник вообще без ключа', () => {
    expect(chooseAlg([key('a')], ['a', 'b'])).toBe('x25519-box');
  });

  it('откатывается на деактивированном или чужом алгоритме', () => {
    expect(chooseAlg([key('a', { isActive: false })], ['a'])).toBe('x25519-box');
    expect(chooseAlg([key('a', { algorithm: 'x25519-box' })], ['a'])).toBe('x25519-box');
  });
});

describe('planEncryption', () => {
  it('без нативного модуля всегда x25519-box', () => {
    const plan = planEncryption(['a'], [key('a')], false);
    expect(plan.alg).toBe('x25519-box');
    expect(plan.complete).toBe(false);
  });

  it('берёт самый свежий ключ участника и считает план полным', () => {
    const plan = planEncryption(['a', 'b'], [key('a'), key('a', { keyId: 'a:2', publicKey: 'pub-a2' }), key('b')], true);
    expect(plan.alg).toBe(ALG);
    expect(plan.latest.a.publicKey).toBe('pub-a2');
    expect(plan.complete).toBe(true);
  });

  it('план неполный, если у участника нет ключа нужного алгоритма', () => {
    const plan = planEncryption(['a', 'b'], [key('a'), key('b', { algorithm: 'x25519-box' })], true);
    expect(plan.alg).toBe('x25519-box');
    expect(plan.complete).toBe(false);
  });

  it('дедуплицирует участников', () => {
    const plan = planEncryption(['a', 'a', 'a'], [key('a')], false);
    expect(plan.participants).toEqual(['a']);
  });
});
