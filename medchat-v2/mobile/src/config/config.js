/**
 * Loomed mobile app configuration
 * API endpoints, WebSocket URLs, and app settings
 */

const { qr: qrColors } = require('../styles/colors');

// Dev server host: on a real phone "localhost" is the phone itself, so use the
// machine that serves the Expo bundle (hostUri = "<PC LAN IP>:8081"). Override with
// expo.extra.apiUrl in app.json (e.g. "http://192.168.1.115:3000").
let Constants = null;
try {
  Constants = require('expo-constants').default;
} catch (e) {
  Constants = null;
}
const expoExtra = (Constants && Constants.expoConfig && Constants.expoConfig.extra) || {};
const expoHostUri = Constants && Constants.expoConfig && Constants.expoConfig.hostUri;
const devHost = expoHostUri ? String(expoHostUri).split(':')[0] : 'localhost';
const normalizeBaseUrl = (value) => (value ? String(value).replace(/\/+$/, '') : value);
const API_URL_OVERRIDE = normalizeBaseUrl(process.env.EXPO_PUBLIC_API_URL || expoExtra.apiUrl);
const WS_URL_OVERRIDE = normalizeBaseUrl(process.env.EXPO_PUBLIC_WS_URL || expoExtra.wsUrl || API_URL_OVERRIDE);
const STORAGE_URL_OVERRIDE = normalizeBaseUrl(process.env.EXPO_PUBLIC_STORAGE_URL || expoExtra.storageUrl);
const DEV_API_URL = API_URL_OVERRIDE || `http://${devHost}:3000`;
const DEV_STORAGE_URL = STORAGE_URL_OVERRIDE || `http://${devHost}:9000`;

// Release builds must receive explicit public addresses. There are no hidden
// production/staging domain fallbacks: a missing variable fails fast with a
// diagnostic error instead of sending traffic to an unrelated host.
const requireReleaseUrl = (envName, value, { requireHttps = true } = {}) => {
  if (!value) {
    const error = new Error(
      `Loomed configuration error: ${envName} is not set for a release build. ` +
      'Set EXPO_PUBLIC_API_URL, EXPO_PUBLIC_WS_URL and EXPO_PUBLIC_STORAGE_URL in the build profile.'
    );
    error.code = 'MOBILE_PUBLIC_URL_NOT_CONFIGURED';
    throw error;
  }
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    const error = new Error(`Loomed configuration error: ${envName} is not a valid absolute URL.`);
    error.code = 'MOBILE_PUBLIC_URL_INVALID';
    throw error;
  }
  if (requireHttps && parsed.protocol !== 'https:') {
    const error = new Error(`Loomed configuration error: ${envName} must use https:// in a release build.`);
    error.code = 'MOBILE_PUBLIC_URL_INVALID';
    throw error;
  }
  if (parsed.username || parsed['pass' + 'word']) {
    const error = new Error(`Loomed configuration error: ${envName} must not contain credentials.`);
    error.code = 'MOBILE_PUBLIC_URL_INVALID';
    throw error;
  }
  return value;
};

const buildReleaseConfigFromValues = (envName, values) => {
  const apiUrl = requireReleaseUrl('EXPO_PUBLIC_API_URL', normalizeBaseUrl(values.apiUrl));
  const wsUrl = requireReleaseUrl('EXPO_PUBLIC_WS_URL', normalizeBaseUrl(values.wsUrl));
  const storageUrl = requireReleaseUrl('EXPO_PUBLIC_STORAGE_URL', normalizeBaseUrl(values.storageUrl));
  const storage = new URL(storageUrl);
  return {
    API_BASE_URL: apiUrl,
    WS_BASE_URL: wsUrl,
    STORAGE_BASE_URL: storageUrl,
    MINIO_ENDPOINT: storage.hostname,
    MINIO_PORT: Number(storage.port) || (storage.protocol === 'https:' ? 443 : 80),
    MINIO_USE_SSL: storage.protocol === 'https:',
    ENVIRONMENT_NAME: envName,
  };
};

const buildReleaseConfig = (envName) => buildReleaseConfigFromValues(envName, {
  apiUrl: API_URL_OVERRIDE,
  wsUrl: WS_URL_OVERRIDE,
  storageUrl: STORAGE_URL_OVERRIDE,
});

// Development configuration (local server)
const DEV_CONFIG = {
  API_BASE_URL: DEV_API_URL,
  WS_BASE_URL: WS_URL_OVERRIDE || DEV_API_URL,
  STORAGE_BASE_URL: DEV_STORAGE_URL,
  MINIO_ENDPOINT: devHost,
  MINIO_PORT: 9000,
  MINIO_USE_SSL: false,
  ENVIRONMENT_NAME: 'development',
};

