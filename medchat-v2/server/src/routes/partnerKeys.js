'use strict';

/**
 * Partner API key management routes (session authenticated).
 * POST   /api/partner/keys        — create a key (raw key returned once)
 * GET    /api/partner/keys        — list own keys
 * DELETE /api/partner/keys/:id    — revoke a key
 */

const express = require('express');
const PartnerKeysController = require('../controllers/partnerKeysController');

const router = express.Router();

router.post('/', PartnerKeysController.create);
router.get('/', PartnerKeysController.list);
router.delete('/:id', PartnerKeysController.revoke);

module.exports = router;
