'use strict';

jest.mock('../src/models', () => ({
  Device: { update: jest.fn() },
}));

const express = require('express');
const request = require('supertest');
const models = require('../src/models');
const devicesRouter = require('../src/routes/devices');

const app = express();
app.use((req, res, next) => {
  req.user = { id: 'user-1' };
  next();
});
app.use('/api/devices', devicesRouter);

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
