/**
 * MLS relay routes (RFC 9420), mounted under /api/mls behind auth and
 * requireFullAccount (guests have no device-bound MLS identity).
 */

const express = require('express');
const mlsRelayController = require('../controllers/mlsRelayController');

const router = express.Router();

router.post('/key-packages', mlsRelayController.publishKeyPackage);
router.get('/key-packages', mlsRelayController.listKeyPackages);
router.post('/key-packages/claim', mlsRelayController.claimKeyPackage);
router.post('/groups', mlsRelayController.createGroup);
router.get('/groups/:mlsGroupId', mlsRelayController.getGroup);
router.post('/groups/:mlsGroupId/messages', mlsRelayController.postMessage);
router.get('/groups/:mlsGroupId/messages', mlsRelayController.listMessages);
router.post('/messages/:messageId/ack', mlsRelayController.ackMessage);

module.exports = router;
