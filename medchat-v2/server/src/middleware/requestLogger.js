/**
 * Request Logger Middleware
 * Logs request metadata without recording query values, route parameters,
 * request bodies, or other values that may contain authentication material.
 */

const { randomUUID } = require('node:crypto');

function getRequestId(headerValue) {
  // Accept only a short, printable correlation ID. Never copy arbitrary input
  // into logs or response headers (log/header injection).
  if (typeof headerValue === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(headerValue)) {
    return headerValue;
  }
  return randomUUID();
}

function requestLogger(req, res, next) {
  const start = Date.now();
  const requestId = getRequestId(req.headers && req.headers['x-request-id']);

  req.requestId = requestId;
  res.set('X-Request-ID', requestId);

  // Query values and params are intentionally excluded. Password-reset links,
  // OAuth codes, invite tokens and future sensitive parameters must not leak
  // into application logs. Request bodies are never logged here either.
  const logData = {
    requestId,
    timestamp: new Date().toISOString(),
    method: req.method,
    path: req.path,
    queryKeys: Object.keys(req.query || {}).sort(),
    ip: req.ip,
    userAgent: req.get('User-Agent'),
    userId: req.user?.id,
    role: req.user?.role,
    clinicId: req.user?.clinicId,
  };

  logger.info('Incoming Request', logData);

  res.on('finish', () => {
    const responseLog = {
      requestId,
      statusCode: res.statusCode,
      statusMessage: res.statusMessage,
      duration: `${Date.now() - start}ms`,
      timestamp: new Date().toISOString(),
    };

    if (res.statusCode >= 400) {
      logger.warn('Request Completed with Error', { ...logData, ...responseLog });
    } else {
      logger.info('Request Completed', { ...logData, ...responseLog });
    }
  });

  res.on('close', () => {
    logger.warn('Request Closed', {
      requestId,
      duration: `${Date.now() - start}ms`,
      timestamp: new Date().toISOString(),
    });
  });

  next();
}

module.exports = requestLogger;
