/**
 * Logger utility (Winston)
 * Single logging entry point for the whole server.
 * Also exposes itself as global.logger for legacy code that
 * references the bare "logger" identifier.
 */

const winston = require('winston');
const { redactString, redactSecrets, isSensitiveName, MASK } = require('./redactSecrets');
const level = process.env.LOG_LEVEL || (process.env.NODE_ENV === 'production' ? 'info' : 'debug');

const logger = winston.createLogger({
  level,
  format: winston.format.combine(
    winston.format.timestamp({ format: 'YYYY-MM-DD HH:mm:ss' }),
    winston.format.errors({ stack: true }),
    winston.format.printf((info) => {
      const ctx = info.stack
        ? ' ' + redactString(info.stack)
        : Object.keys(info)
            .filter((k) => !['timestamp', 'level', 'message'].includes(k))
            // A meta key is checked by name before its value is walked: winston
            // passes { token } straight through, so the value alone is not enough.
            .map((k) => k + '=' + JSON.stringify(isSensitiveName(k) ? MASK : redactSecrets(info[k])))
            .join(' ');
      return info.timestamp + ' [' + info.level + '] ' + redactString(String(info.message)) + (ctx ? ' ' + ctx : '');
    })
  ),
  transports: [new winston.transports.Console()],
});

// File transport only when explicitly enabled (keeps CI/docker clean)
if (process.env.LOG_TO_FILE === 'true') {
  logger.add(
    new winston.transports.File({ filename: process.env.LOG_FILE || 'logs/error.log', level: 'error' })
  );
  logger.add(new winston.transports.File({ filename: 'logs/combined.log' }));
}

// Make bare "logger" references work everywhere (see errorHandler/authService)
global.logger = logger;

// Last line of defense for the legacy console.* calls spread over the server:
// whatever reaches the console goes through the same redaction as the logger,
// so a driver object that carries a connection URL cannot leak just because it
// bypassed logger.
function sanitizeConsoleArg(arg) {
  if (typeof arg === 'string') return redactString(arg);
  if (arg === null || typeof arg !== 'object') return arg;
  try {
    return redactSecrets(arg);
  } catch {
    try {
      return redactString(String(arg));
    } catch {
      return '[unserialisable]';
    }
  }
}

// Legacy console.* calls are the other way out of the process. The inspect
// helpers are wrapped too: console.dir and console.table print objects without
// going through console.log, so leaving them out would keep a way to leak.
for (const method of ['log', 'info', 'warn', 'error', 'debug', 'dir', 'table', 'assert']) {
  const write = console[method].bind(console);
  console[method] = (...args) => write(...args.map(sanitizeConsoleArg));
}

module.exports = logger;
