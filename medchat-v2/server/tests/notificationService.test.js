'use strict';

jest.mock('../src/models', () => ({
  Chat: { findOne: jest.fn() },
  User: { findOne: jest.fn() },
  Notification: { create: jest.fn() },
  Device: { findAll: jest.fn().mockResolvedValue([]), update: jest.fn() },
  Appointment: { findOne: jest.fn() },
  Doctor: {},
  Patient: {},
  Clinic: {},
}));

const models = require('../src/models');
const NotificationService = require('../src/services/notificationService');

describe('NotificationService provider delivery contracts', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    models.Device.findAll.mockResolvedValue([]);
    models.Device.update.mockResolvedValue([0]);
  });

  test('does not claim push notifications were sent when no device token exists', async () => {
    const result = await NotificationService.sendPushNotification(['user-1'], 'title', 'private body');
    expect(result).toEqual(expect.objectContaining({
      success: false,
      configured: true,
      sentCount: 0,
      recipientCount: 1,
    }));
    expect(models.Notification.create).not.toHaveBeenCalled();
  });

  test('loads only active recipient devices and deactivates expired Expo tokens', async () => {
    const expiredToken = 'ExpoPushToken[expired_device]';
    models.Device.findAll.mockResolvedValue([
      { id: 'device-1', userId: 'user-1', deviceId: expiredToken, pushToken: expiredToken, deviceType: 'android' },
    ]);
    const originalFetch = global.fetch;
    global.fetch = jest.fn().mockResolvedValue({
      ok: true,
      json: async () => ({ data: [{ status: 'error', details: { error: 'DeviceNotRegistered' } }] }),
    });

    try {
      const result = await NotificationService.sendPushNotification(
        ['user-1'], 'Новое сообщение', 'Откройте MedChat', { type: 'message' }
      );
      expect(models.Device.findAll).toHaveBeenCalledWith(expect.objectContaining({
        where: expect.objectContaining({ isActive: true }),
      }));
      expect(models.Device.update).toHaveBeenCalledWith(
        expect.objectContaining({ isActive: false, pushToken: null }),
        expect.any(Object)
      );
      expect(result).toEqual(expect.objectContaining({
        success: false,
        sentCount: 0,
        failedCount: 1,
        invalidTokenCount: 1,
      }));
      expect(JSON.stringify(result)).not.toContain(expiredToken);
    } finally {
      global.fetch = originalFetch;
    }
  });

  test('does not claim email or SMS delivery without providers', async () => {
    const email = await NotificationService.sendEmail(['user-1'], 'subject', '<p>body</p>');
    const sms = await NotificationService.sendSMS(['+10000000000'], 'message');

    expect(email).toEqual(expect.objectContaining({ success: false, configured: false, sentCount: 0 }));
    expect(sms).toEqual(expect.objectContaining({ success: false, configured: false, sentCount: 0 }));
    expect(models.Notification.create).not.toHaveBeenCalled();
  });

  test('persists a privacy-safe in-app message notification when no push token exists', async () => {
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
      'CONFIDENTIAL: patient diagnosis and medication details'
    );

    expect(result.success).toBe(true);
    expect(result.inAppCount).toBe(1);
    expect(result.pushResult).toEqual(expect.objectContaining({ success: false, configured: true, sentCount: 0 }));
    expect(models.Notification.create).toHaveBeenCalledTimes(1);
    expect(models.Notification.create).toHaveBeenCalledWith(expect.objectContaining({
      userId: 'patient-1',
      title: 'Новое сообщение',
      body: 'Вам поступило новое сообщение в MedChat.',
      type: 'message',
      data: { chatId: 'chat-1', messageId: 'message-1' },
      status: 'delivered',
      deliveredAt: expect.any(Date),
    }));
    expect(JSON.stringify(models.Notification.create.mock.calls[0][0]))
      .not.toContain('CONFIDENTIAL');
  });
});


describe('in-app notification delivery status', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    models.Device.findAll.mockResolvedValue([]);
    models.Device.update.mockResolvedValue([0]);
    models.Notification.create.mockImplementation(async (record) => ({ id: 'inbox-1', ...record }));
  });

  test('payment notifications are marked delivered to the in-app inbox, not externally sent', async () => {
    const result = await NotificationService.sendPaymentNotification(
      'user-1', 'transaction-1', 12, 'EUR', 'deposit'
    );

    expect(result.success).toBe(true);
    expect(result.pushResult).toEqual(expect.objectContaining({ success: false, configured: true, sentCount: 0 }));
    expect(models.Notification.create).toHaveBeenCalledWith(expect.objectContaining({
      status: 'delivered',
      deliveredAt: expect.any(Date),
    }));
    expect(models.Notification.create.mock.calls[0][0]).not.toHaveProperty('sentAt');
  });

  test('backup notifications are marked delivered to the in-app inbox', async () => {
    const result = await NotificationService.sendBackupNotification('user-1', 'backup-1', 'completed');

    expect(result.success).toBe(true);
    expect(result.pushResult).toEqual(expect.objectContaining({ success: false, configured: true, sentCount: 0 }));
    expect(models.Notification.create).toHaveBeenCalledWith(expect.objectContaining({
      status: 'delivered',
      deliveredAt: expect.any(Date),
    }));
    expect(models.Notification.create.mock.calls[0][0]).not.toHaveProperty('sentAt');
  });

  test('appointment reminders are marked delivered in-app while push remains unavailable', async () => {
    models.Appointment.findOne.mockResolvedValue({
      patientId: 'patient-1',
      doctorId: 'doctor-1',
      startTime: new Date('2026-12-01T10:00:00Z'),
      Doctor: { fullName: 'Doctor Example' },
      Patient: { fullName: 'Patient Example' },
    });

    const result = await NotificationService.sendAppointmentReminder('appointment-1');

    expect(result.success).toBe(true);
    expect(result.sentCount).toBe(0);
    expect(result.patientResult).toEqual(expect.objectContaining({ success: false, configured: true, sentCount: 0 }));
    expect(result.doctorResult).toEqual(expect.objectContaining({ success: false, configured: true, sentCount: 0 }));
    expect(models.Notification.create).toHaveBeenCalledTimes(2);
    for (const [record] of models.Notification.create.mock.calls) {
      expect(record).toEqual(expect.objectContaining({
        title: 'Напоминание о записи',
        body: 'Откройте MedChat, чтобы посмотреть подробности записи.',
        data: { appointmentId: 'appointment-1' },
        status: 'delivered',
        deliveredAt: expect.any(Date),
      }));
      expect(record.body).not.toContain('Doctor Example');
      expect(record.body).not.toContain('Patient Example');
      expect(record).not.toHaveProperty('sentAt');
    }
  });
});
