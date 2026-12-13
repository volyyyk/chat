'use strict';

const authCookie = require('../src/utils/authCookie');

function request(headers = {}, method = 'POST') {
  return {
    method,
    headers,
    get(name) {
      return headers[name.toLowerCase()] || headers[name] || undefined;
    },
  };
}

describe('HttpOnly browser authentication cookies', () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
  });

  test('recognizes only the explicit MedChat browser transport marker', () => {
    expect(authCookie.isWebCookieTransport(request({ 'x-requested-with': 'MedChat-Web' }))).toBe(true);
    expect(authCookie.isWebCookieTransport(request({ 'x-requested-with': 'XMLHttpRequest' }))).toBe(false);
  });

  test('rejects unsafe cookie-authenticated requests from untrusted origins', () => {
    process.env.NODE_ENV = 'production';
    process.env.CORS_ORIGINS = 'https://app.medchat.example';
    const req = request({
      'x-requested-with': 'MedChat-Web',
      origin: 'https://attacker.example',
    });
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };
    const next = jest.fn();

    authCookie.csrfGuard(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(res.json).toHaveBeenCalledWith(expect.objectContaining({ error: 'Forbidden' }));
    expect(next).not.toHaveBeenCalled();
  });

  test('allows unsafe cookie-authenticated requests from configured origins', () => {
    process.env.NODE_ENV = 'production';
    process.env.CORS_ORIGINS = 'https://app.medchat.example';
    const req = request({
      'x-requested-with': 'MedChat-Web',
      origin: 'https://app.medchat.example',
    });
    const res = {};
    const next = jest.fn();

    authCookie.csrfGuard(req, res, next);

    expect(next).toHaveBeenCalledTimes(1);
  });

  test('trusts localhost dev origins outside production even when CORS_ORIGINS points at a domain', () => {
    process.env.NODE_ENV = 'development';
    process.env.CORS_ORIGINS = 'https://app.medchat.example';
    const req = request({
      'x-requested-with': 'MedChat-Web',
      origin: 'http://127.0.0.1:3000',
    });
    const next = jest.fn();

    authCookie.csrfGuard(req, {}, next);

    expect(next).toHaveBeenCalledTimes(1);
  });

  test('does not trust localhost origins implicitly in production', () => {
    process.env.NODE_ENV = 'production';
    process.env.CORS_ORIGINS = 'https://app.medchat.example';
    const req = request({
      'x-requested-with': 'MedChat-Web',
      origin: 'http://127.0.0.1:3000',
    });
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };
    const next = jest.fn();

    authCookie.csrfGuard(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  test('rejects a cross-site browser request from a foreign Origin', () => {
    process.env.NODE_ENV = 'production';
    process.env.CORS_ORIGINS = 'https://app.medchat.example';
    const req = request({
      'x-requested-with': 'MedChat-Web',
      host: 'app.medchat.example',
      origin: 'https://attacker.example',
      'sec-fetch-site': 'cross-site',
    });
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };
    const next = jest.fn();

    authCookie.csrfGuard(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  test('rejects an opaque Origin from a sandboxed frame', () => {
    process.env.NODE_ENV = 'production';
    process.env.CORS_ORIGINS = 'https://app.medchat.example';
    const req = request({
      'x-requested-with': 'MedChat-Web',
      host: 'app.medchat.example',
      origin: 'null',
    });
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };
    const next = jest.fn();

    authCookie.csrfGuard(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  test('rejects cookie-auth requests that carry neither Origin nor Sec-Fetch-Site', () => {
    process.env.NODE_ENV = 'production';
    process.env.CORS_ORIGINS = 'https://app.medchat.example';
    const req = request({
      'x-requested-with': 'MedChat-Web',
      host: 'app.medchat.example',
    });
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };
    const next = jest.fn();

    authCookie.csrfGuard(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  test('allows same-origin requests when a reverse proxy keeps Host without the port', () => {
    process.env.NODE_ENV = 'production';
    process.env.CORS_ORIGINS = 'https://app.medchat.example';
    const req = request({
      'x-requested-with': 'MedChat-Web',
      host: 'app.medchat.example',
      origin: 'https://app.medchat.example',
    });
    const next = jest.fn();

    authCookie.csrfGuard(req, {}, next);

    expect(next).toHaveBeenCalledTimes(1);
  });

  test('rejects a same-host Origin that names another port', () => {
    process.env.NODE_ENV = 'production';
    process.env.CORS_ORIGINS = 'https://app.medchat.example';
    const req = request({
      'x-requested-with': 'MedChat-Web',
      host: 'app.medchat.example',
      origin: 'https://app.medchat.example:8443',
    });
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };
    const next = jest.fn();

    authCookie.csrfGuard(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  test('rejects an http Origin for the same host on an HTTPS request', () => {
    process.env.NODE_ENV = 'production';
    process.env.CORS_ORIGINS = 'https://app.medchat.example';
    const req = request({
      'x-requested-with': 'MedChat-Web',
      host: 'app.medchat.example',
      origin: 'http://app.medchat.example',
      'x-forwarded-proto': 'https',
    });
    req.secure = true;
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };
    const next = jest.fn();

    authCookie.csrfGuard(req, res, next);

    // Схема — часть origin: страница по http на том же домене не распоряжается
    // HTTPS-cookie, даже если Host совпадает.
    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  test('accepts the HTTPS Origin behind a TLS-terminating proxy', () => {
    process.env.NODE_ENV = 'production';
    process.env.CORS_ORIGINS = 'https://app.medchat.example';
    const req = request({
      'x-requested-with': 'MedChat-Web',
      host: 'app.medchat.example',
      origin: 'https://app.medchat.example',
      'x-forwarded-proto': 'https',
    });
    req.secure = true;
    const next = jest.fn();

    authCookie.csrfGuard(req, {}, next);

    expect(next).toHaveBeenCalledTimes(1);
  });

  test('keeps accepting older browsers that send Sec-Fetch-Site without Origin', () => {
    process.env.NODE_ENV = 'production';
    process.env.CORS_ORIGINS = 'https://app.medchat.example';
    const req = request({
      'x-requested-with': 'MedChat-Web',
      host: 'app.medchat.example',
      'sec-fetch-site': 'same-origin',
    });
    const next = jest.fn();

    authCookie.csrfGuard(req, {}, next);

    expect(next).toHaveBeenCalledTimes(1);
  });

  test('treats staging as production for origin trust and Secure cookies', () => {
    process.env.NODE_ENV = 'staging';
    process.env.APP_ENV = 'staging';
    process.env.CORS_ORIGINS = 'https://app.medchat.example';

    expect(authCookie.isTrustedOrigin('http://127.0.0.1:3000')).toBe(false);
    expect(authCookie.isTrustedOrigin('https://app.medchat.example')).toBe(true);

    const calls = [];
    authCookie.setAuthCookies({ cookie: (...args) => calls.push(args) }, {
      accessToken: 'access-test',
      refreshToken: 'refresh-test',
    });
    expect(calls[0][2]).toEqual(expect.objectContaining({ secure: true }));
  });

  test('sets HttpOnly, Secure, SameSite cookies with narrow paths and clears them', () => {
    process.env.NODE_ENV = 'production';
    process.env.AUTH_COOKIE_SECURE = 'true';
    process.env.AUTH_COOKIE_SAME_SITE = 'lax';
    const calls = [];
    const res = {
      cookie: (...args) => calls.push(['cookie', ...args]),
      clearCookie: (...args) => calls.push(['clearCookie', ...args]),
    };

    authCookie.setAuthCookies(res, {
      accessToken: 'access-test',
      refreshToken: 'refresh-test',
    });
    authCookie.clearAuthCookies(res);

    expect(calls[0][1]).toBe('medchat_access');
    expect(calls[0][3]).toEqual(expect.objectContaining({
      httpOnly: true, secure: true, sameSite: 'lax', path: '/api',
    }));
    expect(calls[1][1]).toBe('medchat_access');
    expect(calls[1][3]).toEqual(expect.objectContaining({
      httpOnly: true, secure: true, sameSite: 'lax', path: '/socket.io',
    }));
    expect(calls[2][1]).toBe('medchat_refresh');
    expect(calls[2][3]).toEqual(expect.objectContaining({
      httpOnly: true, secure: true, sameSite: 'lax', path: '/api/auth',
    }));
    expect(calls[3][1]).toBe('medchat_access');
    expect(calls[4][1]).toBe('medchat_access');
    expect(calls[5][1]).toBe('medchat_refresh');
  });

  test('rejects insecure SameSite=None cookie configuration', () => {
    process.env.NODE_ENV = 'development';
    process.env.AUTH_COOKIE_SECURE = 'false';
    process.env.AUTH_COOKIE_SAME_SITE = 'none';
    expect(() => authCookie.setAuthCookies({ cookie: jest.fn() }, {
      accessToken: 'a',
      refreshToken: 'r',
    })).toThrow('AUTH_COOKIE_SAME_SITE=none requires AUTH_COOKIE_SECURE=true');
  });

  test('cannot disable Secure cookies in production', () => {
    process.env.NODE_ENV = 'production';
    process.env.AUTH_COOKIE_SECURE = 'false';
    expect(() => authCookie.setAuthCookies({ cookie: jest.fn() }, {
      accessToken: 'a',
      refreshToken: 'r',
    })).toThrow('AUTH_COOKIE_SECURE cannot be disabled in production');
  });

  test('reads access and refresh cookies without exposing a cookie parser dependency', () => {
    const req = request({
      cookie: 'other=value; medchat_access=access%2Dtoken; medchat_refresh=refresh-token',
    }, 'GET');
    expect(authCookie.getAccessToken(req)).toBe('access-token');
    expect(authCookie.getRefreshToken(req)).toBe('refresh-token');
  });

  test('web auth responses strip all token fields after setting cookies', () => {
    const req = request({
      'x-requested-with': 'MedChat-Web',
      origin: 'http://localhost:3002',
    });
    const calls = [];
    const res = {
      cookie: (...args) => calls.push(args),
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };

    authCookie.sendAuthResult(req, res, {
      token: 'legacy-access',
      accessToken: 'access-token',
      refreshToken: 'refresh-token',
      user: { id: 'patient-1' },
    }, 201);

    expect(calls.map((call) => call[0])).toEqual(['medchat_access', 'medchat_access', 'medchat_refresh']);
    expect(res.status).toHaveBeenCalledWith(201);
    expect(res.json).toHaveBeenCalledWith({ user: { id: 'patient-1' } });
  });

  test('trusts same-origin browser requests even without CORS_ORIGINS in production', () => {
    process.env.NODE_ENV = 'production';
    delete process.env.CORS_ORIGINS;
    delete process.env.CORS_ORIGIN;
    const req = request({
      'x-requested-with': 'MedChat-Web',
      origin: 'https://medchat.example',
      'sec-fetch-site': 'same-origin',
      host: 'medchat.example',
    });
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };
    const next = jest.fn();

    authCookie.csrfGuard(req, res, next);

    expect(res.status).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });

  test('rejects a foreign Origin even when Sec-Fetch-Site claims same-origin', () => {
    // Origin приходит от страницы-источника, поэтому проверяется раньше
    // Sec-Fetch-Site: чужой Origin нельзя пропустить по заголовку браузера.
    process.env.NODE_ENV = 'production';
    process.env.CORS_ORIGINS = 'https://app.medchat.example';
    const req = request({
      'x-requested-with': 'MedChat-Web',
      origin: 'https://evil.example',
      'sec-fetch-site': 'same-origin',
      host: 'app.medchat.example',
    });
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };
    const next = jest.fn();

    authCookie.csrfGuard(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  test('trusts a proxied request whose Origin matches the Host it arrived on', () => {
    // Превью живёт на произвольном домене, которого нет в CORS_ORIGINS, а прокси
    // (as nginx) сохраняет Host, поэтому same-origin виден по совпадению Origin и Host.
    process.env.NODE_ENV = 'production';
    process.env.CORS_ORIGINS = 'https://app.medchat.example';
    const req = request({
      'x-requested-with': 'MedChat-Web',
      origin: 'http://preview-check.vercel.run:3000',
      host: 'preview-check.vercel.run:3000',
    });
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };
    const next = jest.fn();

    authCookie.csrfGuard(req, res, next);

    expect(res.status).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });

  test('rejects a foreign Origin even when the request carries our Host', () => {
    process.env.NODE_ENV = 'production';
    process.env.CORS_ORIGINS = 'https://app.medchat.example';
    const req = request({
      'x-requested-with': 'MedChat-Web',
      origin: 'https://attacker.example',
      host: 'app.medchat.example',
    });
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };
    const next = jest.fn();

    authCookie.csrfGuard(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });

  test('still rejects cross-site requests that claim to be same-site', () => {
    process.env.NODE_ENV = 'production';
    process.env.CORS_ORIGINS = 'https://app.medchat.example';
    const req = request({
      'x-requested-with': 'MedChat-Web',
      origin: 'https://attacker.example',
      'sec-fetch-site': 'cross-site',
    });
    const res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
    };
    const next = jest.fn();

    authCookie.csrfGuard(req, res, next);

    expect(res.status).toHaveBeenCalledWith(403);
    expect(next).not.toHaveBeenCalled();
  });
});
