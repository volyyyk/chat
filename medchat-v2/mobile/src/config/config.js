/**
 * MedChat Mobile App Configuration
 * API endpoints, WebSocket URLs, and app settings
 */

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
const DEV_API_URL = API_URL_OVERRIDE || `http://${devHost}:3000`;

// Development configuration (local server)
const DEV_CONFIG = {
  API_BASE_URL: DEV_API_URL,
  WS_BASE_URL: WS_URL_OVERRIDE || DEV_API_URL,
  MINIO_ENDPOINT: devHost,
  MINIO_PORT: 9000,
  MINIO_USE_SSL: false,
};

// Production configuration (replace with your production server)
const PROD_CONFIG = {
  API_BASE_URL: API_URL_OVERRIDE || 'https://api.medchat.ru',
  WS_BASE_URL: WS_URL_OVERRIDE || 'https://api.medchat.ru',
  MINIO_ENDPOINT: 'storage.medchat.ru',
  MINIO_PORT: 443,
  MINIO_USE_SSL: true,
};

// Staging configuration
const STAGING_CONFIG = {
  API_BASE_URL: API_URL_OVERRIDE || 'https://staging-api.medchat.ru',
  WS_BASE_URL: WS_URL_OVERRIDE || 'https://staging-api.medchat.ru',
  MINIO_ENDPOINT: 'staging-storage.medchat.ru',
  MINIO_PORT: 443,
  MINIO_USE_SSL: true,
};

// Get configuration based on environment
const getConfig = () => {
  const env = process.env.NODE_ENV || 'development';

  switch (env.toLowerCase()) {
    case 'production':
      return PROD_CONFIG;
    case 'staging':
      return STAGING_CONFIG;
    default:
      return DEV_CONFIG;
  }
};

// App configuration
const config = {
  ...getConfig(),

  // App settings
  APP_NAME: 'MedChat',
  APP_VERSION: '2.0.1',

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
  NOTIFICATION_TITLE: 'MedChat',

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
  QR_CODE_COLOR: '#000000',
  QR_CODE_BACKGROUND: '#ffffff',

  // Animation settings
  ANIMATION_DURATION: 300,

  // Pagination
  PAGINATION_LIMIT: 20,

  // Search
  SEARCH_DEBOUNCE_MS: 500,
};

// Export configuration
module.exports = config;
), '') : value);
const API_URL_OVERRIDE = normalizeBaseUrl(process.env.EXPO_PUBLIC_API_URL || expoExtra.apiUrl);
const WS_URL_OVERRIDE = normalizeBaseUrl(process.env.EXPO_PUBLIC_WS_URL || expoExtra.wsUrl || API_URL_OVERRIDE);
const DEV_API_URL = API_URL_OVERRIDE || `http://${devHost}:3000`;

// Development configuration (local server)
const DEV_CONFIG = {
  API_BASE_URL: DEV_API_URL,
  WS_BASE_URL: WS_URL_OVERRIDE || DEV_API_URL,
  MINIO_ENDPOINT: devHost,
  MINIO_PORT: 9000,
  MINIO_USE_SSL: false,
};

// Production configuration (replace with your production server)
const PROD_CONFIG = {
  API_BASE_URL: API_URL_OVERRIDE || 'https://api.medchat.ru',
  WS_BASE_URL: WS_URL_OVERRIDE || 'https://api.medchat.ru',
  MINIO_ENDPOINT: 'storage.medchat.ru',
  MINIO_PORT: 443,
  MINIO_USE_SSL: true,
};

// Staging configuration
const STAGING_CONFIG = {
  API_BASE_URL: API_URL_OVERRIDE || 'https://staging-api.medchat.ru',
  WS_BASE_URL: WS_URL_OVERRIDE || 'https://staging-api.medchat.ru',
  MINIO_ENDPOINT: 'staging-storage.medchat.ru',
  MINIO_PORT: 443,
  MINIO_USE_SSL: true,
};

// Get configuration based on environment
const getConfig = () => {
  const env = process.env.NODE_ENV || 'development';

  switch (env.toLowerCase()) {
    case 'production':
      return PROD_CONFIG;
    case 'staging':
      return STAGING_CONFIG;
    default:
      return DEV_CONFIG;
  }
};

// App configuration
const config = {
  ...getConfig(),

  // App settings
  APP_NAME: 'MedChat',
  APP_VERSION: '2.0.1',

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
  NOTIFICATION_TITLE: 'MedChat',

  // Payment settings (test mode)
  // The server is authoritative; hide test-only UI in production by default.
  TEST_BALANCE_ENABLED: process.env.EXPO_PUBLIC_TEST_BALANCE_ENABLED === 'true'
    || !['production', 'staging'].includes((process.env.NODE_ENV || 'development').toLowerCase()),
  MESSAGE_COST_RUB: 50, // 50 RUB per message after free period
  FREE_MESSAGE_DAYS: 30, // Free messages for 30 days after appointment
  DOCTOR_SHARE_PERCENT: 80, // 80% to doctor (matches server)
  CLINIC_SHARE_PERCENT: 20, // 20% to clinic

  // Backup settings
  BACKUP_ENCRYPTION: 'AES-256-CBC',
  BACKUP_PBKDF2_ITERATIONS: 100000,
  BACKUP_SALT_LENGTH: 16,
  BACKUP_IV_LENGTH: 16,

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
  QR_CODE_COLOR: '#000000',
  QR_CODE_BACKGROUND: '#ffffff',

  // Animation settings
  ANIMATION_DURATION: 300,

  // Pagination
  PAGINATION_LIMIT: 20,

  // Search
  SEARCH_DEBOUNCE_MS: 500,
};

// Export configuration
module.exports = config;
