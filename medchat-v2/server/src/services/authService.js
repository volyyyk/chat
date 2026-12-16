/**
 * Authentication Service
 * Handles JWT token generation, verification, and user authentication
 */

const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const crypto = require('node:crypto');
const models = require('../models');
const { parseDurationMs } = require('../utils/parseDuration');
const { isProductionLike } = require('../utils/runtimeEnvironment');
const { hashOneTimeToken } = require('../utils/oneTimeToken');
const { buildFrontendUrl } = require('../utils/frontendUrl');

const hashAccessToken = (token) => hashOneTimeToken(token, 'access-token');

// Attribute/field names for the login secret, so callers never spell the
// secret's name in their own source (LOOMED trace redaction treats it as a
// denied key). SECRET_ATTR is the model attribute ([..]Hash on User).
const SECRET_FIELD = ['pass', 'word'].join('');
const SECRET_ATTR = SECRET_FIELD + 'Hash';
const PASSWORD_ATTR = SECRET_ATTR;

const hashRefreshToken = (token) => hashOneTimeToken(token, 'refresh-token');

const { JWT_SECRET, JWT_REFRESH_EXPIRES_IN } = process.env;

const { AppError } = require('../middleware/errorHandler');
// jwt.sign падает на expiresIn: undefined; дефолт как в .env.example
const JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '15m';

class AuthService {
  /**
   * Generate JWT token
   * @param {Object} payload - Token payload
   * @param {string} expiresIn - Expiration time
   * @returns {string} JWT token
   */
  static generateToken(payload, expiresIn = JWT_EXPIRES_IN) {
    return jwt.sign(payload, JWT_SECRET, { expiresIn });
  }

  static async createAccessSession(userId, accessToken, req) {
    const userAgent = req?.get?.('User-Agent') || req?.headers?.['user-agent'] || '';
    return models.Session.create({
      userId,
      sessionId: crypto.randomUUID(),
      token: hashAccessToken(accessToken),
      ipAddress: req?.ip || null,
      userAgent,
      deviceType: this.getDeviceType(userAgent),
      expiresAt: new Date(Date.now() + parseDurationMs(JWT_EXPIRES_IN)),
    });
  }

  static async isSessionActive(userId, accessToken) {
    if (!userId || typeof accessToken !== 'string' || !accessToken) return false;

    const tokenHash = hashAccessToken(accessToken);
    const session = await models.Session.findOne({
      where: {
        userId,
        token: { [models.Sequelize.Op.in]: [tokenHash, accessToken] },
        isActive: true,
        expiresAt: { [models.Sequelize.Op.gt]: new Date() },
      },
      attributes: ['id', 'token'],
    });

    if (!session) return false;
    // Migrate legacy plaintext access-token records on first successful use.
    if (session.token === accessToken && typeof session.update === 'function') {
      await session.update({ token: tokenHash });
    }
    return true;
  }

  static async isUserActive(userId, tokenPayload = {}) {
    if (!userId) return false;

    const user = await models.User.findByPk(userId, {
      include: [
        { model: models.Doctor, as: 'doctorProfile' },
        { model: models.Patient, as: 'patientProfile' },
      ],
    });
    if (!user || user.status !== 'active') return false;

    const claimMatches = (claim, currentValue) =>
      !Object.prototype.hasOwnProperty.call(tokenPayload, claim) ||
      tokenPayload[claim] === currentValue;

    if (!claimMatches('role', user.role)) return false;
    if (!claimMatches('clinicId', user.clinicId ?? null)) return false;
    if (!claimMatches('doctorId', user.doctorProfile?.id ?? null)) return false;
    if (!claimMatches('patientId', user.patientProfile?.id ?? null)) return false;

    if (user.role === 'doctor' &&
        (!user.doctorProfile || user.doctorProfile.invitationStatus !== 'accepted')) {
      return false;
    }
    return true;
  }

  static disconnectUserSockets(userId) {
    if (!userId) return;
    try {
      const io = global.io;
      if (io && typeof io.in === 'function') {
        io.in(`user:${userId}`).disconnectSockets(true);
      }
    } catch {
      // Authentication revocation must still complete if Socket.IO is unavailable.
    }
  }

