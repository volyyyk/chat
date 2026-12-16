'use strict';

const { getFrontendUrl, buildFrontendUrl } = require('../src/utils/frontendUrl');

describe('frontendUrl', () => {
  test('без FRONTEND_URL — явная диагностическая ошибка, а не домен по умолчанию', () => {
    expect(() => getFrontendUrl({})).toThrow(
      expect.objectContaining({ code: 'FRONTEND_URL_NOT_CONFIGURED', statusCode: 500 })
    );
    expect(() => getFrontendUrl({ FRONTEND_URL: '   ' })).toThrow(
      expect.objectContaining({ code: 'FRONTEND_URL_NOT_CONFIGURED' })
    );
  });

  test('некорректный FRONTEND_URL отклоняется', () => {
    expect(() => getFrontendUrl({ FRONTEND_URL: 'medchat.ru' })).toThrow(
      expect.objectContaining({ code: 'FRONTEND_URL_INVALID' })
    );
    expect(() => getFrontendUrl({ FRONTEND_URL: 'ftp://example.test' })).toThrow(
      expect.objectContaining({ code: 'FRONTEND_URL_INVALID' })
    );
    expect(() => getFrontendUrl({ FRONTEND_URL: 'https://user:pass@example.test' })).toThrow(
      expect.objectContaining({ code: 'FRONTEND_URL_INVALID' })
    );
  });

  test('buildFrontendUrl склеивает путь с учётом базового пути и слэша', () => {
    const original = process.env.FRONTEND_URL;
    try {
      process.env.FRONTEND_URL = 'https://example.test/app/';
      expect(getFrontendUrl()).toBe('https://example.test/app');
      expect(buildFrontendUrl('/connect', { token: 'a b' })).toBe(
        'https://example.test/app/connect?token=a+b'
      );
    } finally {
      if (original === undefined) delete process.env.FRONTEND_URL;
      else process.env.FRONTEND_URL = original;
    }
  });
});
