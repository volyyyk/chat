/**
 * Authentication Routes
 * Handles user registration, login, logout, password reset, etc.
 */

const express = require('express');
const router = express.Router();
const AuthService = require('../services/authService');
const { validate } = require('../middleware/validation');
const { authenticate } = require('../middleware/auth');
const crypto = require('crypto');
const authCookie = require('../utils/authCookie');
const { isProductionLike } = require('../utils/runtimeEnvironment');
const { hashOneTimeToken, safeHexEqual } = require('../utils/oneTimeToken');
const { authSchema, registerSchema, loginSchema, forgotPasswordSchema, resetPasswordSchema, changePasswordSchema, refreshTokenSchema, phoneRequestSchema, phoneVerifySchema } = require('../validators/auth');

function rejectUntrustedCookieRequest(req, res) {
  if (authCookie.isWebCookieTransport(req) && !authCookie.isTrustedWebRequest(req)) {
    res.status(403).json({
      error: 'Forbidden',
      message: 'Untrusted origin for cookie-authenticated request',
    });
    return true;
  }
  return false;
}



/**
 * @swagger
 * tags:
 *   name: Authentication
 *   description: User authentication endpoints
 */

/**
 * @swagger
 * /api/auth/register:
 *   post:
 *     summary: Register new user
 *     tags: [Authentication]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/RegisterRequest'
 *     responses:
 *       201:
 *         description: User registered successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AuthResponse'
 *       400:
 *         description: Validation error
 *       409:
 *         description: User already exists
 */
router.post('/register', validate(registerSchema), async (req, res, next) => {
  try {
    if (rejectUntrustedCookieRequest(req, res)) return;
    const { email, password, phone, role, firstName, lastName, middleName, clinicCode, category } = req.body;

    // A doctor who picks "other" must name the specialty in free text
    const customSpecialty = req.body.customSpecialty;
    if (role === 'doctor' && category === 'other' && !(typeof customSpecialty === 'string' && customSpecialty.trim())) {
      return res.status(400).json({
        error: 'Custom specialty is required when category is other',
      });
    }

    // Check if clinic code is required for doctor registration
    if (role === 'doctor' && !clinicCode) {
      return res.status(400).json({
        error: 'Clinic code is required for doctor registration',
      });
    }

    // Validate password
    const passwordValidation = AuthService.validatePassword(password);
    if (!passwordValidation.isValid) {
      return res.status(400).json({
        error: 'Password validation failed',
        details: passwordValidation.errors,
      });
    }

    // Check if clinic exists (for doctor registration)
    if (role === 'doctor' && clinicCode) {
      const models = require('../models');
      const clinic = await models.Clinic.findOne({ where: { code: clinicCode } });
      if (!clinic) {
        return res.status(400).json({
          error: 'Invalid clinic code',
        });
      }
    }

    // Create user
    const userData = {
      email,
      password,
      phone,
      role,
      firstName,
      lastName,
      middleName,
    };

    // For doctor, set clinic code
    if (role === 'doctor' && clinicCode) {
      userData.clinicCode = clinicCode;
    }

    const user = await AuthService.register(userData);

    // For doctor, create doctor profile
    if (role === 'doctor') {
      const models = require('../models');
      // Free-text specialty ("other"): reuse an existing Specialty by its
      // unique name or create it, then link it as the doctor's primary one.
      let primarySpecialtyId = null;
      if (category === 'other' && customSpecialty) {
        const [specialty] = await models.Specialty.findOrCreate({
          where: { name: customSpecialty.trim() },
          defaults: { name: customSpecialty.trim(), isActive: true },
        });
        primarySpecialtyId = specialty.id;
      }
      await models.Doctor.create({
        userId: user.id,
        clinicId: clinicCode ? (await models.Clinic.findOne({ where: { code: clinicCode } })).id : null,
        invitationStatus: 'pending',
        category: category || null,
        primarySpecialtyId,
      });
    }

    // For patient, create patient profile
    if (role === 'patient') {
      const models = require('../models');
      await models.Patient.create({
        userId: user.id,
      });
    }

    // Generate tokens
    const tokenPayload = {
      id: user.id,
      email: user.email,
      role: user.role,
    };

    const accessToken = AuthService.generateToken(tokenPayload);
    const refreshToken = await AuthService.generateRefreshToken({
      id: user.id,
      email: user.email,
      ipAddress: req.ip,
      userAgent: req.get('User-Agent'),
    });

    // Doctor registration creates a pending profile. Do not issue a browser
    // session until clinic approval; native legacy response remains unchanged.
    if (authCookie.isWebCookieTransport(req) && role === 'doctor') {
      await AuthService.revokeRefreshToken(refreshToken, 'pending_doctor_registration', user.id);
      return res.status(201).json({ user: AuthService.sanitizeUser(user) });
    }

    // authenticate() only accepts a token with an active Session row behind it.
    await AuthService.createAccessSession(user.id, accessToken, req);

    authCookie.sendAuthResult(req, res, {
      user: AuthService.sanitizeUser(user),
      accessToken,
      refreshToken,
      expiresIn: process.env.JWT_EXPIRES_IN,
    }, 201);
  } catch (error) {
    next(error);
  }
});