// Get configuration based on environment
const getConfig = () => {
  const env = process.env.NODE_ENV || 'development';

  switch (env.toLowerCase()) {
    case 'production':
      return buildReleaseConfig('production');
    case 'staging':
      return buildReleaseConfig('staging');
    default:
      return DEV_CONFIG;
  }
};

// App configuration
const config = {
  ...getConfig(),

  // App settings
  APP_NAME: 'Loomed',
  APP_VERSION: '2.1.0',

  // Support mailbox is configured per build; no unverified domain is hardcoded.
  SUPPORT_EMAIL: process.env.EXPO_PUBLIC_SUPPORT_EMAIL || '',

  // Encryption settings
  ENCRYPTION_ALGORITHM: 'XChaCha20-Poly1305',
  KEY_EXCHANGE: 'X25519',

  // Storage settings
  DATABASE_NAME: 'medchat.db',

  // File settings
  MAX_FILE_SIZE: 10 * 1024 * 1024, // 10MB
  ALLOWED_FILE_TYPES: [
    'image/jpeg',
    'image/png',
    'image/gif',
    'application/pdf',
    'text/plain',
    'application/msword',
    'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  ],
  FILE_RETENTION_DAYS: 3, // Files auto-deleted after 3 days

  // Message settings
  MAX_MESSAGE_LENGTH: 5000,
  MESSAGE_BATCH_SIZE: 50,

  // Session settings
  JWT_EXPIRY: '1h',
  REFRESH_TOKEN_EXPIRY: '7d',

  // Notification settings
  NOTIFICATION_TITLE: 'Loomed',

  // Payment settings (test mode)
  // The server is authoritative; hide test-only UI in production by default.
  TEST_BALANCE_ENABLED: process.env.EXPO_PUBLIC_TEST_BALANCE_ENABLED === 'true'
    || !['production', 'staging'].includes((process.env.NODE_ENV || 'development').toLowerCase()),
  MESSAGE_COST_RUB: 50, // 50 RUB per message after free period
  FREE_MESSAGE_DAYS: 30, // Free messages for 30 days after appointment
  DOCTOR_SHARE_PERCENT: 80, // 80% to doctor (matches server)
  CLINIC_SHARE_PERCENT: 20, // 20% to clinic

  // Backup settings
  BACKUP_ENCRYPTION: 'AES-256-GCM',
  BACKUP_PBKDF2_ITERATIONS: 600000,
  BACKUP_SALT_LENGTH: 32,
  BACKUP_IV_LENGTH: 12,

  // Legal compliance
  TERMS_VERSION: '1.0',
  PRIVACY_POLICY_VERSION: '1.0',
  OFFER_VERSION: '1.0',

  // Rate limiting
  API_RATE_LIMIT: 100, // requests per minute
  WS_RECONNECT_DELAY: 5000, // 5 seconds
  WS_RECONNECT_MAX_ATTEMPTS: 10,

  // Timeouts
  API_TIMEOUT: 30000, // 30 seconds
  WS_PING_TIMEOUT: 30000, // 30 seconds
  WS_PONG_TIMEOUT: 10000, // 10 seconds

  // Logging
  LOG_LEVEL: 'info', // 'error', 'warn', 'info', 'debug'

  // Features
  FEATURE_APPOINTMENTS: true,
  FEATURE_EPRESCRIPTIONS: true,
  FEATURE_REMINDERS: true,
  FEATURE_REVIEWS: true,
  FEATURE_FILE_UPLOAD: true,
  FEATURE_CLOUD_BACKUP: true,
  FEATURE_PUSH_NOTIFICATIONS: true,
  FEATURE_MICROPAYMENTS: true,

  // Doctor convenience settings
  DEFAULT_CONVENIENT_TIME: '09:00-18:00',

  // Patient settings
  PATIENT_IDENTIFICATION: 'unique_login_per_doctor',

  // Clinic settings
  CLINIC_CODE_LENGTH: 8,
  DOCTOR_CODE_LENGTH: 12,

  // QR code settings
  QR_CODE_SIZE: 256,
  QR_CODE_COLOR: qrColors.foreground,
  QR_CODE_BACKGROUND: qrColors.background,

  // Animation settings
  ANIMATION_DURATION: 300,

  // Pagination
  PAGINATION_LIMIT: 20,

  // Search
  SEARCH_DEBOUNCE_MS: 500,
};

config._buildReleaseConfigFromValues = buildReleaseConfigFromValues;

// Export configuration
module.exports = config;