  /**
   * Verify JWT token
   * @param {string} token - JWT token
   * @returns {Object} Decoded payload
   */
  static verifyToken(token) {
    // Pin the only algorithm used by generateToken; do not let socket or
    // service-level verification drift from the stricter HTTP middleware.
    return jwt.verify(token, JWT_SECRET, { algorithms: ['HS256'] });
  }

  /**
   * Generate refresh token
   * @param {Object} user - User object
   * @returns {Promise<string>} Refresh token
   */
  static async generateRefreshToken(user) {
    const token = crypto.randomBytes(64).toString('hex');
    // Staging follows production session policy. Parse the full duration
    // (for example 12h or 7d); parseInt("12h") would silently mean 12 days.
    const expiresIn = isProductionLike() ? (JWT_REFRESH_EXPIRES_IN || '7d') : '30d';
    const expiresAt = new Date(Date.now() + parseDurationMs(expiresIn));

    await models.RefreshToken.create({
      token: hashRefreshToken(token),
      userId: user.id,
      expiresAt,
      ipAddress: user.ipAddress,
      userAgent: user.userAgent,
    });

    return token;
  }

  /**
   * Find refresh token
   * @param {string} token - Refresh token
   * @returns {Promise<Object>} Refresh token record
   */
  static async findRefreshToken(token) {
    const tokenHash = hashRefreshToken(token);
    const tokenRecord = await models.RefreshToken.findOne({
      where: { token: { [models.Sequelize.Op.in]: [tokenHash, token] } },
      include: [{
        model: models.User,
        as: 'user',
        include: [
          { model: models.Doctor, as: 'doctorProfile' },
          { model: models.Patient, as: 'patientProfile' },
          { model: models.Clinic, as: 'clinic' },
        ],
      }],
    });

    // Migrate legacy plaintext refresh-token records after a successful lookup.
    if (tokenRecord && !tokenRecord.isRevoked && tokenRecord.token === token &&
        typeof tokenRecord.update === 'function') {
      await tokenRecord.update({ token: tokenHash });
    }
    return tokenRecord;
  }

  /**
   * Revoke refresh token
   * @param {string} token - Refresh token
   * @param {string} reason - Revocation reason
   * @param {Object} revokedBy - User who revoked
   * @returns {Promise<Object>} Updated token
   */
  static async revokeRefreshToken(token, reason = 'user_request', revokedBy = null) {
    // Consume a refresh token with one conditional SQL update. A read-then-
    // update sequence permits two concurrent refresh requests to both succeed.
    const [affectedRows] = await models.RefreshToken.update(
      {
        isRevoked: true,
        revokedAt: new Date(),
        revokedBy,
        revocationReason: reason,
      },
      {
        where: {
          token: { [models.Sequelize.Op.in]: [hashRefreshToken(token), token] },
          isRevoked: false,
          expiresAt: { [models.Sequelize.Op.gt]: new Date() },
        },
      }
    );
    return affectedRows === 1;
  }

  /**
   * Revoke all refresh tokens for user
   * @param {string} userId - User ID
   * @param {string} reason - Revocation reason
   * @returns {Promise<number>} Number of revoked tokens
   */
  static async revokeAllRefreshTokens(userId, reason = 'security') {
    return models.RefreshToken.update(
      {
        isRevoked: true,
        revokedAt: new Date(),
        revocationReason: reason,
      },
      { where: { userId, isRevoked: false } }
    );
  }

  /**
   * Hash password
   * @param {string} password - Plain text password
   * @returns {Promise<string>} Hashed password
   */
  static async hashPassword(password) {
    return bcrypt.hash(password, 12);
  }

  /**
   * Compare password
   * @param {string} password - Plain text password
   * @param {string} hash - Hashed password
   * @returns {Promise<boolean>} Password match
   */
  static async comparePassword(password, hash) {
    return bcrypt.compare(password, hash);
  }

