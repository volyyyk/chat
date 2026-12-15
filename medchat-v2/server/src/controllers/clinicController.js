/**
 * Clinic Controller
 * Handles clinic-related operations
 */

const models = require('../models');
const logger = require('../utils/logger');
const { AppError } = require('../middleware/errorHandler');
const AuthService = require('../services/authService');

// Payment credentials must never leave the server: any clinic member (not only
// the admin) can read the clinic record through /clinics/:id.
const CLINIC_SECRET_FIELDS = ['yooMoneySecretKey', 'tinkoffPassword', 'stripeSecretKey'];

function publicClinicJSON(clinic) {
  const data = typeof clinic.toJSON === 'function' ? clinic.toJSON() : { ...clinic };
  for (const field of CLINIC_SECRET_FIELDS) {
    delete data[field];
  }
  return data;
}

class ClinicController {
  /**
   * Create new clinic
   * @param {Object} req - Request object
   * @param {Object} res - Response object
   */
  static async create(req, res, next) {
    try {
      const data = req.validatedData;
      const userId = req.user.id;

      // Check if user is system admin
      if (req.user.role !== 'system_admin') {
        throw new AppError(
          'Only system administrators can create clinics',
          403,
          'AUTHORIZATION_ERROR'
        );
      }

      // Check if clinic code already exists
      const existingClinic = await models.Clinic.findOne({ where: { code: data.code } });
      if (existingClinic) {
        throw new AppError('Clinic with this code already exists', 409, 'DUPLICATE_ERROR');
      }

      // Create clinic
      const clinic = await models.Clinic.create({
        ...data,
        adminId: userId,
      });

      res.status(201).json(publicClinicJSON(clinic));
    } catch (error) {
      next(error);
    }
  }