/**
 * @swagger
 * /api/auth/login:
 *   post:
 *     summary: Login user
 *     tags: [Authentication]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/LoginRequest'
 *     responses:
 *       200:
 *         description: Login successful
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/AuthResponse'
 *       401:
 *         description: Invalid credentials
 */
router.post('/login', validate(loginSchema), async (req, res, next) => {
  try {
    if (rejectUntrustedCookieRequest(req, res)) return;
    const { email, password } = req.body;
    const result = await AuthService.login(email, password, req);
    authCookie.sendAuthResult(req, res, result);
  } catch (error) {
    res.status(401).json({ error: error.message });
  }
});

/**
 * @swagger
 * /api/auth/refresh:
 *   post:
 *     summary: Refresh access token
 *     tags: [Authentication]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/RefreshTokenRequest'
 *     responses:
 *       200:
 *         description: Token refreshed successfully
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/RefreshTokenResponse'
 *       401:
 *         description: Invalid refresh token
 */
router.post('/refresh', validate(refreshTokenSchema), async (req, res, next) => {
  try {
    if (rejectUntrustedCookieRequest(req, res)) return;
    const refreshToken = authCookie.isWebCookieTransport(req)
      ? authCookie.getRefreshToken(req)
      : req.body.refreshToken;
    if (!refreshToken) return res.status(401).json({ error: 'Invalid refresh token' });
    const result = await AuthService.refreshToken(refreshToken, req);
    authCookie.sendAuthResult(req, res, result);
  } catch (error) {
    const authenticationFailures = new Set([
      'Invalid refresh token',
      'Refresh token has been revoked',
      'Refresh token has expired',
      'Account is inactive',
      'Doctor account not verified. Please contact clinic administration.',
    ]);
    if (!authenticationFailures.has(error.message)) return next(error);
    if (authCookie.isWebCookieTransport(req)) authCookie.clearAuthCookies(res);
    res.status(401).json({ error: error.message });
  }
});

/**
 * @swagger
 * /api/auth/logout:
 *   post:
 *     summary: Logout user
 *     tags: [Authentication]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Logout successful
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message:
 *                   type: string
 *                   example: Logged out successfully
 */
router.post('/logout', authenticate(), async (req, res, next) => {
  try {
    if (rejectUntrustedCookieRequest(req, res)) return;
    const userId = req.user.id;
    const token = req.headers.authorization?.split(' ')[1];
    const result = await AuthService.logout(userId, token);
    if (authCookie.isWebCookieTransport(req)) authCookie.clearAuthCookies(res);
    res.json(result);
  } catch (error) {
    next(error);
  }
});

/**
 * @swagger
 * /api/auth/forgot-password:
 *   post:
 *     summary: Request password reset
 *     tags: [Authentication]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/ForgotPasswordRequest'
 *     responses:
 *       200:
 *         description: Reset link sent (if user exists)
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message:
 *                   type: string
 */
router.post('/forgot-password', validate(forgotPasswordSchema), async (req, res, next) => {
  try {
    const { email } = req.body;
    const result = await AuthService.forgotPassword(email);
    res.status(result.deliveryConfigured === false ? 503 : 200).json(result);
  } catch (error) {
    next(error);
  }
});

/**
 * @swagger
 * /api/auth/reset-password:
 *   post:
 *     summary: Reset password with token
 *     tags: [Authentication]
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/ResetPasswordRequest'
 *     responses:
 *       200:
 *         description: Password reset successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message:
 *                   type: string
 *       400:
 *         description: Invalid or expired token
 */
