/**
 * Notification Service
 * Creates in-app notifications and delivers remote push through Expo when
 * authenticated users have active native device tokens.
 */

const models = require('../models');
const { Op } = require('sequelize');
const { sendExpoPush } = require('./expoPushService');

class NotificationService {
  /**
   * Send push notification
   * @param {string|Array<string>} userIds - User ID(s) to notify
   * @param {string} title - Notification title
   * @param {string} body - Notification body
   * @param {Object} data - Additional data payload
   * @param {Object} options - Notification options
   * @returns {Promise<Object>} - Notification result
   */
  static async sendPushNotification(userIds, title, body, data = {}, options = {}) {
    const recipientIds = [...new Set((Array.isArray(userIds) ? userIds : [userIds]).filter(
      (id) => typeof id === 'string' && id.length > 0
    ))];
    if (!recipientIds.length) {
      return { success: false, configured: true, sentCount: 0, failedCount: 0, recipientCount: 0, message: 'No recipients' };
    }

    let deviceCount = 0;
    try {
      const devices = await models.Device.findAll({
        where: { userId: { [Op.in]: recipientIds }, isActive: true },
        attributes: ['id', 'userId', 'deviceId', 'deviceType', 'pushToken'],
      });
      deviceCount = devices.length;
      const result = await sendExpoPush(devices, {
        title,
        body,
        data: data && typeof data === 'object' ? data : {},
        sound: options.sound === false ? null : 'default',
      });

      if (result.invalidTokens && result.invalidTokens.length) {
        await models.Device.update(
          { isActive: false, pushToken: null, lastActiveAt: new Date() },
          { where: { pushToken: { [Op.in]: result.invalidTokens } } }
        );
      }

      const { invalidTokens, ...publicResult } = result;
      return {
        ...publicResult,
        recipientCount: recipientIds.length,
        deviceCount: devices.length,
      };
    } catch (error) {
      console.error('Push delivery failed:', error && error.message);
      return {
        success: false,
        configured: true,
        sentCount: 0,
        failedCount: deviceCount,
        recipientCount: recipientIds.length,
        deviceCount,
        message: 'Push delivery failed',
      };
    }
  }

  /**
   * Send email notification
   * @param {string|Array<string>} userIds - User ID(s) to notify
   * @param {string} subject - Email subject
   * @param {string} html - Email HTML content
   * @param {string} text - Email text content
   * @param {Object} data - Additional data
   * @returns {Promise<Object>} - Notification result
   */
  static async sendEmail(userIds) {
    const recipientCount = Array.isArray(userIds) ? userIds.length : (userIds ? 1 : 0);
    return {
      success: false,
      configured: false,
      message: 'Email provider is not configured; no email was sent',
      sentCount: 0,
      recipientCount,
    };
  }

  /**
   * Send SMS notification
   * @param {string|Array<string>} phoneNumbers - Phone number(s) to notify
   * @param {string} message - SMS message
   * @param {Object} data - Additional data
   * @returns {Promise<Object>} - Notification result
   */
  static async sendSMS(phoneNumbers) {
    const recipientCount = Array.isArray(phoneNumbers) ? phoneNumbers.length : (phoneNumbers ? 1 : 0);
    return {
      success: false,
      configured: false,
      message: 'SMS provider is not configured; no SMS was sent',
      sentCount: 0,
      recipientCount,
    };
  }

  /**
   * Send message notification
   * @param {string} chatId - Chat ID
   * @param {string} messageId - Message ID
   * @param {string} senderId - Sender ID
   * @param {string} content - Message content
   * @returns {Promise<Object>} - Notification result
   */
  static async sendMessageNotification(chatId, messageId, senderId) {
    try {
      // Get chat participants
      const chat = await models.Chat.findOne({
        where: { id: chatId },
        include: [
          { model: models.User, as: 'doctor', attributes: ['id'] },
          { model: models.User, as: 'patient', attributes: ['id'] },
        ],
      });

      if (!chat) {
        return {
          success: false,
          message: 'Chat not found',
        };
      }

      // Get recipient IDs (all participants except sender)
      const recipientIds = [];
      if (chat.doctor?.id && chat.doctor.id !== senderId) {
        recipientIds.push(chat.doctor.id);
      }
      if (chat.patient?.id && chat.patient.id !== senderId) {
        recipientIds.push(chat.patient.id);
      }

      if (recipientIds.length === 0) {
        return {
          success: true,
          message: 'No recipients to notify',
          sentCount: 0,
        };
      }

      // Keep lock-screen and third-party push content free of message text and identity.
      const notificationTitle = 'Новое сообщение';
      const notificationBody = 'Вам поступило новое сообщение в MedChat.';

      // Send push notifications
      const pushResult = await this.sendPushNotification(
        recipientIds,
        notificationTitle,
        notificationBody,
        { type: 'message' },
        { type: 'message' }
      );

      // Save notifications to database
      const notifications = [];
      for (const recipientId of recipientIds) {
        const notification = await models.Notification.create({
          userId: recipientId,
          title: notificationTitle,
          body: notificationBody,
          type: 'message',
          data: { chatId, messageId },
          // This row is already available in the recipient's in-app inbox.
          // It is not evidence that an external push provider delivered anything.
          status: 'delivered',
          deliveredAt: new Date(),
        });
        notifications.push(notification);
      }

      return {
        success: true,
        message: pushResult.sentCount > 0
          ? 'In-app notification created and push accepted by Expo'
          : 'In-app notification created; no active push token was available',
        sentCount: pushResult.sentCount || 0,
        inAppCount: recipientIds.length,
        notifications,
        pushResult,
      };
    } catch (error) {
      console.error('Error sending message notification:', error);
      return {
        success: false,
        error: error.message,
        sentCount: 0,
      };
    }
  }

