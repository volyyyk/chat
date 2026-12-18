'use strict';

/**
 * FHIR R4 export routes
 * GET /api/fhir/metadata                — CapabilityStatement
 * GET /api/fhir/Patient/:id/$everything — patient resource bundle
 */

const express = require('express');
const FhirController = require('../controllers/fhirController');

const router = express.Router();

router.get('/metadata', FhirController.metadata);
router.get('/Patient/:id/\\$everything', FhirController.patientEverything);

module.exports = router;
