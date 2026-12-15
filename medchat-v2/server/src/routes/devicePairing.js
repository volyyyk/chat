/**
 * Device Pairing Routes (spec §5.3).
 *
 * Mounted at /api/devices/pairing by src/index.js — deliberately BEFORE the
 * /api/devices mount, whose authenticate() would otherwise 401 the public
 * claim/exchange/poll (Express matches the /api/devices prefix first).
 * This router is self-contained: the push-notification device registry
 * lives in routes/devices.js and is untouched.
 *
 * Session-scoped routes carry authMiddleware.authenticate() +
 * guestScope.requireFullAccount() here. `claim`, `poll`, `exchange` and
 * `preview` must also answer devices that have no session yet; each is
 * gated by a secret the caller already holds (the one-time QR code or the
 * single-use bootstrap token) and carries the guest limiter — same abuse
 * profile: a stranger presents a secret string.
 */

const express = require('express');
const router = express.Router();

const { authenticate } = require('../middleware/auth');
const guestScope = require('../middleware/guestScope');
const { guestRateLimiter, storeFailureHandler } = require('../middleware/rateLimiter');
const devicePairingController = require('../controllers/devicePairingController');

const requireFullAccount = [authenticate(), guestScope.requireFullAccount()];
// Same abuse profile as the guest join/consume endpoints: a public endpoint
// that spends a DB lookup per presented secret string.
const pairingLimiter = [guestRateLimiter, storeFailureHandler];

router.post('/sessions', ...requireFullAccount, devicePairingController.createSession);
router.get(
  '/sessions/:id',
  ...requireFullAccount,
  devicePairingController.getStatus
);
router.post(
  '/sessions/:id/approve',
  ...requireFullAccount,
  devicePairingController.approve
);
router.post(
  '/sessions/:id/reject',
  ...requireFullAccount,
  devicePairingController.reject
);
router.get(
  '/sessions/:id/transfer-report',
  ...requireFullAccount,
  devicePairingController.getTransferReport
);
router.post(
  '/sessions/:id/transfer-report',
  ...requireFullAccount,
  devicePairingController.submitTransferReport
);

// Public: the new device is not signed in yet.
router.post('/claim', ...pairingLimiter, devicePairingController.claim);
router.post('/poll', ...pairingLimiter, devicePairingController.poll);
router.post('/exchange', ...pairingLimiter, devicePairingController.exchange);
router.post('/preview', ...pairingLimiter, devicePairingController.preview);

module.exports = router;
