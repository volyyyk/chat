/**
 * User Controller
 * Handles user management, profiles, and preferences
 */

const models = require('../models');
const { AppError } = require('../middleware/errorHandler');
const AuthService = require('../services/authService');
const AccountRetentionService = require('../services/accountRetentionService');
const { minioClient, bucketName } = require('../config/minio');
const { isProductionLike } = require('../utils/runtimeEnvironment');
const fs = require('fs');

function isClinicAdmin(req) {
  return Boolean(req.user && req.user.role === 'clinic_admin');
}

function assertCanManageUser(req, user) {
  if (!isClinicAdmin(req)) return;
  if (!req.user.clinicId || user.clinicId !== req.user.clinicId || user.role === 'system_admin') {
    throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
  }
}

function scopedUserWhere(req, id) {
  if (!isClinicAdmin(req)) return { id };
  if (!req.user.clinicId) {
    throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
  }
  return {
    id,
    clinicId: req.user.clinicId,
    role: { [models.Sequelize.Op.ne]: 'system_admin' },
  };
}

function avatarObjectKey(user) {
  if (!user || !user.avatar) return null;
  const avatar = String(user.avatar);
  const apiPath = `/api/users/${user.id}/avatar`;

  // Current records point to the API proxy; the object key is stable per user.
  if (avatar.includes(apiPath)) return `avatars/${user.id}`;

  // Backward compatibility for records written by the previous direct-MinIO
  // URL implementation: recover the object key after the bucket path.
  try {
    const parsed = new URL(avatar, 'http://localhost');
    const bucketPrefix = `/${bucketName}/`;
    const bucketIndex = parsed.pathname.indexOf(bucketPrefix);
    if (bucketIndex >= 0) {
      return decodeURIComponent(parsed.pathname.slice(bucketIndex + bucketPrefix.length));
    }
  } catch {
    // An invalid/legacy avatar URL is treated as unavailable, not trusted.
  }

  return avatar.startsWith('avatars/') ? avatar : null;
}

function publicAvatarUrl(req, userId) {
  const configuredBase = process.env.PUBLIC_API_URL;
  if (isProductionLike() && !configuredBase) {
    throw new AppError('PUBLIC_API_URL must be configured in production', 500, 'CONFIGURATION_ERROR');
  }
  const base = configuredBase || `${req.protocol}://${req.get('host')}`;
  const normalizedBase = base.endsWith('/') ? base.slice(0, -1) : base;
  return `${normalizedBase}/api/users/${userId}/avatar`;
}

