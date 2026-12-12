/**
 * Notification routes (used by the React Native client).
 * Static paths are declared before '/:id' so they are not captured as an id.
 */

const express = require('express');
const NotificationService = require('../services/notificationService');

const router = express.Router();

const asyncRoute = (fn) => (req, res, next) => Promise.resolve(fn(req, res, next)).catch(next);

// GET /api/notifications?page&limit&status&type&unreadOnly
router.get('/', asyncRoute(async (req, res) => {
  const { page, limit, status, type, unreadOnly } = req.query;
  const result = await NotificationService.getUserNotifications(req.user.id, {
    page: Math.max(parseInt(page, 10) || 1, 1),
    limit: Math.min(Math.max(parseInt(limit, 10) || 20, 1), 100),
    status,
    type,
    unreadOnly: unreadOnly === 'true',
  });
  res.status(result.success ? 200 : 500).json(result);
}));

// GET /api/notifications/unread-count
router.get('/unread-count', asyncRoute(async (req, res) => {
  res.json(await NotificationService.getUnreadCount(req.user.id));
}));

// PUT /api/notifications/mark-all-read
router.put('/mark-all-read', asyncRoute(async (req, res) => {
  const result = await NotificationService.markAllAsRead(req.user.id);
  res.status(result.success === false ? 500 : 200).json(result);
}));

// POST /api/notifications/send-test (own account only; test mode helper)
router.post('/send-test', asyncRoute(async (req, res) => {
  const result = await NotificationService.sendPushNotification(
    [req.user.id], 'MedChat', 'Тестовое уведомление', { test: true }
  );
  const status = result.configured === false
    ? 503
    : (result.deviceCount === 0 ? 409 : (result.success ? 200 : 502));
  res.status(status).json(result);
}));

// PUT /api/notifications/:id/read
router.put('/:id/read', asyncRoute(async (req, res) => {
  const result = await NotificationService.markAsRead(req.params.id, req.user.id);
  res.status(result.success ? 200 : 404).json(result);
}));

// DELETE /api/notifications/:id
router.delete('/:id', asyncRoute(async (req, res) => {
  const result = await NotificationService.deleteNotification(req.params.id, req.user.id);
  res.status(result.success ? 200 : 404).json(result);
}));

module.exports = router;
