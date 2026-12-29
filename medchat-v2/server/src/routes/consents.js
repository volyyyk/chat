'use strict';

/**
 * Consent ledger routes (152-FZ)
 * GET  /api/consents                  — own consents
 * POST /api/consents                  — record a consent {type, version, fullName?, source?}
 * GET  /api/consents/patient/:patientId — patient ledger for treating staff
 * POST /api/consents/:id/withdraw     — withdraw own consent
 */

const express = require('express');
const ConsentController = require('../controllers/consentController');
const { authenticate } = require('../middleware/auth');

const router = express.Router();

router.use(authenticate());

router.get('/', ConsentController.listMine);
router.post('/', ConsentController.grant);
router.get('/patient/:patientId', ConsentController.patientConsents);
router.post('/:id/withdraw', ConsentController.withdraw);

module.exports = router;
