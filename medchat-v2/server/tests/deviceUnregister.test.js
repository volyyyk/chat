'use strict';

jest.mock('../src/models', () => ({
  Device: { update: jest.fn(), findOrCreate: jest.fn() },
}));

const express = require('express');
const request = require('supertest');
const models = require('../src/models');
const { Op } = require('sequelize');
const devicesRouter = require('../src/routes/devices');

const app = express();
app.use(express.json());
app.use((req, res, next) => {
  req.user = { id: 'user-1' };
  next();
});
app.use('/api/devices', devicesRouter);

describe('POST /api/devices account ownership', () => {
  beforeEach(() => jest.clearAllMocks());

  test('deactivates the same push token for any previous account before registration', async () => {
    const device = { id: 'device-row-1', update: jest.fn() };
    models.Device.update.mockResolvedValue([1]);
    models.Device.findOrCreate.mockResolvedValue([device, false]);

    const response = await request(app).post('/api/devices').send({
      deviceId: 'expo-token-1',
      deviceType: 'android',
      pushToken: 'expo-token-1',
    });

    expect(response.status).toBe(200);
    expect(models.Device.update).toHaveBeenCalledWith(
      { isActive: false, pushToken: null },
      { where: { pushToken: 'expo-token-1', userId: { [Op.ne]: 'user-1' } } }
    );
    expect(models.Device.findOrCreate).toHaveBeenCalledWith(expect.objectContaining({
      where: { userId: 'user-1', deviceId: 'expo-token-1' },
    }));
  });
});

describe('DELETE /api/devices/:deviceId', () => {
  beforeEach(() => jest.clearAllMocks());

  test('deactivates and clears only the authenticated user device token', async () => {
    models.Device.update.mockResolvedValue([1]);

    const response = await request(app).delete('/api/devices/expo-token-1');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      success: true,
      deviceId: 'expo-token-1',
      isActive: false,
    });
    expect(models.Device.update).toHaveBeenCalledWith(
      expect.objectContaining({ isActive: false, pushToken: null, lastActiveAt: expect.any(Date) }),
      { where: { userId: 'user-1', deviceId: 'expo-token-1' } }
    );
  });

  test('does not disclose or modify a device belonging to another user', async () => {
    models.Device.update.mockResolvedValue([0]);

    const response = await request(app).delete('/api/devices/other-users-device');

    expect(response.status).toBe(404);
    expect(response.body.code).toBe('DEVICE_NOT_FOUND');
    expect(models.Device.update).toHaveBeenCalledWith(
      expect.any(Object),
      { where: { userId: 'user-1', deviceId: 'other-users-device' } }
    );
  });
});