  /**
   * Create the administrator account of a clinic (system admin only).
   * Регистрация администратора клиники руками невозможна: привилегированную
   * роль выдаёт только системный администратор вместе с привязкой к клинике.
   */
  static async createAdmin(req, res, next) {
    try {
      if (req.user.role !== 'system_admin') {
        throw new AppError('Only system administrators can create clinic admins', 403, 'AUTHORIZATION_ERROR');
      }

      const clinic = await models.Clinic.findByPk(req.params.id);
      if (!clinic) {
        throw new AppError('Clinic not found', 404, 'NOT_FOUND');
      }

      const { email, password, firstName, lastName, phone } = req.validatedData;
      const normalizedEmail = email.toLowerCase().trim();

      const existing = await models.User.findOne({ where: { email: normalizedEmail } });
      if (existing) {
        throw new AppError('User with this email already exists', 409, 'DUPLICATE_ERROR');
      }

      const AuthService = require('../services/authService');
      const admin = await models.User.create({
        email: normalizedEmail,
        passwordHash: await AuthService.hashPassword(password),
        firstName,
        lastName,
        phone: phone || null,
        role: 'clinic_admin',
        clinicId: clinic.id,
        status: 'active',
        emailVerified: true,
      });

      await clinic.update({ adminId: admin.id });

      res.status(201).json({
        id: admin.id,
        email: admin.email,
        firstName: admin.firstName,
        lastName: admin.lastName,
        role: admin.role,
        clinicId: clinic.id,
        status: admin.status,
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get clinic by ID
   * @param {Object} req - Request object
   * @param {Object} res - Response object
   */
  static async getById(req, res, next) {
    try {
      const { id } = req.params;

      const clinic = await models.Clinic.findByPk(id, {
        include: [
          { model: models.User, as: 'admin' },
          { model: models.Doctor, as: 'doctors', include: [{ model: models.User, as: 'user' }] },
          { model: models.ClinicSpecialty, as: 'specialties', include: [{ model: models.Specialty, as: 'specialty' }] },
        ],
      });

      if (!clinic) {
        throw new AppError('Clinic not found', 404, 'NOT_FOUND');
      }

      // Check access (admin, doctor, or system admin)
      if (req.user.role !== 'system_admin' && 
          req.user.clinicId !== clinic.id && 
          req.user.id !== clinic.adminId) {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }

      res.json(publicClinicJSON(clinic));
    } catch (error) {
      next(error);
    }
  }

  /**
   * List clinics
   * @param {Object} req - Request object
   * @param {Object} res - Response object
   */
  static async list(req, res, next) {
    try {
      const { page, limit, city, region, verified, search, status } = req.validatedData;
      const offset = (page - 1) * limit;

      // Build where clause
      const where = {};
      if (city) where.city = city;
      if (region) where.region = region;
      if (verified !== undefined) where.verified = verified;
      if (status) where.status = status;
      if (search) {
        where.name = { [models.Sequelize.Op.iLike]: `%${search}%` };
      }

      // For non-admin users, only show their clinic
      if (req.user.role !== 'system_admin' && req.user.role !== 'clinic_admin') {
        where.id = req.user.clinicId;
      }

      // For clinic admins, only show their clinic
      if (req.user.role === 'clinic_admin') {
        where.adminId = req.user.id;
      }

      const clinics = await models.Clinic.findAndCountAll({
        where,
        include: [
          { model: models.User, as: 'admin' },
          { model: models.Doctor, as: 'doctors', attributes: ['id', 'userId'] },
        ],
        order: [['name', 'ASC']],
        offset,
        limit,
      });

      res.json({
        data: clinics.rows.map(publicClinicJSON),
        pagination: {
          page,
          limit,
          total: clinics.count,
          totalPages: Math.ceil(clinics.count / limit),
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Update clinic
   * @param {Object} req - Request object
   * @param {Object} res - Response object
   */
  static async update(req, res, next) {
    try {
      const { id } = req.params;
      const data = req.validatedData;

      const clinic = await models.Clinic.findByPk(id);
      if (!clinic) {
        throw new AppError('Clinic not found', 404, 'NOT_FOUND');
      }

      // Check access (admin or system admin)
      if (req.user.role !== 'system_admin' && req.user.id !== clinic.adminId) {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }

      await clinic.update(data);

      res.json(publicClinicJSON(clinic));
    } catch (error) {
      next(error);
    }
  }

  /**
   * Delete clinic
   * @param {Object} req - Request object
   * @param {Object} res - Response object
   */
  static async delete(req, res, next) {
    try {
      const { id } = req.params;

      const clinic = await models.Clinic.findByPk(id);
      if (!clinic) {
        throw new AppError('Clinic not found', 404, 'NOT_FOUND');
      }

      // Check access (only system admin can delete clinics)
      if (req.user.role !== 'system_admin') {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }

      // Soft delete
      await clinic.update({ status: 'deleted' });

      res.json({ message: 'Clinic deleted successfully' });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get clinic doctors
   * @param {Object} req - Request object
   * @param {Object} res - Response object
   */
  static async getDoctors(req, res, next) {
    try {
      const { id } = req.params;
      const { page = 1, limit = 20, verified, search } = req.query;
      const offset = (page - 1) * limit;

      const clinic = await models.Clinic.findByPk(id);
      if (!clinic) {
        throw new AppError('Clinic not found', 404, 'NOT_FOUND');
      }

      // Check access
      if (req.user.role !== 'system_admin' && 
          req.user.clinicId !== clinic.id && 
          req.user.id !== clinic.adminId) {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }

      const where = { clinicId: id };
      if (verified !== undefined) where.verified = verified;
      if (search) {
        where['$user.firstName$'] = { [models.Sequelize.Op.iLike]: `%${search}%` };
      }

      const doctors = await models.Doctor.findAndCountAll({
        where,
        include: [
          { model: models.User, as: 'user', attributes: ['id', 'firstName', 'lastName', 'email', 'avatar'] },
          { model: models.Specialty, as: 'specialtyDetails' },
        ],
        order: [['user', 'lastName', 'ASC']],
        offset,
        limit,
      });

      res.json({
        data: doctors.rows,
        pagination: {
          page,
          limit,
          total: doctors.count,
          totalPages: Math.ceil(doctors.count / limit),
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Invite doctor to clinic
   * @param {Object} req - Request object
   * @param {Object} res - Response object
   */
  static async inviteDoctor(req, res, next) {
    try {
      const { id } = req.params;
      const { email, firstName, lastName } = req.body;

      const clinic = await models.Clinic.findByPk(id);
      if (!clinic) {
        throw new AppError('Clinic not found', 404, 'NOT_FOUND');
      }

      // Check access (clinic admin or system admin)
      if (req.user.role !== 'system_admin' && req.user.id !== clinic.adminId) {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }

      // Check if user already exists
      let user = await models.User.findOne({ where: { email } });
      
      if (!user) {
        // Create user
        user = await models.User.create({
          email,
          firstName,
          lastName,
          role: 'doctor',
          status: 'pending',
          clinicCode: clinic.code,
        });

        // Create doctor profile
        await models.Doctor.create({
          userId: user.id,
          clinicId: clinic.id,
          invitationStatus: 'pending',
          invitedAt: new Date(),
        });
      } else {
        // Check if user already has a doctor profile for this clinic
        const existingDoctor = await models.Doctor.findOne({
          where: { userId: user.id, clinicId: clinic.id },
        });

        if (existingDoctor) {
          throw new AppError('Doctor already invited to this clinic', 409, 'DUPLICATE_ERROR');
        }

        // Create doctor profile
        await models.Doctor.create({
          userId: user.id,
          clinicId: clinic.id,
          invitationStatus: 'pending',
          invitedAt: new Date(),
        });

        // Update user clinic code
        await user.update({ clinicCode: clinic.code });
      }

      // Email delivery is intentionally not claimed until an SMTP provider is
      // configured. The clinic admin must share the invitation details manually.
      logger.info(`Doctor invitation record created for ${email} at clinic ${clinic.name}; email delivery is not configured`);

      res.status(201).json({
        message: 'Приглашение создано. Отправка email не настроена — передайте врачу адрес входа и код клиники вручную.',
        invitationStatus: 'pending',
        emailSent: false,
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Verify doctor in clinic
   * @param {Object} req - Request object
   * @param {Object} res - Response object
   */
  static async verifyDoctor(req, res, next) {
    try {
      const { id, doctorId } = req.params;
      const { verified, notes } = req.validatedData;

      const clinic = await models.Clinic.findByPk(id);
      if (!clinic) {
        throw new AppError('Clinic not found', 404, 'NOT_FOUND');
      }

      // Check access (clinic admin or system admin)
      if (req.user.role !== 'system_admin' && req.user.id !== clinic.adminId) {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }

      const doctor = await models.Doctor.findOne({
        where: { id: doctorId, clinicId: clinic.id },
        include: [{ model: models.User, as: 'user' }],
      });

      if (!doctor) {
        throw new AppError('Doctor not found in this clinic', 404, 'NOT_FOUND');
      }

      await doctor.update({
        verified,
        verificationDate: verified ? new Date() : null,
        verifiedBy: verified ? req.user.id : null,
        verificationNotes: notes,
        invitationStatus: verified ? 'accepted' : 'rejected',
      });

      try {
        await models.AuditLog.create({
          userId: req.user.id,
          doctorId: doctor.id,
          clinicId: clinic.id,
          action: verified ? 'doctor_verification_approved' : 'doctor_verification_rejected',
          entityType: 'doctor',
          entityId: doctor.id,
          metadata: {
            verified,
            notes: notes || null,
          },
        });
      } catch (auditError) {
        logger.warn('Failed to write audit log for doctor verification: ' + auditError.message);
      }

      // Update user status
      if (verified) {
        await doctor.user.update({ status: 'active' });
      } else {
        // Verification revocation must terminate existing credentials and
        // realtime connections, not only block the next HTTP request.
        const userId = doctor.user?.id || doctor.userId;
        if (userId) {
          await AuthService.revokeAllRefreshTokens(userId, 'doctor_verification_revoked');
          await models.Session.destroy({ where: { userId } });
          AuthService.disconnectUserSockets(userId);
        }
      }

      res.json({ message: 'Doctor verification updated successfully', doctor });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get clinic statistics
   * @param {Object} req - Request object
   * @param {Object} res - Response object
   */
  static async getStatistics(req, res, next) {
    try {
      const { id } = req.params;

      const clinic = await models.Clinic.findByPk(id);
      if (!clinic) {
        throw new AppError('Clinic not found', 404, 'NOT_FOUND');
      }

      // Check access
      if (req.user.role !== 'system_admin' && 
          req.user.clinicId !== clinic.id && 
          req.user.id !== clinic.adminId) {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }

      // Get statistics
      const doctorCount = await models.Doctor.count({ where: { clinicId: clinic.id } });
      const patientCount = await models.Patient.count({ where: { clinicId: clinic.id } });
      const chatCount = await models.Chat.count({ where: { clinicId: clinic.id } });
      const messageCount = await models.Message.count({ where: { clinicId: clinic.id } });
      const transactionCount = await models.Transaction.count({ where: { clinicId: clinic.id } });
      const totalRevenue = await models.Transaction.sum('clinicShare', { where: { clinicId: clinic.id, status: 'completed' } });

      res.json({
        clinic: clinic.name,
        statistics: {
          doctors: doctorCount,
          patients: patientCount,
          chats: chatCount,
          messages: messageCount,
          transactions: transactionCount,
          totalRevenue: totalRevenue || 0,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Update clinic settings
   * @param {Object} req - Request object
   * @param {Object} res - Response object
   */
  static async updateSettings(req, res, next) {
    try {
      const { id } = req.params;
      const data = req.body;

      const clinic = await models.Clinic.findByPk(id);
      if (!clinic) {
        throw new AppError('Clinic not found', 404, 'NOT_FOUND');
      }

      // Check access (clinic admin or system admin)
      if (req.user.role !== 'system_admin' && req.user.id !== clinic.adminId) {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }

      // Update only allowed fields
      const allowedFields = [
        'workingHours', 'logo', 'banner', 'subscriptionPlan',
        'doctorSharePercent', 'clinicSharePercent',
        'yooMoneyEnabled', 'tinkoffEnabled', 'stripeEnabled',
        'yooMoneyShopId', 'yooMoneySecretKey',
        'tinkoffTerminalKey', 'tinkoffPassword',
        'stripeSecretKey', 'stripePublishableKey',
      ];

      const updateData = {};
      for (const field of allowedFields) {
        if (data[field] !== undefined) {
          updateData[field] = data[field];
        }
      }

      await clinic.update(updateData);

      res.json(publicClinicJSON(clinic));
    } catch (error) {
      next(error);
    }
  }
}

module.exports = ClinicController;
