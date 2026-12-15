/**
 * Authentication Validators
 * Joi schemas for request validation
 */

const Joi = require('joi');

// Password validation regex
const passwordRegex = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[^A-Za-z0-9]).{8,}$/;

// Email validation
const emailValidation = Joi.string().email({ tlds: { allow: false } }).required().messages({
  'string.email': 'Please provide a valid email address',
  'any.required': 'Email is required',
});

// Password validation
const passwordValidation = Joi.string().pattern(passwordRegex).min(8).required().messages({
  'string.pattern.base': 'Password must contain at least one uppercase letter, one lowercase letter, one number, and one special character',
  'string.min': 'Password must be at least 8 characters long',
  'any.required': 'Password is required',
});

// Register schema
const registerSchema = Joi.object({
  email: emailValidation,
  password: passwordValidation,
  phone: Joi.string().pattern(/^\+?[0-9\s-()]{10,20}$/).optional().allow(null, '').messages({
    'string.pattern.base': 'Please provide a valid phone number',
  }),
  // Account jurisdiction: the legal profile the account belongs to. Chosen
  // at signup, confirmed by the server, never inferred from IP. Changing
  // country later means creating a separate account (see regional/profiles.js).
  jurisdiction: Joi.string().valid('ru', 'international').optional().allow(null, ''),
  // SECURITY: privileged roles cannot be self-registered.
  // clinic_admin / system_admin accounts are created by a system admin only.
  role: Joi.string().valid('doctor', 'patient').required().messages({
    'any.only': 'Role must be one of: doctor, patient',
    'any.required': 'Role is required',
  }),
  firstName: Joi.string().min(1).max(100).required().messages({
    'string.min': 'First name must be at least 1 character long',
    'string.max': 'First name must be at most 100 characters long',
    'any.required': 'First name is required',
  }),
  lastName: Joi.string().min(1).max(100).required().messages({
    'string.min': 'Last name must be at least 1 character long',
    'string.max': 'Last name must be at most 100 characters long',
    'any.required': 'Last name is required',
  }),
  middleName: Joi.string().min(1).max(100).optional().allow(null, '').messages({
    'string.min': 'Middle name must be at least 1 character long',
    'string.max': 'Middle name must be at most 100 characters long',
  }),
  clinicCode: Joi.string().min(4).max(20).optional().allow(null, '').messages({
    'string.min': 'Clinic code must be at least 4 characters long',
    'string.max': 'Clinic code must be at most 20 characters long',
  }),
  category: Joi.string().valid(
    'therapist', 'surgeon', 'cardiologist', 'neurologist', 'pediatrician',
    'gynecologist', 'urologist', 'dermatologist', 'ophthalmologist',
    'otolaryngologist', 'psychiatrist', 'endocrinologist',
    'gastroenterologist', 'oncologist', 'other'
  ).optional().allow(null, ''),
  // Own specialty name. Required exactly when the doctor picks "other" — the
  // rule lives here so every client (web, mobile, direct API) hits the same
  // check instead of each route re-implementing it.
  customSpecialty: Joi.string()
    .trim()
    .min(2)
    .max(100)
    .when('category', {
      is: 'other',
      then: Joi.string().trim().min(2).max(100).required(),
      otherwise: Joi.string().trim().max(100).optional().allow(null, ''),
    })
    .messages({
      'string.min': 'Custom specialty must be at least 2 characters long',
      'string.max': 'Custom specialty must be at most 100 characters long',
      'any.required': 'Custom specialty is required when category is other',
      'string.empty': 'Custom specialty is required when category is other',
    }),
  consentGiven: Joi.boolean().default(true),
  consentVersion: Joi.string().optional(),
});

// Login schema
const loginSchema = Joi.object({
  email: emailValidation,
  password: Joi.string().required().messages({
    'any.required': 'Password is required',
  }),
});

// Refresh token schema
const refreshTokenSchema = Joi.object({
  // Native clients send the token in JSON; browser clients use an HttpOnly cookie.
  refreshToken: Joi.string().optional(),
});

// Forgot password schema
const forgotPasswordSchema = Joi.object({
  email: emailValidation,
});

// Reset password schema
const resetPasswordSchema = Joi.object({
  token: Joi.string().required().messages({
    'any.required': 'Reset token is required',
  }),
  newPassword: passwordValidation,
});

// Change password schema
const changePasswordSchema = Joi.object({
  currentPassword: Joi.string().required().messages({
    'any.required': 'Current password is required',
  }),
  newPassword: passwordValidation,
});

// Phone identification (149-FZ st. 10.1): request/verify SMS code
const phoneRequestSchema = Joi.object({
  phone: Joi.string().pattern(/^\+?[0-9\s-()]{10,20}$/).optional().allow(null, '').messages({
    'string.pattern.base': 'Please provide a valid phone number',
  }),
});

const phoneVerifySchema = Joi.object({
  code: Joi.string().pattern(/^\d{6}$/).required().messages({
    'string.pattern.base': 'Code must be exactly 6 digits',
    'any.required': 'Verification code is required',
  }),
});

// Auth schema (for protected routes)
const authSchema = Joi.object({
  authorization: Joi.string().required().messages({
    'any.required': 'Authorization header is required',
  }),
});

module.exports = {
  authSchema,
  registerSchema,
  loginSchema,
  refreshTokenSchema,
  forgotPasswordSchema,
  resetPasswordSchema,
  changePasswordSchema,
  phoneRequestSchema,
  phoneVerifySchema,
};
