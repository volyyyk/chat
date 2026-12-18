'use strict';

/**
 * Insurance claim routes
 * GET   /api/insurance-claims      — list claims visible to the user
 * POST  /api/insurance-claims      — submit a claim
 * GET   /api/insurance-claims/:id  — single claim
 * PATCH /api/insurance-claims/:id/review — staff status transition
 */

const express = require('express');
const InsuranceController = require('../controllers/insuranceController');

const router = express.Router();

router.get('/', InsuranceController.list);
router.post('/', InsuranceController.create);
router.get('/:id', InsuranceController.getOne);
router.patch('/:id/review', InsuranceController.review);

module.exports = router;
