/**
 * Patient Controller
 * Handles patient-related operations
 */

const models = require('../models');
const { AppError } = require('../middleware/errorHandler');
const { isValidPublicKey } = require('../utils/publicKey');

function isClinicStaff(req) {
  return Boolean(
    req.user &&
    (req.user.role === 'clinic_admin' || req.user.role === 'doctor')
  );
}

function canAccessPatient(req, patient) {
  if (!req.user || !patient) return false;
  if (req.user.role === 'system_admin') return true;
  if (req.user.id === patient.userId) return true;
  if (req.user.doctorId && req.user.doctorId === patient.doctorId) return true;
  if (isClinicStaff(req) && req.user.clinicId && req.user.clinicId === patient.clinicId) {
    return true;
  }
  return false;
}

function canEditMedical(req, patient) {
  if (!req.user || !patient) return false;
  if (req.user.role === 'system_admin') return true;
  if (req.user.id === patient.userId) return true;
  return Boolean(req.user.doctorId && req.user.doctorId === patient.doctorId);
}

class PatientController {
  /**
   * Get patient by ID
   * @param {Object} req - Request object
   * @param {Object} res - Response object
   */
  static async getById(req, res, next) {
    try {
      const { id } = req.params;

      const patient = await models.Patient.findByPk(id, {
        include: [
          { model: models.User, as: 'user' },
          { model: models.Doctor, as: 'doctor', include: [{ model: models.User, as: 'user' }] },
          { model: models.Clinic, as: 'clinic' },
        ],
      });

      if (!patient) {
        throw new AppError('Patient not found', 404, 'NOT_FOUND');
      }

      // Check access (patient himself, doctor, clinic admin, or system admin)
      if (!canAccessPatient(req, patient)) {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }

      res.json(patient);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get current patient profile
   * @param {Object} req - Request object
   * @param {Object} res - Response object
   */
  static async getProfile(req, res, next) {
    try {
      const patient = await models.Patient.findOne({
        where: { userId: req.user.id },
        include: [
          { model: models.User, as: 'user' },
          { model: models.Doctor, as: 'doctor', include: [{ model: models.User, as: 'user' }] },
          { model: models.Clinic, as: 'clinic' },
        ],
      });

      if (!patient) {
        throw new AppError('Patient profile not found', 404, 'NOT_FOUND');
      }

      res.json(patient);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Update patient profile
   * @param {Object} req - Request object
   * @param {Object} res - Response object
   */
  static async updateProfile(req, res, next) {
    try {
      const patient = await models.Patient.findOne({ where: { userId: req.user.id } });
      if (!patient) {
        throw new AppError('Patient profile not found', 404, 'NOT_FOUND');
      }

      const data = req.body;
      await patient.update(data);

      res.json(patient);
    } catch (error) {
      next(error);
    }
  }

  /**
   * List patients (for doctor or clinic admin)
   * @param {Object} req - Request object
   * @param {Object} res - Response object
   */
  static async list(req, res, next) {
    try {
      const { page = 1, limit = 20, doctorId, clinicId, search, status } = req.query;
      const offset = (page - 1) * limit;

      const where = {};
      
      if (doctorId) where.doctorId = doctorId;
      if (clinicId) where.clinicId = clinicId;
      if (status) where.status = status;
      if (search) {
        where['$user.firstName$'] = { [models.Sequelize.Op.iLike]: `%${search}%` };
      }

      if (req.user.role === 'patient') {
        where.userId = req.user.id;
      } else if (req.user.role === 'doctor') {
        if (!req.user.doctorId) {
          throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
        }
        where.doctorId = req.user.doctorId;
      } else if (req.user.role === 'clinic_admin') {
        const clinic = await models.Clinic.findOne({ where: { adminId: req.user.id } });
        const clinicIdScope = clinic ? clinic.id : req.user.clinicId;
        if (!clinicIdScope) {
          throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
        }
        where.clinicId = clinicIdScope;
      } else if (req.user.role !== 'system_admin') {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }

      const patients = await models.Patient.findAndCountAll({
        where,
        include: [
          { model: models.User, as: 'user', attributes: ['id', 'firstName', 'lastName', 'email', 'avatar'] },
          { model: models.Doctor, as: 'doctor', include: [{ model: models.User, as: 'user' }] },
        ],
        order: [['user', 'lastName', 'ASC']],
        offset,
        limit,
      });

      res.json({
        data: patients.rows,
        pagination: {
          page,
          limit,
          total: patients.count,
          totalPages: Math.ceil(patients.count / limit),
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get patient chats
   * @param {Object} req - Request object
   * @param {Object} res - Response object
   */
  static async getChats(req, res, next) {
    try {
      const { id } = req.params;
      const { page = 1, limit = 20, status, type, search } = req.query;
      const offset = (page - 1) * limit;

      const patient = await models.Patient.findByPk(id);
      if (!patient) {
        throw new AppError('Patient not found', 404, 'NOT_FOUND');
      }

      // Check access (patient himself, doctor, clinic admin, or system admin)
      if (!canAccessPatient(req, patient)) {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }

      const where = { patientId: id };
      if (status) where.status = status;
      if (type) where.type = type;
      if (search) {
        where.title = { [models.Sequelize.Op.iLike]: `%${search}%` };
      }

      const chats = await models.Chat.findAndCountAll({
        where,
        include: [
          { model: models.Doctor, as: 'doctor', include: [{ model: models.User, as: 'user' }] },
          { model: models.Clinic, as: 'clinic' },
        ],
        order: [['lastMessageAt', 'DESC']],
        offset,
        limit,
      });

      res.json({
        data: chats.rows,
        pagination: {
          page,
          limit,
          total: chats.count,
          totalPages: Math.ceil(chats.count / limit),
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get patient statistics
   * @param {Object} req - Request object
   * @param {Object} res - Response object
   */
  static async getStatistics(req, res, next) {
    try {
      const { id } = req.params;

      const patient = await models.Patient.findByPk(id);
      if (!patient) {
        throw new AppError('Patient not found', 404, 'NOT_FOUND');
      }

      // Check access (patient himself, doctor, clinic admin, or system admin)
      if (!canAccessPatient(req, patient)) {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }

      const chatCount = await models.Chat.count({ where: { patientId: id } });
      const messageCount = await models.Message.count({ where: { senderId: patient.userId } });
      const fileCount = await models.File.count({ where: { uploaderId: patient.userId } });
      const appointmentCount = await models.Appointment.count({ where: { patientId: id } });
      const transactionCount = await models.Transaction.count({ where: { patientId: id } });
      const totalSpent = await models.Transaction.sum('amount', { where: { patientId: id, status: 'completed' } });

      res.json({
        patient: patient.user.fullName,
        statistics: {
          chats: chatCount,
          messages: messageCount,
          files: fileCount,
          appointments: appointmentCount,
          transactions: transactionCount,
          totalSpent: totalSpent || 0,
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get patient medical info
   * @param {Object} req - Request object
   * @param {Object} res - Response object
   */
  static async getMedicalInfo(req, res, next) {
    try {
      const { id } = req.params;

      const patient = await models.Patient.findByPk(id, {
        include: [{ model: models.User, as: 'user' }],
      });

      if (!patient) {
        throw new AppError('Patient not found', 404, 'NOT_FOUND');
      }

      // Check access (patient himself or doctor)
      if (!canEditMedical(req, patient)) {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }

      res.json({
        medicalHistory: patient.medicalHistory,
        allergies: patient.allergies,
        chronicConditions: patient.chronicConditions,
        bloodType: patient.bloodType,
        dateOfBirth: patient.dateOfBirth,
        gender: patient.gender,
        age: patient.age,
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Update patient medical info
   * @param {Object} req - Request object
   * @param {Object} res - Response object
   */
  static async updateMedicalInfo(req, res, next) {
    try {
      const { id } = req.params;

      const patient = await models.Patient.findByPk(id);
      if (!patient) {
        throw new AppError('Patient not found', 404, 'NOT_FOUND');
      }

      // Check access (patient himself or doctor)
      if (!canEditMedical(req, patient)) {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }

      // Mass-assignment guard: only medical fields may be written; ownership
      // columns (userId, doctorId, clinicId) are never accepted from the body.
      const ALLOWED_MEDICAL_FIELDS = [
        'dateOfBirth',
        'gender',
        'bloodType',
        'medicalHistory',
        'allergies',
        'chronicConditions',
        'emergencyContactName',
        'emergencyContactPhone',
        'emergencyContactRelation',
        'insuranceCompany',
        'insurancePolicyNumber',
        'insuranceExpiryDate',
      ];
      const body = req.body && typeof req.body === 'object' ? req.body : {};
      const data = {};
      for (const field of ALLOWED_MEDICAL_FIELDS) {
        if (Object.prototype.hasOwnProperty.call(body, field)) {
          data[field] = body[field];
        }
      }
      await patient.update(data);

      res.json(patient);
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get patient files
   * @param {Object} req - Request object
   * @param {Object} res - Response object
   */
  static async getFiles(req, res, next) {
    try {
      const { id } = req.params;
      const { page = 1, limit = 20, category, visibility } = req.query;
      const offset = (page - 1) * limit;

      const patient = await models.Patient.findByPk(id);
      if (!patient) {
        throw new AppError('Patient not found', 404, 'NOT_FOUND');
      }

      // Check access (patient himself, doctor, clinic admin, or system admin)
      if (!canAccessPatient(req, patient)) {
        throw new AppError('Access denied', 403, 'AUTHORIZATION_ERROR');
      }

      const where = { patientId: id };
      if (category) where.category = category;
      if (visibility) where.visibility = visibility;

      const files = await models.File.findAndCountAll({
        where,
        include: [
          { model: models.Chat, as: 'chat' },
          { model: models.Message, as: 'message' },
          { model: models.User, as: 'uploader' },
        ],
        order: [['createdAt', 'DESC']],
        offset,
        limit,
      });

      res.json({
        data: files.rows,
        pagination: {
          page,
          limit,
          total: files.count,
          totalPages: Math.ceil(files.count / limit),
        },
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Get patient public key for encryption
   * @param {Object} req - Request object
   * @param {Object} res - Response object
   */
  static async getPublicKey(req, res, next) {
    try {
      const { id } = req.params;

      const patient = await models.Patient.findByPk(id, {
        include: [{ model: models.User, as: 'user' }],
      });

      if (!patient) {
        throw new AppError('Patient not found', 404, 'NOT_FOUND');
      }

      res.json({
        publicKey: patient.user.publicKey,
      });
    } catch (error) {
      next(error);
    }
  }

  /**
   * Register a client-generated public key for the patient (legacy route).
   * The private key never leaves the device: this endpoint only stores the
   * public half that the client generated on device. New clients should use
   * POST /api/keys (per-device keys).
   * @param {Object} req - Request object
   * @param {Object} res - Response object
   */
  static async generateEncryptionKeys(req, res, next) {
    try {
      const patient = await models.Patient.findOne({ where: { userId: req.user.id } });
      if (!patient) {
        throw new AppError('Patient profile not found', 404, 'NOT_FOUND');
      }

      const { publicKey } = req.body || {};
      if (!isValidPublicKey('x25519', publicKey)) {
        throw new AppError(
          'publicKey must be a base64-encoded 32-byte X25519 key generated on the client device; the server no longer creates encryption keys',
          400,
          'VALIDATION_ERROR'
        );
      }

      await models.User.update({ publicKey }, { where: { id: req.user.id } });

      res.json({
        message: 'Public key registered successfully',
        publicKey,
      });
    } catch (error) {
      next(error);
    }
  }
}

module.exports = PatientController;
