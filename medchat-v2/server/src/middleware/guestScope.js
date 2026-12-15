'use strict';

/**
 * Guest scope guard.
 *
 * A guest patient exists to talk to the doctor who invited them and to
 * nothing else. The account row is a normal `patient` for foreign keys, but
 * it must never reach discovery, scheduling, billing, backups, devices or
 * prescriptions: those screens list other people's data and belong to a
 * verified account.
 *
 * Mounted per router (see src/index.js), not per handler, so a new endpoint
 * added to a protected router inherits the guard.
 */

const { AppError } = require('./errorHandler');

const GUEST_FORBIDDEN_ROUTES = Object.freeze([
  'doctors',
  'patients',
  'appointments',
  'reviews',
  'reminders',
  'payments',
  'transactions',
  'backups',
  'devices',
  'keys',
  'eprescriptions',
  'clinics',
  'notifications/preferences',
]);

function requireFullAccount() {
  return (req, res, next) => {
    if (req.user && req.user.isGuest) {
      return next(
        new AppError(
          'Гостевой доступ ограничен перепиской с пригласившим врачом. Создайте аккаунт, чтобы открыть остальные разделы.',
          403,
          'GUEST_SCOPE_LIMITED'
        )
      );
    }
    return next();
  };
}

/**
 * Guest scope for the key registry, mounted on /api/keys.
 *
 * A guest device still needs its own E2EE identity: without a published key
 * the client cannot encrypt and refuses to send. Publishing that identity is
 * therefore allowed, while listing, revoking, backing up and safety-number
 * verification stay closed - they belong to a verified account. The list is an
 * allow-list, so an endpoint added later inherits the closed default.
 */
const GUEST_KEY_ALLOWED = Object.freeze([
  /^POST \/$/,
  /^POST \/olm$/,
  /^GET \/olm\/[^/]+\/otk-count$/,
]);

function guestKeyScope() {
  return (req, res, next) => {
    if (!req.user || !req.user.isGuest) return next();
    const route = `${req.method} ${(req.path || '/').replace(/\/+$/, '') || '/'}`;
    if (GUEST_KEY_ALLOWED.some((pattern) => pattern.test(route))) return next();
    return next(
      new AppError(
        'Гостевой доступ ограничен перепиской с пригласившим врачом. Создайте аккаунт, чтобы открыть остальные разделы.',
        403,
        'GUEST_SCOPE_LIMITED'
      )
    );
  };
}

/**
 * Chat-level check for guests: a guest may only touch chats their invitation
 * created. Controllers already scope by membership; this is a second,
 * explicit rule that survives a future controller refactor.
 */
function guestChatFilter(req) {
  if (!req.user || !req.user.isGuest) return null;
  return { guestOnly: true };
}

module.exports = { GUEST_FORBIDDEN_ROUTES, requireFullAccount, guestKeyScope, guestChatFilter };
