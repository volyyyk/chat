'use strict';

/**
 * RPM / wearable vitals routes
 * GET    /api/vitals            — measurements for a patient
 * POST   /api/vitals            — add a manual measurement
 * POST   /api/vitals/import     — bulk import from a wearable export
 * GET    /api/vitals/summary    — aggregated stats and flagged readings
 * DELETE /api/vitals/:id        — remove a measurement
 */

const express = require('express');
const VitalsController = require('../controllers/vitalsController');

const router = express.Router();

router.get('/', VitalsController.list);
router.post('/', VitalsController.create);
router.post('/import', VitalsController.importWearable);
router.get('/summary', VitalsController.summary);
router.delete('/:id', VitalsController.remove);

module.exports = router;
