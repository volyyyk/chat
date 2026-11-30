'use strict';

jest.mock('../src/models', () => ({
  Chat: { findOne: jest.fn() },
  User: { findOne: jest.fn() },
  Notification: { create: jest.fn() },
}));

const models = require('../src/models');
const NotificationService = require('../src/services/notificationService');

describe('NotificationService provider delivery contracts', () => {
  beforeEach(() => jest.clearAllMocks());

  test('does not claim push notifications were sent without a provider', async () => {
    const result = await NotificationService.sendPushNotification(['user-1'], 'title', 'private body');
    expect(result).toEqual(expect.objectContaining({
      success: false,
      configured: false,
      sentCount: 0,
      recipientCount: 1,
    }));
    expect(models.Notification.create).not.toHaveBeenCalled();
  });

  test('does not claim email or SMS delivery without providers', async () => {
    const email = await NotificationService.sendEmail(['user-1'], 'subject', '<p>body</p>');
    const sms = await NotificationService.sendSMS(['+10000000000'], 'message');

    expect(email).toEqual(expect.objectContaining({ success: false, configured: false, sentCount: 0 }));
    expect(sms).toEqual(expect.objectContaining({ success: false, configured: false, sentCount: 0 }));
    expect(models.Notification.create).not.toHaveBeenCalled();
  });

  test('persists one in-app message notification while reporting push as unavailable', async () => {
    models.Chat.findOne.mockResolvedValue({
      doctor: { id: 'doctor-1' },
      patient: { id: 'patient-1' },
    });
    models.User.findOne.mockResolvedValue({
      id: 'doctor-1',
      firstName: 'Test',
      lastName: 'Doctor',
    });
    models.Notification.create.mockResolvedValue({ id: 'notification-1' });

    const result = await NotificationService.sendMessageNotification(
      'chat-1',
      'message-1',
      'doctor-1',
      ''
    );

    expect(result.success).toBe(true);
    expect(result.inAppCount).toBe(1);
    expect(result.pushResult).toEqual(expect.objectContaining({ success: false, configured: false }));
    expect(models.Notification.create).toHaveBeenCalledTimes(1);
    expect(models.Notification.create).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'patient-1',
      type: 'message',
      status: 'delivered',
      deliveredAt: expect.any(Date),
    }));
  });
});