router.post('/reset-password', validate(resetPasswordSchema), async (req, res, next) => {
  try {
    const { token, newPassword } = req.body;
    const result = await AuthService.resetPassword(token, newPassword);
    res.json(result);
  } catch (error) {
    res.status(400).json({ error: error.message });
  }
});

/**
 * @swagger
 * /api/auth/change-password:
 *   post:
 *     summary: Change password (authenticated)
 *     tags: [Authentication]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             $ref: '#/components/schemas/ChangePasswordRequest'
 *     responses:
 *       200:
 *         description: Password changed successfully
 *         content:
 *           application/json:
 *             schema:
 *               type: object
 *               properties:
 *                 message:
 *                   type: string
 *       401:
 *         description: Current password is incorrect
 */
router.post('/change-password', authenticate(), validate(changePasswordSchema), async (req, res, next) => {
  try {
    const userId = req.user.id;
    const { currentPassword, newPassword } = req.body;
    const result = await AuthService.changePassword(userId, currentPassword, newPassword);
    res.json(result);
  } catch (error) {
    res.status(401).json({ error: error.message });
  }
});

/**
 * @swagger
 * /api/auth/me:
 *   get:
 *     summary: Get current user
 *     tags: [Authentication]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Current user data
 *         content:
 *           application/json:
 *             schema:
 *               $ref: '#/components/schemas/User'
 */
router.get('/me', authenticate(), async (req, res, next) => {
  try {
    const userId = req.user.id;
    const models = require('../models');
    
    const user = await models.User.findByPk(userId, {
      include: [
        { model: models.Doctor, as: 'doctorProfile' },
        { model: models.Patient, as: 'patientProfile' },
        { model: models.Clinic, as: 'clinic' },
      ],
    });

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    res.json(AuthService.sanitizeUser(user));
  } catch (error) {
    next(error);
  }
});

/**
 * @swagger
 * /api/auth/verify-email:
 *   post:
 *     summary: Verify email address
 *     tags: [Authentication]
 *     security:
 *       - bearerAuth: []
 *     requestBody:
 *       required: true
 *       content:
 *         application/json:
 *           schema:
 *             type: object
 *             required:
 *               - token
 *             properties:
 *               token:
 *                 type: string
 *     responses:
 *       200:
 *         description: Email verified successfully
 */
router.post('/verify-email', async (req, res, next) => {
  try {
    const { token } = req.body;
    const models = require('../models');
    
    const verificationToken = await models.VerificationToken.findOne({
      where: { token },
      include: [{ model: models.User, as: 'user' }],
    });

    if (!verificationToken) {
      return res.status(400).json({ error: 'Invalid verification token' });
    }

    if (verificationToken.expiresAt < new Date()) {
      return res.status(400).json({ error: 'Verification token has expired' });
    }

    if (verificationToken.usedAt) {
      return res.status(400).json({ error: 'Verification token has already been used' });
    }

    await verificationToken.user.update({
      emailVerified: true,
    });

    await verificationToken.update({ usedAt: new Date() });

    res.json({ message: 'Email verified successfully' });
  } catch (error) {
    next(error);
  }
});

/**
 * @swagger
 * /api/auth/resend-verification:
 *   post:
 *     summary: Resend verification email
 *     tags: [Authentication]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Verification email resent
 */
router.post('/resend-verification', authenticate(), async (req, res, next) => {
  try {
    if (isProductionLike()) {
      return res.status(503).json({
        code: 'EMAIL_PROVIDER_NOT_CONFIGURED',
        error: 'Email delivery is not configured in this environment',
      });
    }
    const userId = req.user.id;
    const models = require('../models');
    const user = await models.User.findByPk(userId);
    if (!user) return res.status(404).json({ error: 'User not found' });
    if (user.emailVerified) return res.json({ message: 'Email is already verified' });

    const token = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
    await models.VerificationToken.create({
      token,
      userId: user.id,
      expiresAt,
      type: 'email_verification',
    });

    // Development/test only: no external email is sent by this build.
    res.json({
      message: 'Verification token generated for development; no email was sent',
      devToken: token,
    });
  } catch (error) {
    next(error);
  }
});
/**
 * @swagger
 * /api/auth/phone/request-code:
 *   post:
 *     summary: Request SMS verification code (phone identification, 149-FZ st. 10.1)
 *     tags: [Authentication]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: SMS code is exposed only in development/test; staging and production require a configured provider
 *       400:
 *         description: No phone number provided
 *       503:
 *         description: SMS provider is not configured
 */