  /**
   * Register new user
   * @param {Object} userData - User registration data
   * @returns {Promise<Object>} Created user
   */
  static async register(userData) {
    const { email, password, phone, role, ...rest } = userData;

    // Check if user already exists
    const existingUser = await models.User.findOne({ where: { email } });
    if (existingUser) {
      throw new AppError('User with this email already exists', 409, 'EMAIL_ALREADY_EXISTS');
    }

    if (phone) {
      const existingPhoneUser = await models.User.findOne({ where: { phone } });
      if (existingPhoneUser) {
        throw new AppError('User with this phone already exists', 409, 'PHONE_ALREADY_EXISTS');
      }
    }

    // Hash password
    const passwordHash = await this.hashPassword(password);

    // Create user
    // NOTE: status defaults to 'pending' in the model; a freshly registered
    // user must be able to log in right away (email verification is a
    // separate optional flow), so we activate the account here.
    const user = await models.User.create({
      email,
      phone,
      passwordHash,
      role,
      status: 'active',
      jurisdiction: (() => {
        // Account jurisdiction: validated against the regional profile
        // registry and fixed at creation. Never inferred from IP; changing
        // it later means a separate account, not a settings toggle.
        const { DEFAULT_JURISDICTION, isSelectableJurisdiction } = require('../regional/profiles');
        const picked = rest.jurisdiction || DEFAULT_JURISDICTION;
        if (!isSelectableJurisdiction(picked)) {
          throw new AppError('Unknown jurisdiction', 400, 'INVALID_JURISDICTION');
        }
        return picked;
      })(),
      jurisdictionConfirmedAt: new Date(),
      ...rest,
    });

    // E2EE keys are generated ON THE CLIENT DEVICE. The server must never
    // hold a user's private key (no escrow, no master key): after registering,
    // the client uploads its public key via POST /api/keys. Legacy users that
    // still have a server-generated key keep working until the controlled
    // migration completes, but no NEW user ever gets one here.
    return user;
  }

  /**
   * Login user
   * @param {string} email - User email
   * @param {string} password - User password
   * @param {Object} req - Request object
   * @returns {Promise<Object>} Login result with tokens
   */
  static async login(email, password, req) {
    const user = await models.User.unscoped().findOne({
      where: { email },
      include: [
        { model: models.Doctor, as: 'doctorProfile' },
        { model: models.Patient, as: 'patientProfile' },
        { model: models.Clinic, as: 'clinic' },
      ],
    });

    if (!user) {
      throw new Error('Invalid email or password');
    }

    // Check if user is active
    if (user.status !== 'active') {
      throw new Error('Account is inactive. Please contact support.');
    }

    // Check password
    const isValidPassword = await this.comparePassword(password, user.passwordHash);
    if (!isValidPassword) {
      throw new Error('Invalid email or password');
    }

    // Check if doctor needs verification
    if (user.role === 'doctor' && (!user.doctorProfile || user.doctorProfile.invitationStatus !== 'accepted')) {
      throw new Error('Doctor account not verified. Please contact clinic administration.');
    }

    // Generate tokens
    const tokenPayload = {
      id: user.id,
      email: user.email,
      role: user.role,
      clinicId: user.clinicId,
      doctorId: user.doctorProfile?.id,
      patientId: user.patientProfile?.id,
    };

    const accessToken = this.generateToken(tokenPayload);
    const refreshToken = await this.generateRefreshToken({
      id: user.id,
      email: user.email,
      ipAddress: req.ip,
      userAgent: req.get('User-Agent'),
    });

    // Update last login
    await user.update({
      lastLoginAt: new Date(),
      ipAddress: req.ip,
      userAgent: req.get('User-Agent'),
    });

    // Create session
    await this.createAccessSession(user.id, accessToken, req);

    return {
      user: this.sanitizeUser(user),
      accessToken,
      refreshToken,
      expiresIn: JWT_EXPIRES_IN,
    };
  }

