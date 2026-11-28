/**
 * Device registration for push notifications.
 * POST /api/devices { deviceId, deviceType, pushToken?, deviceName?, osVersion?, appVersion? }
 */

const express = require('express');
const models = require('../models');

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

module.exports = router;
