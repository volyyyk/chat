'use strict';

/**
 * Virtual waiting room routes
 * POST  /api/waiting-room/join       — patient joins the queue
 * GET   /api/waiting-room/my         — patient's active queue entry
 * GET   /api/waiting-room/queue      — staff queue ordered by triage
 * POST  /api/waiting-room/:id/call   — staff calls the patient
 * PATCH /api/waiting-room/:id/status — lifecycle transition
 */

const express = require('express');
const WaitingRoomController = require('../controllers/waitingRoomController');

const router = express.Router();

router.post('/join', WaitingRoomController.join);
router.get('/my', WaitingRoomController.my);
router.get('/queue', WaitingRoomController.queue);
router.post('/:id/call', WaitingRoomController.call);
router.patch('/:id/status', WaitingRoomController.updateStatus);

module.exports = router;