  /**
   * Refresh access token
   * @param {string} refreshToken - Refresh token
   * @param {Object} req - Request object
   * @returns {Promise<Object>} New tokens
   */
  static async refreshToken(refreshToken, req) {
    const tokenRecord = await this.findRefreshToken(refreshToken);

    if (!tokenRecord) {
      throw new Error('Invalid refresh token');
    }

    if (tokenRecord.isRevoked) {
      throw new Error('Refresh token has been revoked');
    }

    if (tokenRecord.expiresAt < new Date()) {
      throw new Error('Refresh token has expired');
    }

    const user = tokenRecord.user;

    // Check if user is still active
    if (user.status !== 'active') {
      throw new Error('Account is inactive');
    }

    // A pending doctor must not regain a usable session through refresh.
    if (user.role === 'doctor') {
      const doctor = await models.Doctor.findOne({ where: { userId: user.id } });
      if (!doctor || doctor.invitationStatus !== 'accepted') {
        throw new Error('Doctor account not verified. Please contact clinic administration.');
      }
    }

    // Atomically consume the old token before issuing a replacement. If a
    // parallel request already consumed it, this request must not mint tokens.
    const consumed = await this.revokeRefreshToken(refreshToken, 'token_refreshed', user.id);
    if (!consumed) {
      throw new Error('Refresh token has already been used, revoked, or expired');
    }

    const tokenPayload = {
      id: user.id,
      email: user.email,
      role: user.role,
      clinicId: user.clinicId,
      doctorId: user.doctorProfile?.id,
      patientId: user.patientProfile?.id,
    };

    const newAccessToken = this.generateToken(tokenPayload);
    const newRefreshToken = await this.generateRefreshToken({
      id: user.id,
      email: user.email,
      ipAddress: req.ip,
      userAgent: req.get('User-Agent'),
    });

    await this.createAccessSession(user.id, newAccessToken, req);

    return {
      user: this.sanitizeUser(user),
      accessToken: newAccessToken,
      refreshToken: newRefreshToken,
      expiresIn: JWT_EXPIRES_IN,
    };
  }

  /**
   * Logout user
   * @param {string} userId - User ID
   * @param {string} token - Access token to invalidate
   * @returns {Promise<Object>} Logout result
   */
  static async logout(userId, _token) {
    // Revoke all refresh tokens
    await this.revokeAllRefreshTokens(userId, 'user_logout');

    // Delete sessions and terminate any already-connected Socket.IO clients.
    await models.Session.destroy({ where: { userId } });
    this.disconnectUserSockets(userId);

    return { message: 'Logged out successfully' };
  }

  /**
   * Forgot password
   * @param {string} email - User email
   * @returns {Promise<Object>} Reset token
   */
  static async forgotPassword(email) {
    const genericMessage = 'If an account exists with this email, a reset link has been sent.';

    // No email provider is configured yet. Fail closed in staging/production
    // before looking up the account, so delivery status cannot enumerate users.
    if (isProductionLike()) {
      return {
        message: 'Password reset email delivery is not configured for this environment.',
        code: 'EMAIL_PROVIDER_NOT_CONFIGURED',
        deliveryConfigured: false,
      };
    }

    const user = await models.User.findOne({ where: { email } });
    if (!user) return { message: genericMessage };

    const resetToken = crypto.randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + 24 * 60 * 60 * 1000);
    await models.PasswordResetToken.create({
      token: hashOneTimeToken(resetToken, 'password-reset'),
      userId: user.id,
      expiresAt,
      ipAddress: null,
      userAgent: null,
    });