router.post('/phone/request-code', authenticate(), validate(phoneRequestSchema), async (req, res, next) => {
  try {
    if (isProductionLike()) {
      return res.status(503).json({
        code: 'SMS_PROVIDER_NOT_CONFIGURED',
        error: 'SMS delivery is not configured in this environment',
      });
    }
    const userId = req.user.id;
    const models = require('../models');

    const user = await models.User.findByPk(userId);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // 149-ФЗ ст. 10.1: идентификация по абонентскому номеру. Номер берётся
    // из тела (смена) или уже сохранённый на пользователе.
    const phone = req.body.phone || user.phone;
    if (!phone) {
      return res.status(400).json({ error: 'Phone number is required' });
    }

    // Смена номера сбрасывает верификацию: подтверждённым должен быть
    // именно текущий номер.
    if (phone !== user.phone) {
      await user.update({ phone, phoneVerified: false });
    }

    // Прошлые неиспользованные коды инвалидируются (активен один код).
    await models.VerificationToken.update(
      { usedAt: new Date() },
      { where: { userId: user.id, type: 'phone', usedAt: null } }
    );

    // Одноразовый код: 6 цифр, срок жизни 10 минут. В БД сохраняется только
    // HMAC digest, привязанный к пользователю; сам OTP не раскрывается при dump БД.
    const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
    const token = hashOneTimeToken(code, 'phone-verification', user.id);
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000);

    await models.VerificationToken.create({
      token,
      userId: user.id,
      expiresAt,
      type: 'phone',
    });

    const response = { message: 'SMS verification code sent', phone };
    // Dev/test only. Staging and production are treated as production-like.
    if (!isProductionLike()) {
      response.devCode = code;
    }
    res.json(response);
  } catch (error) {
    next(error);
  }
});

/**
 * @swagger
 * /api/auth/phone/verify:
 *   post:
 *     summary: Verify phone with SMS code (identification, 149-FZ st. 10.1)
 *     tags: [Authentication]
 *     security:
 *       - bearerAuth: []
 *     responses:
 *       200:
 *         description: Phone verified (user.phoneVerified = true)
 *       400:
 *         description: Invalid, expired or already used code
 */
router.post('/phone/verify', authenticate(), validate(phoneVerifySchema), async (req, res, next) => {
  try {
    const userId = req.user.id;
    const models = require('../models');

    const { code } = req.body;

    const verificationToken = await models.VerificationToken.findOne({
      where: { userId, type: 'phone', usedAt: null },
    });

    if (!verificationToken) {
      return res.status(400).json({ error: 'Verification code not found or already used' });
    }

    const expected = hashOneTimeToken(code, 'phone-verification', userId);
    if (!safeHexEqual(verificationToken.token, expected)) {
      return res.status(400).json({ error: 'Invalid verification code' });
    }

    const consumedAt = new Date();
    if (verificationToken.expiresAt < consumedAt) {
      return res.status(400).json({ error: 'Verification code has expired' });
    }

    // Atomically claim the code so concurrent requests cannot reuse it.
    const [consumedRows] = await models.VerificationToken.update(
      { usedAt: consumedAt },
      {
        where: {
          id: verificationToken.id,
          userId,
          type: 'phone',
          usedAt: null,
          expiresAt: { [models.Sequelize.Op.gt]: consumedAt },
        },
      }
    );
    if (consumedRows !== 1) {
      return res.status(400).json({ error: 'Verification code is invalid, expired, or already used' });
    }

    const user = await models.User.findByPk(userId);
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }
    await user.update({ phoneVerified: true });

    res.json({ message: 'Phone verified successfully', phoneVerified: true });
  } catch (error) {
    next(error);
  }
});
/**
 * @swagger
 * /api/auth/oauth/config:
 *   get:
 *     summary: Какие OAuth-провайдеры включены (публично)
 *     tags: [Authentication]
 *     responses:
 *       200:
 *         description: Флаги включённости провайдеров
 */
