/**
 * Device registration for push notifications.
 * POST /api/devices { deviceId, deviceType, pushToken?, deviceName?, osVersion?, appVersion? }
 */

const express = require('express');
const models = require('../models');
const { Op } = require('sequelize');

const router = express.Router();

const DEVICE_TYPES = ['ios', 'android', 'web', 'other'];

router.post('/', async (req, res, next) => {
  try {
    const { deviceId, deviceType, pushToken, deviceName, osVersion, appVersion } = req.body || {};
    if (!deviceId || typeof deviceId !== 'string' || deviceId.length > 255) {
      return res.status(400).json({ success: false, message: 'deviceId is required', code: 'VALIDATION_ERROR' });
    }
    const values = {
      deviceType: DEVICE_TYPES.includes(deviceType) ? deviceType : 'other',
      pushToken: pushToken ? String(pushToken).slice(0, 500) : null,
      deviceName: deviceName ? String(deviceName).slice(0, 255) : null,
      osVersion: osVersion ? String(osVersion).slice(0, 50) : null,
      appVersion: appVersion ? String(appVersion).slice(0, 50) : null,
      isActive: true,
      lastActiveAt: new Date(),
    };
    // A physical push token belongs to one active account at a time.
    // Prevent notifications for a previous account after a shared-device switch.
    if (values.pushToken) {
      await models.Device.update(
        { isActive: false, pushToken: null },
        { where: { pushToken: values.pushToken, userId: { [Op.ne]: req.user.id } } }
      );
    }

    // One row per (user, device): re-registering updates the push token.
    const [device, created] = await models.Device.findOrCreate({
      where: { userId: req.user.id, deviceId },
      defaults: values,
    });
    if (!created) await device.update(values);
    res.status(created ? 201 : 200).json({ success: true, deviceId: device.id });
  } catch (err) {
    next(err);
  }
});


/**
 * Disable a push token for the authenticated user's own device.
 * DELETE /api/devices/:deviceId
 */
router.delete('/:deviceId', async (req, res, next) => {
  try {
    const { deviceId } = req.params;
    if (!deviceId || deviceId.length > 255) {
      return res.status(400).json({ success: false, message: 'Invalid deviceId', code: 'VALIDATION_ERROR' });
    }

    const [updatedCount] = await models.Device.update(
      { isActive: false, pushToken: null, lastActiveAt: new Date() },
      { where: { userId: req.user.id, deviceId } }
    );

    if (!updatedCount) {
      return res.status(404).json({ success: false, message: 'Device not found', code: 'DEVICE_NOT_FOUND' });
    }

    return res.json({ success: true, deviceId, isActive: false });
  } catch (err) {
    next(err);
  }
});

module.exports = router;
