/**
 * LOOMED Trace routes, mounted under /api/trace behind auth and
 * requireFullAccount (guests have no diagnostic journal).
 */

const express = require('express');
const traceController = require('../controllers/traceController');

const router = express.Router();

router.post('/events', traceController.ingest);
router.get('/events', traceController.list);

module.exports = router;