class UserController {
  /**
   * Check if username is available
   */
  static async checkUsername(req, res, next) {
    try {
      const { username } = req.body;

      // Только строка: объект в where Sequelize трактует как набор операторов
      // (инъекция $ne/$like) и падает в 500 вместо честного 400.
      if (typeof username !== 'string' || !username.trim()) {
        throw new AppError('Username is required', 400, 'VALIDATION_ERROR');
      }
      const normalized = username.trim();
      if (normalized.length > 64) {
        throw new AppError('Username is too long', 400, 'VALIDATION_ERROR');
      }

      const user = await models.User.findOne({ where: { username: normalized } });

      res.json({
        success: true,
        data: { available: !user },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Check if email is available
   */
  static async checkEmail(req, res, next) {
    try {
      const { email } = req.body;

      if (typeof email !== 'string' || !email.trim()) {
        throw new AppError('Email is required', 400, 'VALIDATION_ERROR');
      }
      const normalized = email.trim();
      if (normalized.length > 254) {
        throw new AppError('Email is too long', 400, 'VALIDATION_ERROR');
      }

      const user = await models.User.findOne({ where: { email: normalized } });

      res.json({
        success: true,
        data: { available: !user },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get current user profile
   */
  static async getMe(req, res, next) {
    try {
      const userId = req.user.id;

      const user = await models.User.findOne({
        where: { id: userId },
        include: [
          { model: models.Doctor, as: 'doctorProfile', attributes: { exclude: ['userId'] } },
          { model: models.Patient, as: 'patientProfile', attributes: { exclude: ['userId'] } },
          { model: models.Clinic, as: 'clinic', attributes: ['id', 'name', 'code'] },
        ],
      });

      if (!user) {
        throw new AppError('User not found', 404, 'NOT_FOUND');
      }

      // Remove sensitive data
      const userData = user.toJSON();
      delete userData.password;
      delete userData.passwordHash;
      delete userData.refreshToken;

      // Effective regional profile: what the client renders in Settings
      // (region, data residency, retention notice, applicable documents).
      const { describeFor } = require('../regional/policyEngine');
      const regionalProfile = describeFor(user.jurisdiction);

      res.json({
        success: true,
        data: { ...userData, regionalProfile },
      });
    } catch (error) {
      next(error);
    }
  }

  static async getRegionalPolicy(req, res, next) {
    try {
      const { describeFor } = require('../regional/policyEngine');
      res.json({
        success: true,
        data: describeFor(req.user.jurisdiction),
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * First-time confirmation of the account's legal jurisdiction.
   *
   * Only legacy accounts reach this endpoint: their `jurisdiction` column is
   * NULL (migration 0015 predates them). The confirmation is a single
   * decision the account owner makes at the next login; from then on the
   * jurisdiction is fixed exactly like at signup (PUT /me refuses it with
   * JURISDICTION_IMMUTABLE). The write is atomic on `jurisdiction IS NULL`
   * so two devices confirming concurrently cannot both win, guests are
   * excluded (their session is bounded by guestExpiresAt, not a legal
   * region), and every decision is audited.
   */
  static async confirmJurisdiction(req, res, next) {
    try {
      const userId = req.user.id;
      const { jurisdiction } = req.body;

      const { getProfile, isSelectableJurisdiction } = require('../regional/profiles');
      const { describeFor } = require('../regional/policyEngine');

      const user = await models.User.unscoped().findOne({ where: { id: userId } });
      if (!user) {
        throw new AppError('User not found', 404, 'NOT_FOUND');
      }
      if (user.isGuest) {
        throw new AppError('Гостевая сессия не подтверждает юрисдикцию', 403, 'FORBIDDEN');
      }
      if (!isSelectableJurisdiction(jurisdiction)) {
        throw new AppError('Неизвестная юрисдикция', 400, 'INVALID_JURISDICTION');
      }

      // Atomic take-over of the NULL state: the update affects a row only
      // while the jurisdiction is still unconfirmed. A second concurrent
      // confirmation (or a stale tab) updates 0 rows and gets an explicit
      // error instead of silently overwriting the first decision.
      const [affected] = await models.User.update(
        { jurisdiction, jurisdictionConfirmedAt: new Date() },
        {
          where: { id: userId, jurisdiction: null },
          individualHooks: false,
        }
      );
      if (affected === 0) {
        throw new AppError(
          'Юрисдикция аккаунта уже подтверждена и не меняется настройками: для другой юрисдикции создайте отдельный аккаунт',
          409,
          'JURISDICTION_ALREADY_CONFIRMED'
        );
      }

      const profile = getProfile(jurisdiction);
      try {
        await models.AuditLog.create({
          userId,
          action: 'jurisdiction.confirmed',
          entityType: 'user',
          entityId: String(userId),
          ipAddress: req.ip || null,
          userAgent: req.get ? req.get('user-agent') : null,
          metadata: {
            jurisdiction,
            policyVersion: profile.policyVersion,
            profileVersion: profile.version,
          },
        });
      } catch (auditError) {
        // Audit is best-effort here (same as guestAccessService): the
        // confirmation itself already happened atomically. Log loudly so a
        // broken audit table is noticed instead of silently lost.
        console.error('[audit] jurisdiction.confirmed write failed:', auditError.message);
      }

      res.json({
        success: true,
        data: describeFor(jurisdiction),
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Update current user profile
   */
  static async updateMe(req, res, next) {
    try {
      const userId = req.user.id;
      const {
        username,
        email,
        firstName,
        lastName,
        phone,
        timezone,
        language,
        currentPassword,
      } = req.body;

      const user = await models.User.unscoped().findOne({ where: { id: userId } });

      if (!user) {
        throw new AppError('User not found', 404, 'NOT_FOUND');
      }

      // SECURITY: changing identity fields (email/username) requires proving
      // ownership of the account with the current password. Without this an
      // attacker with a stolen access token could silently take over the
      // login credentials.
      const wantsEmailChange = email && email !== user.email;
      const wantsUsernameChange = username && username !== user.username;
      if (wantsEmailChange || wantsUsernameChange) {
        if (!currentPassword) {
          throw new AppError(
            'Current password is required to change email or username',
            403,
            'FORBIDDEN'
          );
        }
        const passwordValid = await AuthService.verifyPassword(currentPassword, user.passwordHash);
        if (!passwordValid) {
          throw new AppError('Current password is incorrect', 401, 'UNAUTHORIZED');
        }
      }

      // Check if username is already taken
      if (wantsUsernameChange) {
        const existingUser = await models.User.findOne({ where: { username } });
        if (existingUser) {
          throw new AppError('Username already taken', 400, 'VALIDATION_ERROR');
        }
      }

      // Check if email is already taken
      if (wantsEmailChange) {
        const existingUser = await models.User.findOne({ where: { email } });
        if (existingUser) {
          throw new AppError('Email already taken', 400, 'VALIDATION_ERROR');
        }
      }

      // Account jurisdiction is the account's legal identity: it cannot be
      // changed by a profile update. A different jurisdiction means a
      // separate account (regional/profiles.js). A client that sends the
      // field here gets an explicit error instead of a silent no-op.
      if (req.body.jurisdiction !== undefined && req.body.jurisdiction !== user.jurisdiction) {
        throw new AppError(
          'Юрисдикция аккаунта не меняется настройками профиля: для другой юрисдикции создайте отдельный аккаунт',
          403,
          'JURISDICTION_IMMUTABLE'
        );
      }

      await user.update({
        username: username !== undefined ? username : user.username,
        email: email !== undefined ? email : user.email,
        firstName: firstName !== undefined ? firstName : user.firstName,
        lastName: lastName !== undefined ? lastName : user.lastName,
        phone: phone !== undefined ? phone : user.phone,
        timezone: timezone || user.timezone,
        language: language || user.language,
      });

      // Remove sensitive data
      const userData = user.toJSON();
      delete userData.password;
      delete userData.passwordHash;
      delete userData.refreshToken;

      res.json({
        success: true,
        data: userData,
        message: 'Profile updated successfully',
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Change password
   */
  static async changePassword(req, res, next) {
    try {
      const userId = req.user.id;
      const { currentPassword, newPassword, confirmPassword } = req.body;

      if (!currentPassword || !newPassword || !confirmPassword) {
        throw new AppError('All password fields are required', 400, 'VALIDATION_ERROR');
      }

      if (newPassword !== confirmPassword) {
        throw new AppError('New passwords do not match', 400, 'VALIDATION_ERROR');
      }

      if (newPassword.length < 8) {
        throw new AppError('Password must be at least 8 characters long', 400, 'VALIDATION_ERROR');
      }

      const user = await models.User.unscoped().findOne({ where: { id: userId } });

      if (!user) {
        throw new AppError('User not found', 404, 'NOT_FOUND');
      }

      // Verify current password
      const isValid = await AuthService.verifyPassword(currentPassword, user.passwordHash);

      if (!isValid) {
        throw new AppError('Current password is incorrect', 401, 'UNAUTHORIZED');
      }

      // Hash new password
      const passwordHash = await AuthService.hashPassword(newPassword);

      await user.update({ passwordHash });

      // Invalidate all sessions
      await models.Session.destroy({ where: { userId } });
      await models.RefreshToken.destroy({ where: { userId } });

      res.json({
        success: true,
        message: 'Password changed successfully. Please login again.',
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Update user profile (doctor/patient specific)
   */
  static async updateProfile(req, res, next) {
    try {
      const userId = req.user.id;
      const {
        // Common fields
        fullName,
        dateOfBirth,
        gender,
        phone,
        address,
        city,
        region,
        postalCode,
        country,
        // Doctor specific
        specialtyIds,
        licenseNumber,
        qualification,
        experienceYears,
        consultationPrice,
        availableSlots,
        // Patient specific
        bloodType,
        allergies,
        chronicDiseases,
        insuranceNumber,
        emergencyContact,
      } = req.body;

      const user = await models.User.findOne({
        where: { id: userId },
        include: [
          { model: models.Doctor, as: 'doctorProfile' },
          { model: models.Patient, as: 'patientProfile' },
        ],
      });

      if (!user) {
        throw new AppError('User not found', 404, 'NOT_FOUND');
      }

      // Update common user fields
      if (fullName) {
        const [firstName, ...lastNameParts] = fullName.split(' ');
        await user.update({
          firstName,
          lastName: lastNameParts.join(' '),
        });
      }

      const doctorProfile = user.doctorProfile;
      const patientProfile = user.patientProfile;

      // Update doctor profile
      if (doctorProfile) {
        const doctorUpdate = {};

        if (dateOfBirth) doctorUpdate.dateOfBirth = dateOfBirth;
        if (gender) doctorUpdate.gender = gender;
        if (phone) doctorUpdate.phone = phone;
        if (address) doctorUpdate.address = address;
        if (city) doctorUpdate.city = city;
        if (region) doctorUpdate.region = region;
        if (postalCode) doctorUpdate.postalCode = postalCode;
        if (country) doctorUpdate.country = country;
        if (licenseNumber) doctorUpdate.licenseNumber = licenseNumber;
        if (qualification) doctorUpdate.qualification = qualification;
        if (experienceYears) doctorUpdate.experienceYears = experienceYears;
        if (consultationPrice) doctorUpdate.consultationPrice = consultationPrice;
        if (availableSlots) doctorUpdate.availableSlots = availableSlots;

        if (Object.keys(doctorUpdate).length > 0) {
          await doctorProfile.update(doctorUpdate);
        }

        // Update specialties
        if (specialtyIds) {
          await models.DoctorSpecialty.destroy({ where: { doctorId: doctorProfile.id } });
          for (const specialtyId of specialtyIds) {
            await models.DoctorSpecialty.create({
              doctorId: doctorProfile.id,
              specialtyId,
            });
          }
        }
      }

      // Update patient profile
      if (patientProfile) {
        const patientUpdate = {};

        if (dateOfBirth) patientUpdate.dateOfBirth = dateOfBirth;
        if (gender) patientUpdate.gender = gender;
        if (phone) patientUpdate.phone = phone;
        if (address) patientUpdate.address = address;
        if (city) patientUpdate.city = city;
        if (region) patientUpdate.region = region;
        if (postalCode) patientUpdate.postalCode = postalCode;
        if (country) patientUpdate.country = country;
        if (bloodType) patientUpdate.bloodType = bloodType;
        if (allergies) patientUpdate.allergies = allergies;
        if (chronicDiseases) patientUpdate.chronicDiseases = chronicDiseases;
        if (insuranceNumber) patientUpdate.insuranceNumber = insuranceNumber;
        if (emergencyContact) patientUpdate.emergencyContact = emergencyContact;

        if (Object.keys(patientUpdate).length > 0) {
          await patientProfile.update(patientUpdate);
        }
      }

      // Reload user with updated data
      const updatedUser = await models.User.findOne({
        where: { id: userId },
        include: [
          { model: models.Doctor, as: 'doctorProfile', include: [{ model: models.Specialty, as: 'specialtyDetails' }] },
          { model: models.Patient, as: 'patientProfile' },
        ],
      });

      // Remove sensitive data
      const userData = updatedUser.toJSON();
      delete userData.password;
      delete userData.passwordHash;
      delete userData.refreshToken;

      res.json({
        success: true,
        data: userData,
        message: 'Profile updated successfully',
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get user preferences
   */
  static async getPreferences(req, res, next) {
    try {
      const userId = req.user.id;

      const user = await models.User.findOne({
        where: { id: userId },
        attributes: ['id', 'preferences'],
      });

      const defaultPreferences = {
        notifications: {
          email: true,
          push: true,
          sms: false,
        },
        messageNotifications: true,
        appointmentReminders: true,
        paymentNotifications: true,
        theme: 'light',
        fontSize: 'medium',
        language: 'ru',
        timezone: 'Europe/Moscow',
        convenientTime: {
          start: '09:00',
          end: '18:00',
          days: [1, 2, 3, 4, 5], // Monday to Friday
        },
        autoDownloadFiles: false,
        showFilePreviews: true,
        enableEncryption: true,
      };

      const preferences = user?.preferences || defaultPreferences;

      res.json({
        success: true,
        data: {
          ...defaultPreferences,
          ...preferences,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Update user preferences
   */
  static async updatePreferences(req, res, next) {
    try {
      const userId = req.user.id;
      const preferences = req.body;

      const user = await models.User.findOne({ where: { id: userId } });

      if (!user) {
        throw new AppError('User not found', 404, 'NOT_FOUND');
      }

      await user.update({ preferences });

      res.json({
        success: true,
        data: user.preferences,
        message: 'Preferences updated successfully',
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Upload user avatar
   */
  static async uploadAvatar(req, res, next) {
    let temporaryFilePath;
    try {
      const userId = req.user.id;
      const user = await models.User.findOne({ where: { id: userId } });
      if (!user) throw new AppError('User not found', 404, 'NOT_FOUND');
      const previousAvatarKey = avatarObjectKey(user);

      // multer's single-file middleware sets req.file; array middleware
      // sets req.files. Accept either so the route works with both.
      const file = req.file || (req.files && req.files[0]);

      if (!file) {
        throw new AppError('No avatar file provided', 400, 'VALIDATION_ERROR');
      }
      temporaryFilePath = file.path;

      // Validate file type
      const allowedTypes = ['image/jpeg', 'image/png', 'image/webp'];
      if (!allowedTypes.includes(file.mimetype)) {
        throw new AppError('Only JPEG, PNG, and WebP images are allowed', 400, 'VALIDATION_ERROR');
      }

      // Validate file size (max 5MB)
      const maxSize = 5 * 1024 * 1024;
      if (file.size > maxSize) {
        throw new AppError('Avatar size exceeds maximum limit of 5MB', 400, 'VALIDATION_ERROR');
      }

      // One stable private object per user; content type is stored in S3 metadata.
      const filename = `avatars/${userId}`;

      // Upload to MinIO
      const uploadParams = {
        Bucket: bucketName,
        Key: filename,
        Body: fs.createReadStream(file.path),
        ContentType: file.mimetype,
        ContentLength: file.size,
      };

      await new Promise((resolve, reject) => {
        minioClient.putObject(uploadParams, (err, etag) => {
          if (err) reject(err);
          else resolve(etag);
        });
      });

      // Serve avatars through the API so the MinIO bucket can remain private.
      // The request host is the exact host used by the client (including LAN IPs);
      // trust proxy makes req.protocol reflect HTTPS behind the production proxy.
      const avatarUrl = publicAvatarUrl(req, userId);
      await user.update({ avatar: avatarUrl });

      // Remove a previous legacy object only after the replacement is stored.
      if (previousAvatarKey && previousAvatarKey !== filename) {
        try {
          await minioClient.removeObject(bucketName, previousAvatarKey);
        } catch (cleanupError) {
          console.warn('Previous avatar cleanup failed:', cleanupError.message);
        }
      }

      res.json({
        success: true,
        data: { avatarUrl },
        message: 'Avatar uploaded successfully',
      });
    } catch (error) {
      next(error);
    } finally {
      if (temporaryFilePath) {
        try {
          fs.unlinkSync(temporaryFilePath);
        } catch (cleanupError) {
          // Temporary upload cleanup is best-effort; the primary result wins.
        }
      }
    }
  }

  /**
   * Stream a profile avatar through the API. Only avatar objects are exposed;
   * medical files remain private and are served by the authorized file routes.
   */
  static async getAvatar(req, res, next) {
    try {
      const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      if (!UUID_RE.test(req.params.id)) {
        throw new AppError('Avatar not found', 404, 'NOT_FOUND');
      }

      const user = await models.User.findByPk(req.params.id, {
        attributes: ['id', 'avatar'],
      });
      const objectKey = avatarObjectKey(user);
      if (!user || !objectKey) {
        throw new AppError('Avatar not found', 404, 'NOT_FOUND');
      }

      const metadata = await minioClient.statObject(bucketName, objectKey);
      const contentType = metadata.ContentType || 'application/octet-stream';
      if (!['image/jpeg', 'image/png', 'image/webp'].includes(contentType)) {
        throw new AppError('Avatar content type is not allowed', 415, 'UNSUPPORTED_MEDIA_TYPE');
      }

      const stream = await new Promise((resolve, reject) => {
        minioClient.getObject(
          { Bucket: bucketName, Key: objectKey },
          (error, body) => (error ? reject(error) : resolve(body)),
        );
      });

      res.set({
        'Content-Type': contentType,
        'Content-Length': metadata.ContentLength,
        'Content-Disposition': 'inline',
        'Cache-Control': 'public, max-age=300, stale-while-revalidate=60',
        'X-Content-Type-Options': 'nosniff',
      });
      stream.on('error', (error) => {
        if (res.headersSent) res.destroy(error);
        else next(error);
      });
      stream.pipe(res);
    } catch (error) {
      if (
        error?.$metadata?.httpStatusCode === 404
        || error?.name === 'NoSuchKey'
        || error?.name === 'NotFound'
      ) {
        return next(new AppError('Avatar not found', 404, 'NOT_FOUND'));
      }
      return next(error);
    }
  }

  /**
   * Delete user avatar
   */
  static async deleteAvatar(req, res, next) {
    try {
      const userId = req.user.id;

      const user = await models.User.findOne({ where: { id: userId } });

      if (!user) {
        throw new AppError('User not found', 404, 'NOT_FOUND');
      }

      // Delete the stored object using either the new API URL or a legacy MinIO URL.
      const objectKey = avatarObjectKey(user);
      if (objectKey) {
        try {
          await minioClient.removeObject(bucketName, objectKey);
        } catch (err) {
          console.error('Error deleting avatar from MinIO:', err);
        }
      }

      await user.update({ avatar: null });

      res.json({
        success: true,
        message: 'Avatar deleted successfully',
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * List users (admin only)
   */
  static async list(req, res, next) {
    try {
      const {
        role,
        clinicId,
        status,
        search,
        page = 1,
        limit = 20,
      } = req.query;

      const where = {};

      if (role) where.role = role;
      if (isClinicAdmin(req)) {
        if (!req.user.clinicId) {
          throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
        }
        where.clinicId = req.user.clinicId;
      } else if (clinicId) {
        where.clinicId = clinicId;
      }
      if (status) where.status = status;

      if (search) {
        where[models.Sequelize.Op.or] = [
          { username: { [models.Sequelize.Op.iLike]: `%${search}%` } },
          { email: { [models.Sequelize.Op.iLike]: `%${search}%` } },
          { firstName: { [models.Sequelize.Op.iLike]: `%${search}%` } },
          { lastName: { [models.Sequelize.Op.iLike]: `%${search}%` } },
        ];
      }

      const offset = (page - 1) * limit;

      const { count, rows } = await models.User.findAndCountAll({
        where,
        include: [
          { model: models.Doctor, as: 'doctorProfile', attributes: ['id', 'isOnline', 'averageRating', 'experienceYears', 'consultationPrice'] },
          { model: models.Patient, as: 'patientProfile', attributes: ['id'] },
          { model: models.Clinic, as: 'clinic', attributes: ['id', 'name'] },
        ],
        order: [['createdAt', 'DESC']],
        offset,
        limit: parseInt(limit),
        attributes: { exclude: ['passwordHash', 'refreshToken'] },
      });

      // Remove sensitive data
      const users = rows.map(user => {
        const userData = user.toJSON();
        delete userData.passwordHash;
        delete userData.refreshToken;
        return userData;
      });

      res.json({
        success: true,
        data: users,
        pagination: {
          total: count,
          page: parseInt(page),
          limit: parseInt(limit),
          pages: Math.ceil(count / limit),
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get user by ID (admin only)
   */
  static async getById(req, res, next) {
    try {
      const { id } = req.params;

      const user = await models.User.findOne({
        where: scopedUserWhere(req, id),
        include: [
          { model: models.Doctor, as: 'doctorProfile', include: [{ model: models.Specialty, as: 'specialtyDetails' }] },
          { model: models.Patient, as: 'patientProfile' },
          { model: models.Clinic, as: 'clinic', attributes: ['id', 'name', 'code'] },
        ],
        attributes: { exclude: ['passwordHash', 'refreshToken'] },
      });

      if (!user) {
        throw new AppError('User not found', 404, 'NOT_FOUND');
      }

      // Remove sensitive data
      const userData = user.toJSON();
      delete userData.passwordHash;
      delete userData.refreshToken;

      res.json({
        success: true,
        data: userData,
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Update user (admin only)
   */
  static async update(req, res, next) {
    try {
      const { id } = req.params;
      const updateData = req.body;

      // Remove fields that shouldn't be updated this way
      delete updateData.password;
      delete updateData.passwordHash;
      delete updateData.role;
      delete updateData.status;
      delete updateData.currentPassword;

      if (isClinicAdmin(req)) {
        // Clinic admins manage profiles inside their clinic only and must not
        // rewrite login identifiers: an email change enables takeover via reset.
        delete updateData.email;
        delete updateData.username;
      }

      const user = await models.User.findOne({ where: scopedUserWhere(req, id) });

      if (!user) {
        throw new AppError('User not found', 404, 'NOT_FOUND');
      }

      await user.update(updateData);

      // Remove sensitive data
      const userData = user.toJSON();
      delete userData.passwordHash;
      delete userData.refreshToken;

      res.json({
        success: true,
        data: userData,
        message: 'User updated successfully',
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Self-service account deletion (§3.9): запрос → удаление серверных
   * данных → подтверждение → удаление локальных данных. Требует пароль:
   * украденный access-токен не удаляет аккаунт. Файлы другому врачу не
   * передаются; локальные данные устройство стирает само после 200-ответа.
   */
  static async deleteMe(req, res, next) {
    try {
      const secret = req.body && req.body[AuthService.SECRET_FIELD];
      if (!secret) {
        throw new AppError('Confirmation secret is required', 400, 'VALIDATION_ERROR');
      }

      // defaultScope модели User исключает хеш секрета: для сверки нужен
      // unscoped-экземпляр (как в login).
      const user = await models.User.unscoped().findOne({ where: { id: req.user.id } });
      if (!user || user.deleted) {
        throw new AppError('User not found', 404, 'NOT_FOUND');
      }

      const secretOk = await AuthService.comparePassword(secret, user[AuthService.SECRET_ATTR]);
      if (!secretOk) {
        throw new AppError('Invalid confirmation secret', 401, 'AUTH_ERROR');
      }

      await AccountRetentionService.deleteAccountData(user.id);

      res.json({
        success: true,
        message:
          'Серверные данные аккаунта удалены. Локальные данные на устройствах удаляются после этого подтверждения.',
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Delete user (admin only)
   */
  static async delete(req, res, next) {
    try {
      const { id } = req.params;

      const user = await models.User.findOne({ where: scopedUserWhere(req, id) });

      if (!user) {
        throw new AppError('User not found', 404, 'NOT_FOUND');
      }

      // Soft delete
      await user.update({
        deleted: true,
        deletedAt: new Date(),
        status: 'deleted',
      });

      // Invalidate all credentials and terminate active sockets.
      await AuthService.revokeAllRefreshTokens(id, 'user_deleted');
      await models.Session.destroy({ where: { userId: id } });
      AuthService.disconnectUserSockets(id);

      res.json({
        success: true,
        message: 'User deleted successfully',
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Update user status (admin only)
   */
  static async updateStatus(req, res, next) {
    try {
      const { id } = req.params;
      const { status, reason } = req.body;

      // Must match the User.status ENUM ('banned', not 'blocked')
      const validStatuses = ['active', 'inactive', 'pending', 'banned', 'deleted'];

      if (!validStatuses.includes(status)) {
        throw new AppError('Invalid status', 400, 'VALIDATION_ERROR');
      }

      const user = await models.User.findOne({ where: scopedUserWhere(req, id) });

      if (!user) {
        throw new AppError('User not found', 404, 'NOT_FOUND');
      }

      await user.update({
        status,
        statusReason: reason,
        statusChangedAt: new Date(),
        statusChangedBy: req.user.id,
      });

      // Any non-active account must lose both refresh and access sessions.
      if (status !== 'active') {
        await AuthService.revokeAllRefreshTokens(id, `user_status_${status}`);
        await models.Session.destroy({ where: { userId: id } });
        AuthService.disconnectUserSockets(id);
      }

      // Remove sensitive data
      const userData = user.toJSON();
      delete userData.passwordHash;
      delete userData.refreshToken;

      res.json({
        success: true,
        data: userData,
        message: 'User status updated successfully',
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Update user role (admin only)
   */
  static async updateRole(req, res, next) {
    try {
      if (!req.user || req.user.role !== 'system_admin') {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }
      const { id } = req.params;
      const { role } = req.body;

      // Must match the User.role ENUM ('system_admin', not 'admin')
      const validRoles = ['system_admin', 'clinic_admin', 'doctor', 'patient'];

      if (!validRoles.includes(role)) {
        throw new AppError('Invalid role', 400, 'VALIDATION_ERROR');
      }

      const user = await models.User.findOne({ where: { id } });

      if (!user) {
        throw new AppError('User not found', 404, 'NOT_FOUND');
      }

      await user.update({ role });

      // A role claim is part of the signed access token. Revoke all old
      // sessions and disconnect realtime clients so the previous privileges
      // cannot survive an administrative role change.
      await AuthService.revokeAllRefreshTokens(id, 'user_role_changed');
      await models.Session.destroy({ where: { userId: id } });
      AuthService.disconnectUserSockets(id);

      // Remove sensitive data
      const userData = user.toJSON();
      delete userData.passwordHash;
      delete userData.refreshToken;

      res.json({
        success: true,
        data: userData,
        message: 'User role updated successfully',
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get user statistics (admin only)
   */
  static async getStatistics(req, res, next) {
    try {
      const { clinicId, role } = req.query;

      const where = {};

      if (isClinicAdmin(req)) {
        if (!req.user.clinicId) {
          throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
        }
        where.clinicId = req.user.clinicId;
      } else if (clinicId) {
        where.clinicId = clinicId;
      }

      // Get counts by role
      const byRole = await models.User.findAll({
        where,
        attributes: ['role', [models.Sequelize.fn('COUNT', models.Sequelize.col('id')), 'count']],
        group: ['role'],
        raw: true,
      });

      // Get counts by status
      const byStatus = await models.User.findAll({
        where,
        attributes: ['status', [models.Sequelize.fn('COUNT', models.Sequelize.col('id')), 'count']],
        group: ['status'],
        raw: true,
      });

      // Get total
      const total = await models.User.count({ where });

      // Get active users
      const active = await models.User.count({
        where: {
          ...where,
          status: 'active',
        },
      });

      res.json({
        success: true,
        data: {
          total,
          active,
          byRole: byRole.reduce((acc, item) => {
            acc[item.role] = item.count;
            return acc;
          }, {}),
          byStatus: byStatus.reduce((acc, item) => {
            acc[item.status] = item.count;
            return acc;
          }, {}),
        },
      });
    } catch (error) {
      next(error);
    }
  }
}

module.exports = UserController;
