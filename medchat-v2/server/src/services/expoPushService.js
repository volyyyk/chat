'use strict';

const EXPO_PUSH_URL = 'https://exp.host/--/api/v2/push/send';
const EXPO_TOKEN_PATTERN = /^(Expo|Exponent)PushToken\[[A-Za-z0-9_-]+\]$/;
const MAX_BATCH_SIZE = 100;
const MAX_TITLE_LENGTH = 200;
const MAX_BODY_LENGTH = 1000;

const chunks = (items, size) => {
  const result = [];
  for (let i = 0; i < items.length; i += size) result.push(items.slice(i, i + size));
  return result;
};

const sendExpoPush = async (devices, { title, body, data = {}, sound = 'default' } = {}) => {
  const validDevices = (Array.isArray(devices) ? devices : []).filter(
    (device) => device && typeof device.pushToken === 'string' && EXPO_TOKEN_PATTERN.test(device.pushToken)
  );

  if (!validDevices.length) {
    return {
      success: false,
      configured: true,
      sentCount: 0,
      failedCount: 0,
      invalidTokenCount: 0,
      message: 'No active devices with valid Expo push tokens',
    };
  }

  if (typeof fetch !== 'function') {
    return { success: false, configured: false, sentCount: 0, failedCount: validDevices.length, message: 'HTTP fetch is unavailable' };
  }

  const messages = validDevices.map((device) => ({
    to: device.pushToken,
    title: String(title || 'MedChat').slice(0, MAX_TITLE_LENGTH),
    body: String(body || '').slice(0, MAX_BODY_LENGTH),
    // Keep push payloads privacy-safe; never forward message text or arbitrary metadata.
    data: data && typeof data.type === 'string'
      ? { type: data.type.slice(0, 64) }
      : {},
    sound,
    priority: 'high',
    channelId: 'default',
  }));

  let sentCount = 0;
  let failedCount = 0;
  let invalidTokenCount = 0;
  const errors = [];
  const invalidTokens = [];

  for (const batch of chunks(messages, MAX_BATCH_SIZE)) {
    try {
      const headers = { 'Content-Type': 'application/json', Accept: 'application/json' };
      if (process.env.EXPO_PUSH_ACCESS_TOKEN) {
        headers.Authorization = 'Bearer ' + process.env.EXPO_PUSH_ACCESS_TOKEN;
      }

      const response = await fetch(EXPO_PUSH_URL, {
        method: 'POST',
        headers,
        body: JSON.stringify(batch),
        signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) {
        failedCount += batch.length;
        errors.push('Expo HTTP ' + response.status);
        continue;
      }

      const payload = await response.json();
      const tickets = Array.isArray(payload.data) ? payload.data : [];
      batch.forEach((message, index) => {
        const ticket = tickets[index];
        if (ticket && ticket.status === 'ok') {
          sentCount += 1;
          return;
        }
        failedCount += 1;
        const error = ticket && ticket.details && ticket.details.error;
        if (error === 'DeviceNotRegistered') { invalidTokenCount += 1; invalidTokens.push(message.to); }
        if (ticket && ticket.message) errors.push(String(ticket.message).slice(0, 160));
      });
      if (tickets.length !== batch.length) errors.push('Expo returned an incomplete ticket list');
    } catch (error) {
      failedCount += batch.length;
      errors.push(error && error.name === 'TimeoutError' ? 'Expo request timed out' : 'Expo request failed');
    }
  }

  return {
    success: sentCount > 0 && failedCount === 0,
    configured: true,
    sentCount,
    failedCount,
    invalidTokenCount,
    ...(invalidTokens.length ? { invalidTokens } : {}),
    message: errors[0] || (failedCount ? 'Some push notifications failed' : 'Push notifications accepted by Expo'),
  };
};

module.exports = { sendExpoPush, EXPO_TOKEN_PATTERN, MAX_BATCH_SIZE };
