'use strict';

/**
 * Payment gateway routes
 * GET  /api/payments/gateway/providers — configured providers (no secrets)
 * POST /api/payments/gateway/checkout  — open a hosted checkout
 */

const express = require('express');
const PaymentGatewayController = require('../controllers/paymentGatewayController');

const router = express.Router();

router.get('/providers', PaymentGatewayController.providers);
router.post('/checkout', PaymentGatewayController.checkout);

module.exports = router;