  /**
   * Send appointment reminder
   * @param {string} appointmentId - Appointment ID
   * @returns {Promise<Object>} - Notification result
   */
  static async sendAppointmentReminder(appointmentId) {
    try {
      const appointment = await models.Appointment.findOne({
        where: { id: appointmentId },
      });

      if (!appointment) {
        return {
          success: false,
          message: 'Appointment not found',
        };
      }

      // Send to patient
      const patientResult = await this.sendPushNotification(
        [appointment.patientId],
        'Напоминание о записи',
        'У вас есть предстоящая запись. Откройте MedChat для подробностей.',
        { type: 'appointment_reminder' },
        { type: 'appointment' }
      );

      // Send to doctor
      const doctorResult = await this.sendPushNotification(
        [appointment.doctorId],
        'Напоминание о записи',
        'У вас есть предстоящая запись. Откройте MedChat для подробностей.',
        { type: 'appointment_reminder' },
        { type: 'appointment' }
      );

      // Save notifications
      const patientNotification = await models.Notification.create({
        userId: appointment.patientId,
        title: 'Напоминание о записи',
        body: 'Откройте MedChat, чтобы посмотреть подробности записи.',
        type: 'appointment',
        data: { appointmentId },
        status: 'delivered',
        deliveredAt: new Date(),
      });

      const doctorNotification = await models.Notification.create({
        userId: appointment.doctorId,
        title: 'Напоминание о записи',
        body: 'Откройте MedChat, чтобы посмотреть подробности записи.',
        type: 'appointment',
        data: { appointmentId },
        status: 'delivered',
        deliveredAt: new Date(),
      });

      return {
        success: true,
        message: 'Appointment reminders created in the in-app inbox',
        sentCount: (patientResult.sentCount || 0) + (doctorResult.sentCount || 0),
        inAppCount: 2,
        notifications: [patientNotification, doctorNotification],
        patientResult,
        doctorResult,
      };
    } catch (error) {
      console.error('Error sending appointment reminder:', error);
      return {
        success: false,
        error: error.message,
        sentCount: 0,
      };
    }
  }

  /**
   * Send payment notification
   * @param {string} userId - User ID
   * @param {string} transactionId - Transaction ID
   * @param {number} amount - Amount
   * @param {string} currency - Currency
   * @param {string} type - Transaction type
   * @returns {Promise<Object>} - Notification result
   */
  static async sendPaymentNotification(userId, transactionId, amount, currency = 'RUB', type) {
    try {
      const transactionTypes = {
        message_payment: 'Оплата сообщения',
        file_payment: 'Оплата загрузки файла',
        subscription: 'Оплата подписки',
        deposit: 'Пополнение баланса',
        withdrawal: 'Вывод средств',
        payout: 'Выплата',
        refund: 'Возврат средств',
      };

      const title = transactionTypes[type] || 'Уведомление об оплате';
      const body = `Списано ${amount} ${currency} за ${title.toLowerCase()}`;

      // Send push notification
      const pushResult = await this.sendPushNotification(
        [userId],
        'Обновление по операции',
        'В MedChat есть обновление по вашей операции.',
        { type: 'payment' },
        { type: 'payment' }
      );

      // Save notification
      const notification = await models.Notification.create({
        userId,
        title,
        body,
        type: 'payment',
        data: { transactionId, amount, currency, type },
        status: 'delivered',
        deliveredAt: new Date(),
      });

      return {
        success: true,
        message: 'Payment notification created in the in-app inbox',
        notification,
        pushResult,
      };
    } catch (error) {
      console.error('Error sending payment notification:', error);
      return {
        success: false,
        error: error.message,
      };
    }
  }

  /**
   * Send backup notification
   * @param {string} userId - User ID
   * @param {string} backupId - Backup ID
   * @param {string} status - Backup status
   * @returns {Promise<Object>} - Notification result
   */
  static async sendBackupNotification(userId, backupId, status) {
    try {
      const statusMessages = {
        completed: 'Резервное копирование завершено',
        failed: 'Ошибка резервного копирования',
        restoring: 'Восстановление из резервной копии',
      };

      const title = 'Резервное копирование';
      const body = statusMessages[status] || `Резервное копирование: ${status}`;

      // Send push notification
      const pushResult = await this.sendPushNotification(
        [userId],
        'Обновление резервного копирования',
        'Статус резервного копирования изменился.',
        { type: 'backup' },
        { type: 'backup' }
      );

      // Save notification
      const notification = await models.Notification.create({
        userId,
        title,
        body,
        type: 'backup',
        data: { backupId, status },
        status: 'delivered',
        deliveredAt: new Date(),
      });

      return {
        success: true,
        message: 'Backup notification created in the in-app inbox',
        notification,
        pushResult,
      };
    } catch (error) {
      console.error('Error sending backup notification:', error);
      return {
        success: false,
        error: error.message,
      };
    }
  }

