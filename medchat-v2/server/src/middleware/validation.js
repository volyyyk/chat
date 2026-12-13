/**
 * Validation Middleware
 * Validates request data using Joi schemas
 */

const { randomUUID: uuidv4 } = require('node:crypto');
const fs = require('node:fs');

// Safe logger: a bare `logger.warn` here previously crashed on unknown fields
// and left the request hanging without a response.
let logger;
try {
  logger = require('../utils/logger');
} catch (e) {
  logger = global.logger || {
    error: (...args) => console.error('[error]', ...args),
    warn: (...args) => console.warn('[warn]', ...args),
    info: (...args) => console.info('[info]', ...args),
  };
}

/**
 * Express 5: req.query is a getter-only property, direct assignment
 * (req.query = ...) throws a TypeError. Sanitize the query object in place;
 * other sources (body/params/headers) remain plain writable properties.
 */
function cleanupUploadedFiles(req) {
  const nestedFiles = req.files && !Array.isArray(req.files)
    ? Object.values(req.files).flat()
    : [];
  const files = [req.file, ...(Array.isArray(req.files) ? req.files : []), ...nestedFiles]
    .filter((file) => file && typeof file.path === 'string');
  const paths = [...new Set(files.map((file) => file.path))];

  for (const filePath of paths) {
    try {
      // Synchronous on purpose: the 400 response is sent immediately after this
      // call, and a callback unlink could still be pending at that point — the
      // rejected upload would then survive until the fs thread pool got to it.
      fs.unlinkSync(filePath);
    } catch (error) {
      if (error.code !== 'ENOENT') {
        logger.warn('Failed to remove rejected temporary upload:', error.message);
      }
    }
  }
}

function applySanitized(req, source, value) {
  if (source === 'query' && req.query && typeof req.query === 'object') {
    const target = req.query;
    for (const key of Object.keys(target)) delete target[key];
    Object.assign(target, value);
    return;
  }
  req[source] = value;
}

/**
 * Validate request data against Joi schema
 * @param {Object} schema - Joi schema
 * @param {string} source - Data source ('body', 'query', 'params', 'headers')
 * @returns {Function} Express middleware
 */
function validate(schema, source = 'body') {
  return (req, res, next) => {
    const data = req[source];
    const requestId = req.headers['x-request-id'] || uuidv4();

    // Set request ID for logging
    req.requestId = requestId;

    // Validate data: stripUnknown removes extra fields instead of rejecting
    // the whole request (clients send harmless extras like client version).
    const { error, value } = schema.validate(data, {
      abortEarly: false,
      allowUnknown: true,
      stripUnknown: true,
      convert: true,
    });

    if (error) {
      // Multer has already written multipart files to disk. A rejected request
      // must not leave those temporary uploads behind.
      cleanupUploadedFiles(req);
      const errors = error.details.map((detail) => ({
        field: detail.path.join('.'),
        message: detail.message.replace(/[""]/g, ''),
        type: detail.type,
      }));

      logger.warn(`Validation failed for request ${requestId}: ${JSON.stringify(errors)}`);

      return res.status(400).json({
        error: 'Validation Error',
        message: 'Request data validation failed',
        details: errors,
        requestId,
      });
    }

    // Attach validated data to request
    req.validatedData = value;
    // Replace the original source with the sanitized value so controllers
    // never see unknown fields (Express 5: query is sanitized in place)
    applySanitized(req, source, value);
    next();
  };
}

/**
 * Validate multiple sources
 * @param {Object} schemas - Object with schemas for each source
 * @returns {Function} Express middleware
 */
function validateMultiple(schemas) {
  return (req, res, next) => {
    const errors = [];
    const validatedData = {};

    for (const [source, schema] of Object.entries(schemas)) {
      const data = req[source];
      const { error, value } = schema.validate(data, {
        abortEarly: false,
        allowUnknown: true,
        stripUnknown: true,
        convert: true,
      });

      if (error) {
        errors.push(...error.details);
      } else {
        validatedData[source] = value;
        applySanitized(req, source, value);
      }
    }

    if (errors.length > 0) {
      cleanupUploadedFiles(req);
      const errorDetails = errors.map((detail) => ({
        field: detail.path.join('.'),
        message: detail.message.replace(/[""]/g, ''),
        type: detail.type,
      }));

      return res.status(400).json({
        error: 'Validation Error',
        message: 'Request data validation failed',
        details: errorDetails,
      });
    }

    req.validatedData = validatedData;
    next();
  };
}

/**
 * Create validation error response
 * @param {Array} errors - Joi validation errors
 * @returns {Object} Error response
 */
function createValidationError(errors) {
  return {
    error: 'Validation Error',
    message: 'Request data validation failed',
    details: errors.map((error) => ({
      field: error.path.join('.'),
      message: error.message.replace(/[""]/g, ''),
      type: error.type,
    })),
  };
}

module.exports = {
  validate,
  validateMultiple,
  createValidationError,
};
