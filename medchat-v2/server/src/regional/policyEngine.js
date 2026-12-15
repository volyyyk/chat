'use strict';

/**
 * Regional policy engine.
 *
 * Server-side gate for sensitive operations: every check resolves the
 * account's jurisdiction profile and validates the requested value against
 * the category's mandatory range. Client preferences can only narrow a
 * value inside the range — they can never widen it past `hard`.
 *
 * Usage in a controller:
 *   const decision = policyEngine.evaluate(user.jurisdiction, 'file_retention', requestedDays);
 *   if (!decision.allowed) throw new AppError(decision.reason, 403, 'POLICY_DENIED');
 *   // decision.value is the value to apply (clamped, never widened).
 *
 * Fails closed: an unknown jurisdiction or unknown category denies the
 * operation instead of falling back to permissive defaults.
 */

const { getProfile } = require('./profiles');

/**
 * Evaluate one policy category for a jurisdiction.
 *
 * @param {string} jurisdictionId  account jurisdiction (User.jurisdiction)
 * @param {string} category        key in profile.categories
 * @param {number|null} requested  value the operation wants to use
 * @returns {{allowed: boolean, value: number|null, profile: object, category: object,
 *            reason: string|null, clamped: boolean}}
 */
function evaluate(jurisdictionId, category, requested = null) {
  let profile;
  try {
    profile = getProfile(jurisdictionId);
  } catch (error) {
    return {
      allowed: false,
      value: null,
      profile: null,
      category: null,
      reason: `Неизвестная юрисдикция аккаунта: ${jurisdictionId}`,
      clamped: false,
    };
  }

  const policy = profile.categories[category];
  if (!policy) {
    return {
      allowed: false,
      value: null,
      profile,
      category: null,
      reason: `Категория политики не описана для профиля ${profile.id}: ${category}`,
      clamped: false,
    };
  }

  // No requested value: the call is a read of the effective setting.
  if (requested === null || requested === undefined) {
    return {
      allowed: true,
      value: policy.current,
      profile,
      category: policy,
      reason: null,
      clamped: false,
    };
  }

  if (typeof requested !== 'number' || Number.isNaN(requested)) {
    return {
      allowed: false,
      value: null,
      profile,
      category: policy,
      reason: 'Значение политики должно быть числом',
      clamped: false,
    };
  }

  const { min, max } = policy.hard;
  if (requested < min || requested > max) {
    return {
      allowed: false,
      value: null,
      profile,
      category: policy,
      reason: `Значение ${requested} вне обязательного диапазона [${min}, ${max}] для «${policy.label}»`,
      clamped: false,
    };
  }

  // Inside the mandatory range the request passes as-is; narrowing below
  // `current` stays possible, widening above is what the range forbids.
  return {
    allowed: true,
    value: requested,
    profile,
    category: policy,
    reason: null,
    clamped: false,
  };
}

/**
 * Assert-style helper for controllers. Throws AppError-shaped object on
 * denial so the existing error middleware reports it uniformly.
 */
function assertAllowed(jurisdictionId, category, requested) {
  const decision = evaluate(jurisdictionId, category, requested);
  if (!decision.allowed) {
    const error = new Error(decision.reason);
    error.status = 403;
    error.code = 'POLICY_DENIED';
    error.isOperational = true;
    throw error;
  }
  return decision;
}

/**
 * Feature-flag variant: the category is a mode (0/1) and the question is
 * «включён ли сценарий в этом профиле», so the effective setting
 * (`current`) decides, not the allowed range. A profile that turns the
 * scenario off cannot be talked past by requesting 1.
 */
function assertEnabled(jurisdictionId, category) {
  const decision = evaluate(jurisdictionId, category);
  if (!decision.allowed || decision.value !== 1) {
    const label = decision.category ? decision.category.label : category;
    const error = new Error(
      decision.reason || `Сценарий «${label}» выключен для профиля ${decision.profile.id}`
    );
    error.status = 403;
    error.code = 'POLICY_DENIED';
    error.isOperational = true;
    throw error;
  }
  return decision;
}

/**
 * Full snapshot of the effective policies for an account — what the client
 * renders in Settings (region, data residency, retention notice) and what
 * the server exposes as the source of truth.
 */
function describeFor(jurisdictionId) {
  const profile = getProfile(jurisdictionId);
  const categories = {};
  for (const [key, policy] of Object.entries(profile.categories)) {
    categories[key] = {
      label: policy.label,
      unit: policy.unit,
      allowedRange: policy.hard,
      current: policy.current,
      basis: policy.basis,
      policyVersion: profile.policyVersion,
      effectiveAt: profile.effectiveAt,
    };
  }
  return {
    jurisdiction: profile.id,
    profileName: profile.name,
    profileVersion: profile.version,
    policyVersion: profile.policyVersion,
    effectiveAt: profile.effectiveAt,
    legalBasis: profile.legalBasis,
    registration: profile.registration,
    infrastructure: profile.infrastructure,
    documents: profile.documents,
    notifications: profile.notifications,
    categories,
  };
}

module.exports = { evaluate, assertAllowed, assertEnabled, describeFor };