  /**
   * Get user notifications
   * @param {string} userId - User ID
   * @param {Object} options - Options (page, limit, status, type)
   * @returns {Promise<Object>} - Notifications list
   */
  static async getUserNotifications(userId, options = {}) {
    try {
      const {
        page = 1,
        limit = 20,
        status,
        type,
        unreadOnly = false,
      } = options;

      const where = { userId };

      if (status) where.status = status;
      if (type) where.type = type;
      if (unreadOnly) where.read = false;

      const offset = (page - 1) * limit;

      const { count, rows } = await models.Notification.findAndCountAll({
        where,
        order: [['createdAt', 'DESC']],
        offset,
        limit: parseInt(limit),
      });

      return {
        success: true,
        data: rows,
        pagination: {
          total: count,
          page: parseInt(page),
          limit: parseInt(limit),
          pages: Math.ceil(count / limit),
        },
      };
    } catch (error) {
      console.error('Error getting user notifications:', error);
      return {
        success: false,
        error: error.message,
      };
    }
  }

  /**
   * Mark notification as read
   * @param {string} notificationId - Notification ID
   * @param {string} userId - User ID (for access control)
   * @returns {Promise<Object>} - Result
   */
  static async markAsRead(notificationId, userId) {
    try {
      const notification = await models.Notification.findOne({
        where: { id: notificationId, userId },
      });

      if (!notification) {
        return {
          success: false,
          message: 'Notification not found or not accessible',
        };
      }

      await notification.update({
        read: true,
        readAt: new Date(),
      });

      return {
        success: true,
        data: notification,
        message: 'Notification marked as read',
      };
    } catch (error) {
      console.error('Error marking notification as read:', error);
      return {
        success: false,
        error: error.message,
      };
    }
  }

  /**
   * Mark all notifications as read
   * @param {string} userId - User ID
   * @returns {Promise<Object>} - Result
   */
  static async markAllAsRead(userId) {
    try {
      const result = await models.Notification.update(
        { read: true, readAt: new Date() },
        { where: { userId, read: false } }
      );

      return {
        success: true,
        message: `Marked ${result[0]} notifications as read`,
        count: result[0],
      };
    } catch (error) {
      console.error('Error marking all notifications as read:', error);
      return {
        success: false,
        error: error.message,
      };
    }
  }

  /**
   * Delete notification
   * @param {string} notificationId - Notification ID
   * @param {string} userId - User ID (for access control)
   * @returns {Promise<Object>} - Result
   */
  static async deleteNotification(notificationId, userId) {
    try {
      const notification = await models.Notification.findOne({
        where: { id: notificationId, userId },
      });

      if (!notification) {
        return {
          success: false,
          message: 'Notification not found or not accessible',
        };
      }

      await notification.destroy();

      return {
        success: true,
        message: 'Notification deleted',
      };
    } catch (error) {
      console.error('Error deleting notification:', error);
      return {
        success: false,
        error: error.message,
      };
    }
  }

  /**
   * Get unread notification count
   * @param {string} userId - User ID
   * @returns {Promise<Object>} - Count result
   */
  static async getUnreadCount(userId) {
    try {
      const count = await models.Notification.count({
        where: { userId, read: false },
      });

      return {
        success: true,
        count,
      };
    } catch (error) {
      console.error('Error getting unread count:', error);
      return {
        success: false,
        error: error.message,
        count: 0,
      };
    }
  }

  /**
   * Send bulk notifications
   * @param {Array<Object>} notifications - Array of notification objects
   * @returns {Promise<Object>} - Bulk send result
   */
  static async sendBulkNotifications(notifications) {
    try {
      const results = [];

      for (const notification of notifications) {
        const {
          userIds,
          title,
          body,
          type,
          data,
          method = 'push',
        } = notification;

        let result;
        switch (method) {
          case 'push':
            result = await this.sendPushNotification(userIds, title, body, data, { type });
            break;
          case 'email':
            result = await this.sendEmail(userIds, title, body, '', data);
            break;
          case 'sms':
            result = await this.sendSMS(userIds, body, data);
            break;
          default:
            result = await this.sendPushNotification(userIds, title, body, data, { type });
        }

        results.push(result);
      }

      const totalSent = results.reduce((sum, r) => sum + (r.sentCount || 0), 0);

      return {
        success: true,
        message: `Sent ${totalSent} notifications in bulk`,
        results,
        totalSent,
      };
    } catch (error) {
      console.error('Error sending bulk notifications:', error);
      return {
        success: false,
        error: error.message,
        totalSent: 0,
      };
    }
  }
}

module.exports = NotificationService;
