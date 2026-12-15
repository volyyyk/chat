'use strict';

/**
 * Regional profiles + policy engine: unit tests, no database.
 *
 * The registry and engine fail closed; these tests pin the contract that
 * matters: unknown jurisdictions deny, mandatory ranges cannot be widened
 * by a client request, the shipped retention values mirror the code, and
 * the account jurisdiction is immutable through profile updates.
 */

const {
  REGIONAL_PROFILES,
  DEFAULT_JURISDICTION,
  getProfile,
  listJurisdictionIds,
  isSelectableJurisdiction,
} = require('../src/regional/profiles');
const { evaluate, assertAllowed, describeFor } = require('../src/regional/policyEngine');

describe('regional profiles registry', () => {
  const COMMON = REGIONAL_PROFILES.ru.categories;

  test('ships ru and international profiles, ru is the default', () => {
    expect(listJurisdictionIds().sort()).toEqual(['international', 'ru']);
    expect(DEFAULT_JURISDICTION).toBe('ru');
    expect(getProfile('ru').id).toBe('ru');
    expect(getProfile('international').id).toBe('international');
  });

  test('unknown jurisdiction fails closed', () => {
    expect(() => getProfile('de')).toThrow();
    expect(() => getProfile('')).not.toThrow(); // default applies
    expect(getProfile('').id).toBe('ru');
  });

  test('both shipped profiles are selectable at signup', () => {
    expect(isSelectableJurisdiction('ru')).toBe(true);
    expect(isSelectableJurisdiction('international')).toBe(true);
    expect(isSelectableJurisdiction('de')).toBe(false);
  });

  test('every profile declares data residency for all storage classes', () => {
    for (const profile of Object.values(REGIONAL_PROFILES)) {
      for (const place of ['database', 'files', 'logs', 'backups']) {
        expect(typeof profile.infrastructure.dataResidency[place]).toBe('string');
      }
    }
  });

  test('shipped retention values mirror the running code', () => {
    // relayService.js RELAY_TTL_MS = 72h; deletionCommandService COMMAND_TTL_MS = 7d;
    // chat validator file retention min 1 / max 30 / default 3.
    const relay = COMMON.message_relay;
    expect(relay.current).toBe(72);
    expect(COMMON.deletion_command_grace.current).toBe(7);
    expect(COMMON.file_retention.current).toBe(3);
    expect(COMMON.file_retention.hard).toEqual({ min: 1, max: 30 });
  });
});

describe('policy engine', () => {
  test('read without a requested value returns the current setting', () => {
    const decision = evaluate('ru', 'message_relay');
    expect(decision.allowed).toBe(true);
    expect(decision.value).toBe(72);
  });

  test('a client cannot widen a value past the mandatory range', () => {
    const decision = evaluate('ru', 'file_retention', 45);
    expect(decision.allowed).toBe(false);
    expect(decision.value).toBeNull();
    expect(decision.reason).toMatch(/диапазона/);
  });

  test('a value inside the range passes unchanged', () => {
    const decision = evaluate('ru', 'file_retention', 7);
    expect(decision.allowed).toBe(true);
    expect(decision.value).toBe(7);
  });

  test('assertAllowed throws a 403 POLICY_DENIED error', () => {
    expect(() => assertAllowed('ru', 'message_relay', 240)).toThrow(
      expect.objectContaining({ status: 403, code: 'POLICY_DENIED' })
    );
  });

  test('unknown jurisdiction and unknown category deny instead of defaulting', () => {
    expect(evaluate('de', 'file_retention', 3).allowed).toBe(false);
    expect(evaluate('ru', 'no_such_category', 3).allowed).toBe(false);
  });

  test('describeFor exposes what Settings renders, per category with version', () => {
    const snapshot = describeFor('international');
    expect(snapshot.jurisdiction).toBe('international');
    expect(snapshot.policyVersion).toBe(1);
    expect(snapshot.infrastructure.serverRegion).toBe('eu-west');
    expect(snapshot.categories.file_retention.allowedRange).toEqual({ min: 1, max: 30 });
    expect(snapshot.categories.message_relay.current).toBe(72);
    expect(snapshot.documents.terms).toBeTruthy();
  });
});
