'use strict';

const {
  parsePublicUrl,
  getPublicUrl,
  getPublicUrls,
  validatePublicUrlEnv,
} = require('../src/config/publicUrls');

describe('publicUrls', () => {
  test('returns explicit configuration errors instead of guessed domains', () => {
    expect(() => getPublicUrl('frontend', {})).toThrow(
      expect.objectContaining({ code: 'FRONTEND_URL_NOT_CONFIGURED', statusCode: 500 })
    );
    expect(() => getPublicUrl('api', { PUBLIC_API_URL: '   ' })).toThrow(
      expect.objectContaining({ code: 'PUBLIC_API_URL_NOT_CONFIGURED' })
    );
    expect(() => getPublicUrl('storage', {})).toThrow(
      expect.objectContaining({ code: 'PUBLIC_STORAGE_URL_NOT_CONFIGURED' })
    );
  });

  test('rejects relative, credential-bearing and non-HTTPS release URLs', () => {
    expect(parsePublicUrl('FRONTEND_URL', 'loomed.ru').ok).toBe(false);
    expect(parsePublicUrl('FRONTEND_URL', 'ftp://example.test').ok).toBe(false);
    expect(parsePublicUrl('FRONTEND_URL', 'https://user:secret@example.test').ok).toBe(false);
    expect(parsePublicUrl('PUBLIC_API_URL', 'http://api.example.test', { requireHttps: true }).ok).toBe(false);
    expect(parsePublicUrl('PUBLIC_API_URL', 'https://api.example.test?x=1').ok).toBe(false);
    expect(parsePublicUrl('PUBLIC_API_URL', 'https://api.example.test#frag').ok).toBe(false);
  });

  test('normalises trailing slashes and exposes all three public addresses', () => {
    const urls = getPublicUrls({
      FRONTEND_URL: 'https://app.example.test/',
      PUBLIC_API_URL: 'https://api.example.test/',
      PUBLIC_STORAGE_URL: 'https://storage.example.test/',
    });
    expect(urls).toEqual({
      frontendUrl: 'https://app.example.test',
      apiUrl: 'https://api.example.test',
      storageUrl: 'https://storage.example.test',
    });
  });

  test('validatePublicUrlEnv reports every missing variable', () => {
    const failures = validatePublicUrlEnv({ PUBLIC_API_URL: 'http://insecure.example.test' });
    expect(failures).toHaveLength(3);
    expect(failures.join('\n')).toContain('FRONTEND_URL');
    expect(failures.join('\n')).toContain('PUBLIC_API_URL');
    expect(failures.join('\n')).toContain('PUBLIC_STORAGE_URL');
  });
});