router.get('/oauth/config', (req, res) => {
  res.json({
    telegram: {
      enabled: !!process.env.TELEGRAM_BOT_TOKEN,
      botUsername: process.env.TELEGRAM_BOT_USERNAME || null,
    },
    vk: {
      enabled: !!process.env.VK_CLIENT_ID,
      clientId: process.env.VK_CLIENT_ID || null,
    },
    // MAX: Bot API есть, но публикация ботов — только через верифицированное
    // юрлицо РФ; публичного OAuth для всех нет. WhatsApp: официального
    // бесплатного «входа через WhatsApp» не существует (только платные
    // OTP-сервисы). Оба — осознанно выключены, см. readme_for_AI.md.
    max: { enabled: false },
    whatsapp: { enabled: false },
  });
});

/**
 * @swagger
 * /api/auth/oauth/telegram:
 *   post:
 *     summary: Вход через Telegram Login Widget (публично)
 *     tags: [Authentication]
 *     responses:
 *       200:
 *         description: Сессия создана (как POST /api/auth/login)
 *       401:
 *         description: Подпись неверна или данные устарели
 *       501:
 *         description: Провайдер не настроен (TELEGRAM_BOT_TOKEN)
 */
router.post('/oauth/telegram', async (req, res, next) => {
  try {
    if (rejectUntrustedCookieRequest(req, res)) return;
    const botToken = process.env.TELEGRAM_BOT_TOKEN;
    if (!botToken) {
      return res.status(501).json({ error: 'Telegram auth is not configured' });
    }
    const data = req.body || {};
    const check = require('../utils/oauthVerify').verifyTelegramAuth(data, botToken);
    if (!check.ok) {
      return res.status(401).json({ error: check.reason });
    }
    const result = await AuthService.oauthLogin({
      provider: 'telegram',
      providerId: String(data.id),
      providerUsername: data.username || null,
      firstName: data.first_name || null,
      lastName: data.last_name || null,
      req,
    });
    authCookie.sendAuthResult(req, res, result);
  } catch (error) {
    next(error);
  }
});

/**
 * @swagger
 * /api/auth/oauth/vk:
 *   post:
 *     summary: Вход через VK ID (обмен authorization_code, публично)
 *     tags: [Authentication]
 *     responses:
 *       200:
 *         description: Сессия создана (как POST /api/auth/login)
 *       400:
 *         description: Нужны code и codeVerifier (PKCE)
 *       401:
 *         description: Обмен кода не удался
 *       501:
 *         description: Провайдер не настроен (VK_CLIENT_ID)
 */
router.post('/oauth/vk', async (req, res, next) => {
  try {
    if (rejectUntrustedCookieRequest(req, res)) return;
    const clientId = process.env.VK_CLIENT_ID;
    if (!clientId) {
      return res.status(501).json({ error: 'VK ID auth is not configured' });
    }
    const { code, codeVerifier, deviceId } = req.body || {};
    if (!code || !codeVerifier) {
      return res.status(400).json({ error: 'code and codeVerifier are required' });
    }
    // OAuth 2.1 + PKCE: обмен authorization_code на токены (id.vk.ru).
    const form = new URLSearchParams({
      grant_type: 'authorization_code',
      client_id: clientId,
      code,
      code_verifier: codeVerifier,
    });
    if (process.env.VK_CLIENT_SECRET) form.set('client_secret', process.env.VK_CLIENT_SECRET);
    if (deviceId) form.set('device_id', deviceId);
    const tokenRes = await fetch('https://id.vk.ru/oauth2/auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
    const tokenData = await tokenRes.json().catch(() => ({}));
    if (!tokenRes.ok || !tokenData.access_token) {
      return res.status(401).json({ error: 'VK ID code exchange failed' });
    }
    // Профиль (uid, имя, email) — best-effort: без него вход всё равно работает.
    let vkUser = {};
    try {
      const infoRes = await fetch('https://id.vk.ru/oauth2/user_info', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ access_token: tokenData.access_token }).toString(),
      });
      if (infoRes.ok) {
        const j = await infoRes.json();
        vkUser = (j && j.user) || j || {};
      }
    } catch (e) {
      vkUser = {};
    }
    const vkId = String(vkUser.uid || tokenData.user_id || '');
    if (!vkId) {
      return res.status(401).json({ error: 'VK ID did not return user id' });
    }
    const result = await AuthService.oauthLogin({
      provider: 'vk',
      providerId: vkId,
      email: vkUser.email || tokenData.email || null,
      phone: vkUser.phone || tokenData.phone || null,
      firstName: vkUser.first_name || null,
      lastName: vkUser.last_name || null,
      req,
    });
    authCookie.sendAuthResult(req, res, result);
  } catch (error) {
    next(error);
  }
});

module.exports = router;

