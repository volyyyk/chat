/**
 * Authorization rules for money-moving operations.
 *
 * The project has no real payment provider: balances are topped up through a
 * "test balance". Those endpoints used to credit any amount to the caller's own
 * account without a payment behind it, which is money creation rather than a
 * payment. Crediting is therefore limited to system administrators unless a
 * deployment explicitly opts in to self-service top-ups
 * (ALLOW_SELF_SERVICE_TEST_DEPOSIT=true, e.g. a public demo). That opt-in is
 * ignored when NODE_ENV=production, so a stray variable on a production host
 * cannot reopen the endpoint.
 *
 * Refunds move money back out of the platform, so they are limited to system
 * administrators and to the clinic admin of the clinic that received the money.
 */

const { AppError } = require('../middleware/errorHandler');

const isSystemAdmin = (user) => !!user && user.role === 'system_admin';

const isSelfServiceTopUpEnabled = () =>
  process.env.NODE_ENV !== 'production' &&
  process.env.ALLOW_SELF_SERVICE_TEST_DEPOSIT === 'true';

/**
 * Throws unless the caller may add funds to a balance.
 * @param {object} req - Express request with req.user attached
 */
function assertCanCreditTestBalance(req) {
  if (isSystemAdmin(req.user) || isSelfServiceTopUpEnabled()) {
    return;
  }

  throw new AppError(
    'Balances can only be credited by an administrator',
    403,
    'FORBIDDEN'
  );
}

/**
 * @returns {boolean} true when the caller may refund the given transaction
 */
function canRefundTransaction(user, transaction) {
  if (!user || !transaction) return false;
  if (isSystemAdmin(user)) return true;
  if (user.role !== 'clinic_admin') return false;

  return (
    !!user.clinicId &&
    !!transaction.clinicId &&
    String(user.clinicId) === String(transaction.clinicId)
  );
}

function assertCanRefund(req, transaction) {
  if (!canRefundTransaction(req.user, transaction)) {
    throw new AppError(
      'Only an administrator can refund a transaction',
      403,
      'FORBIDDEN'
    );
  }
}

/**
 * A refund row is a completed transaction as well, so without this rule it can
 * be refunded again: the balance is credited a second time with no capture
 * behind it. That is money creation, not a reversal.
 * @param {object} transaction - the row the caller wants to refund
 */
function assertRefundableTransaction(transaction) {
  if (transaction && transaction.type === 'refund') {
    throw new AppError(
      'A refund transaction cannot be refunded',
      400,
      'VALIDATION_ERROR'
    );
  }
}

/**
 * A refund may not exceed what the original transaction captured and has not
 * already paid back. Partial refunds are allowed: the remainder stays
 * refundable until the full amount has been returned.
 * @param {object} transaction - the original transaction
 * @param {number} [requestedAmount] - omit to refund everything still owed
 * @param {number} [alreadyRefunded] - sum of refunds already paid out for it
 * @returns {number} the validated refund amount
 */
function assertRefundableAmount(transaction, requestedAmount, alreadyRefunded = 0) {
  const original = Number(transaction.amount);
  const refunded = Number(alreadyRefunded) || 0;
  const remaining = original - refunded;
  const amount =
    requestedAmount === undefined || requestedAmount === null
      ? remaining
      : Number(requestedAmount);

  if (remaining <= 0) {
    throw new AppError(
      'Transaction has already been fully refunded',
      400,
      'VALIDATION_ERROR'
    );
  }

  if (!Number.isFinite(amount) || amount <= 0) {
    throw new AppError('Refund amount must be positive', 400, 'VALIDATION_ERROR');
  }

  if (Number.isFinite(original) && amount > remaining) {
    throw new AppError(
      'Refund amount cannot exceed the original transaction amount',
      400,
      'VALIDATION_ERROR'
    );
  }

  return amount;
}

module.exports = {
  isSystemAdmin,
  isSelfServiceTopUpEnabled,
  assertCanCreditTestBalance,
  canRefundTransaction,
  assertCanRefund,
  assertRefundableTransaction,
  assertRefundableAmount,
};
