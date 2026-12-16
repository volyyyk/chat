/**
 * Mobile config contract: release builds never fall back to hardcoded domains.
 */

jest.mock('expo/virtual/env', () => ({ env: {} }), { virtual: true });
jest.mock('expo-constants', () => ({ default: { expoConfig: { extra: {} } } }), { virtual: true });

describe('mobile config public URLs', () => {
  const ORIGINAL_ENV = { ...process.env };

  const loadConfig = (nodeEnv) => {
    jest.resetModules();
    process.env = { ...ORIGINAL_ENV, NODE_ENV: nodeEnv };
    return require('./config');
  };

  afterEach(() => {
    process.env = { ...ORIGINAL_ENV };
    jest.resetModules();
  });

  test('production fails fast when public addresses are missing', () => {
    expect(() => loadConfig('production')).toThrow(/EXPO_PUBLIC_API_URL/);
  });

  test('staging rejects plain HTTP addresses', () => {
    const { _buildReleaseConfigFromValues: build } = loadConfig('development');
    expect(() => build('staging', {
      apiUrl: 'http://api.example.test',
      wsUrl: 'http://api.example.test',
      storageUrl: 'https://storage.example.test',
    })).toThrow(/https/);
  });

  test('production uses only explicitly configured HTTPS addresses', () => {
    const { _buildReleaseConfigFromValues: build } = loadConfig('development');
    const cfg = build('production', {
      apiUrl: 'https://api.example.test/',
      wsUrl: 'https://api.example.test/',
      storageUrl: 'https://storage.example.test/',
    });
    expect(cfg.API_BASE_URL).toBe('https://api.example.test');
    expect(cfg.WS_BASE_URL).toBe('https://api.example.test');
    expect(cfg.STORAGE_BASE_URL).toBe('https://storage.example.test');
    expect(cfg.MINIO_ENDPOINT).toBe('storage.example.test');
    expect(cfg.MINIO_PORT).toBe(443);
    expect(cfg.MINIO_USE_SSL).toBe(true);
    expect(cfg.ENVIRONMENT_NAME).toBe('production');
  });

  test('development keeps the LAN dev server fallback and never leaks it into release', () => {
    const dev = loadConfig('development');
    expect(dev.API_BASE_URL).toMatch(/^http:\/\/.+:3000$/);
    expect(dev.STORAGE_BASE_URL).toMatch(/^http:\/\/.+:9000$/);
    expect(dev.ENVIRONMENT_NAME).toBe('development');
  });
});
