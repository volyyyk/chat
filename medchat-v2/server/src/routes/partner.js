'use strict';

/**
 * Partner API routes (API-key authenticated, not session based).
 * GET    /api/partner/me                  — key owner profile
 * GET    /api/partner/appointments        — scoped appointment list (read)
 * GET    /api/partner/patients            — distinct patients in scope (read)
 * GET    /api/partner/patients/:id/fhir   — FHIR R4 Patient/$everything (read)
 */

const express = require('express');
const { partnerAuth } = require('../middleware/partnerAuth');
const PartnerController = require('../controllers/partnerController');

const router = express.Router();

router.use(partnerAuth('read'));

router.get('/me', PartnerController.me);
router.get('/appointments', PartnerController.appointments);
router.get('/patients', PartnerController.patients);
router.get('/patients/:id/fhir', PartnerController.patientFhir);

module.exports = router;
