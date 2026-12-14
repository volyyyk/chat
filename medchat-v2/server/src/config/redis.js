'use strict';

const redis = require('redis');
const { redactString } = require('../utils/redactSecrets');

// Keep the diagnostic value of the driver error without its credentials:
// node-redis errors repeat the connection URL (with password) and command args.
function describeError(err) {
  if (err && typeof err.stack === 'string') return redactString(err.stack);
  return redactString(String(err));
}


const dotenv = require('dotenv');

dotenv.config();

const {
  REDIS_HOST,
  REDIS_PORT,
  REDIS_PASSWORD,
  REDIS_URL,
  REDIS_TLS,
  NODE_ENV,
} = process.env;

// Production may use a private in-network Redis (redis://) or a managed
// service (rediss://). Never disable certificate verification for TLS.
const tlsEnabled = REDIS_TLS === 'true' || Boolean(REDIS_URL && REDIS_URL.startsWith('rediss://'));
const url = REDIS_URL || `${tlsEnabled ? 'rediss' : 'redis'}://${REDIS_HOST || 'localhost'}:${REDIS_PORT || 6379}`;

const clientOptions = { url };
// When credentials are embedded in REDIS_URL, let node-redis parse them.
if (REDIS_PASSWORD && !REDIS_URL) clientOptions.password = REDIS_PASSWORD;
if (tlsEnabled) {
  clientOptions.socket = {
    tls: true,
    rejectUnauthorized: true,
  };
}

const client = redis.createClient(clientOptions);

// Error handling. Readiness checks expose dependency outages to the
// orchestrator; the process itself does not silently claim to be ready.
client.on('error', (err) => {
  console.error('❌ Redis Client Error:', describeError(err));
});

client.connect().then(() => {
  console.log(`✅ Redis client connected (${NODE_ENV || 'development'}, TLS=${tlsEnabled}).`);
}).catch((err) => {
  console.error('❌ Unable to connect to Redis:', describeError(err));
});

// Signal handling belongs to the application entry point so HTTP, Socket.IO,
// PostgreSQL and Redis can be closed together in a single shutdown sequence.
module.exports = client;