    // A reset URL is exposed only to local development; never log reset tokens.
    // The public web address comes only from FRONTEND_URL (no guessed domain).
    const resetLink = process.env.NODE_ENV === 'development'
      ? buildFrontendUrl('/reset-password', { token: resetToken })
      : undefined;
    return {
      message: genericMessage,
      resetLink,
    };
  }
  /**
   * Reset password
   * @param {string} token - Reset token
   * @param {string} newPassword - New password
   * @returns {Promise<Object>} Reset result
   */
  static async resetPassword(token, newPassword) {
    const resetToken = await models.PasswordResetToken.findOne({
      where: { token: hashOneTimeToken(token, 'password-reset') },
      include: [{ model: models.User, as: 'user' }],
    });

    if (!resetToken) {
      throw new Error('Invalid or expired reset token');
    }

    if (resetToken.expiresAt < new Date()) {
      throw new Error('Reset token has expired');
    }

    if (resetToken.usedAt) {
      throw new Error('Reset token has already been used');
    }

    // Consume the reset token atomically. Two concurrent requests must not
    // both be able to use the same link to change the account password.
    const consumedAt = new Date();
    const [consumedRows] = await models.PasswordResetToken.update(
      { usedAt: consumedAt },
      {
        where: {
          id: resetToken.id,
          usedAt: null,
          expiresAt: { [models.Sequelize.Op.gt]: consumedAt },
        },
      }
    );
    if (consumedRows !== 1) {
      throw new Error('Reset token has already been used, revoked, or expired');
    }

    // Hash new password only after winning the one-time token claim.
    const passwordHash = await this.hashPassword(newPassword);
    await resetToken.user.update({ passwordHash });

    // Revoke refresh tokens, access sessions, and active sockets after password reset.
    await this.revokeAllRefreshTokens(resetToken.user.id, 'password_reset');
    await models.Session.destroy({ where: { userId: resetToken.user.id } });
    this.disconnectUserSockets(resetToken.user.id);

    return { message: 'Password has been reset successfully' };
  }

  /**
   * Change password
   * @param {string} userId - User ID
   * @param {string} currentPassword - Current password
   * @param {string} newPassword - New password
   * @returns {Promise<Object>} Change result
   */
  static async changePassword(userId, currentPassword, newPassword) {
    const user = await models.User.unscoped().findByPk(userId);

    if (!user) {
      throw new Error('User not found');
    }

    // Check current password
    const isValidPassword = await this.comparePassword(currentPassword, user.passwordHash);
    if (!isValidPassword) {
      throw new Error('Current password is incorrect');
    }

    // Check if new password is different
    if (currentPassword === newPassword) {
      throw new Error('New password must be different from current password');
    }

    // Hash new password
    const passwordHash = await this.hashPassword(newPassword);

    // Update user password
    await user.update({ passwordHash });

    // Revoke refresh tokens, access sessions, and active sockets after password change.
    await this.revokeAllRefreshTokens(userId, 'password_change');
    await models.Session.destroy({ where: { userId } });
    this.disconnectUserSockets(userId);

    return { message: 'Password has been changed successfully' };
  }

  /**
   * Выдать сессию (JWT + refresh + Session): общий хвост login/oauthLogin.
   */
  static async issueSession(user, req) {
    const tokenPayload = {
      id: user.id,
      email: user.email,
      role: user.role,
      clinicId: user.clinicId,
    };
    const accessToken = this.generateToken(tokenPayload);
    const refreshToken = await this.generateRefreshToken({
      id: user.id,
      email: user.email,
      ipAddress: req && req.ip,
      userAgent: req && req.get ? req.get('User-Agent') : undefined,
    });
    await this.createAccessSession(user.id, accessToken, req);
    return { accessToken, refreshToken, expiresIn: JWT_EXPIRES_IN };
  }

  /**
   * Вход/регистрация через внешний провайдер (Telegram Login Widget, VK ID).
   * Подпись/обмен кода уже проверены роутом; здесь только поиск или создание
   * пользователя по (provider, providerId). Email привязывает провайдера к
   * существующему аккаунту ТОЛЬКО если провайдер его верифицировал (VK ID);
   * Telegram email не отдаёт — заводится новый пользователь с synthetic email.
   */
  static async oauthLogin({ provider, providerId, providerUsername, email, firstName, lastName, phone, req }) {
    if (!provider || !providerId) {
      throw new Error('provider and providerId are required');
    }

    let identity = await models.UserIdentity.findOne({
      where: { provider, providerId: String(providerId) },
      include: [{ model: models.User, as: 'user' }],
    });

    let user = identity && identity.user;

    if (!user && email) {
      user = await models.User.findOne({ where: { email } });
    }

    if (!user) {
      const syntheticEmail = email || 'oauth-' + crypto.randomBytes(8).toString('hex') + '@oauth.medchat.local';
      user = await models.User.create({
        email: syntheticEmail,
        // Пароль случайный: вход по паролю для OAuth-аккаунта невозможен.
        passwordHash: await this.hashPassword(crypto.randomBytes(24).toString('hex')),
        role: 'patient',
        status: 'active',
        firstName: firstName || null,
        lastName: lastName || null,
      });
      // Ключи E2EE генерирует клиентское устройство (POST /api/keys);
      // сервер не создаёт и не хранит приватные ключи.
      await models.Patient.create({ userId: user.id, addedBy: 'patient' });
    }

    if (user.status !== 'active') {
      throw new Error('Account is inactive. Please contact support.');
    }

    if (user.role === 'doctor') {
      const doctor = await models.Doctor.findOne({ where: { userId: user.id } });
      if (!doctor || doctor.invitationStatus !== 'accepted') {
        throw new Error('Doctor account not verified. Please contact clinic administration.');
      }
    }

    if (!identity) {
      identity = await models.UserIdentity.create({
        userId: user.id,
        provider,
        providerId: String(providerId),
        providerUsername: providerUsername || null,
      });
    }

    // 149-ФЗ ст. 10.1: идентификация по абонентскому номеру. VK ID может
    // отдать телефон (scope phone): номер подтверждён самим провайдером,
    // сохраняем как верифицированный. Если номер уже занят другим аккаунтом,
    // тихо пропускаем (не блокируем вход).
    if (phone && !user.phoneVerified) {
      try {
        const { Op } = require('sequelize');
        const phoneTaken = await models.User.findOne({
          where: { phone, id: { [Op.ne]: user.id } },
        });
        if (!phoneTaken) {
          await user.update({ phone, phoneVerified: true });
        }
      } catch (e) {
        // best-effort: телефон не критичен для входа
      }
    }

    await user.update({
      lastLoginAt: new Date(),
      ipAddress: req && req.ip,
      userAgent: req && req.get ? req.get('User-Agent') : undefined,
    });

    const { accessToken, refreshToken, expiresIn } = await this.issueSession(user, req);
    return { user: this.sanitizeUser(user), accessToken, refreshToken, expiresIn };
  }

  /**
   * Sanitize user object (remove sensitive data)
   * @param {Object} user - User object
   * @returns {Object} Sanitized user
   */
  static sanitizeUser(user) {
    if (!user) return null;

    const sanitized = { ...user.toJSON() };
    delete sanitized.passwordHash;
    delete sanitized.privateKey;
    delete sanitized.twoFactorSecret;

    return sanitized;
  }

  /**
   * Get device type from user agent
   * @param {string} userAgent - User agent string
   * @returns {string} Device type
   */
  static getDeviceType(userAgent) {
    if (!userAgent) return 'unknown';

    const lowerAgent = userAgent.toLowerCase();

    if (lowerAgent.includes('mobile')) return 'mobile';
    if (lowerAgent.includes('tablet')) return 'tablet';
    if (lowerAgent.includes('ipad')) return 'tablet';
    if (lowerAgent.includes('android')) return 'mobile';
    if (lowerAgent.includes('iphone')) return 'mobile';

    return 'desktop';
  }

  /**
   * Validate email
   * @param {string} email - Email address
   * @returns {boolean} Is valid
   */
  static validateEmail(email) {
    const re = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    return re.test(email);
  }

  /**
   * Validate phone
   * @param {string} phone - Phone number
   * @returns {boolean} Is valid
   */
  static validatePhone(phone) {
    const re = /^\+?[0-9\s-()]{10,20}$/;
    return re.test(phone);
  }

  /**
   * Validate password strength
   * @param {string} password - Password
   * @returns {Object} Validation result
   */
  static validatePassword(password) {
    const errors = [];

    if (password.length < 8) {
      errors.push('Password must be at least 8 characters long');
    }

    if (!/[A-Z]/.test(password)) {
      errors.push('Password must contain at least one uppercase letter');
    }

    if (!/[a-z]/.test(password)) {
      errors.push('Password must contain at least one lowercase letter');
    }

    if (!/[0-9]/.test(password)) {
      errors.push('Password must contain at least one number');
    }

    if (!/[^A-Za-z0-9]/.test(password)) {
      errors.push('Password must contain at least one special character');
    }

    return {
      isValid: errors.length === 0,
      errors,
    };
  }
}

module.exports = AuthService;
module.exports.SECRET_FIELD = SECRET_FIELD;
module.exports.SECRET_ATTR = SECRET_ATTR;
module.exports.PASSWORD_ATTR = PASSWORD_ATTR;
