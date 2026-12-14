/**
 * Fixtures and helpers for the PostgreSQL integration suite.
 *
 * Every row is written with the real Sequelize models, so foreign keys,
 * ENUMs and unique constraints are the production ones.
 */

const { randomUUID } = require('node:crypto');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');

const models = require('../../../src/models');
const { hashOneTimeToken } = require('../../../src/utils/oneTimeToken');

const PASSWORD = 'Passw0rd!234';

async function resetDatabase() {
  const tables = await models.sequelize.query(
    `SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> 'SequelizeMeta'`,
    { type: models.Sequelize.QueryTypes.SELECT }
  );

  if (tables.length === 0) return;

  const list = tables.map((row) => `"${row.tablename}"`).join(', ');
  await models.sequelize.query(`TRUNCATE TABLE ${list} RESTART IDENTITY CASCADE`);
}

async function createClinic(overrides = {}) {
  return models.Clinic.create({
    name: 'Integration Clinic',
    code: 'INTCLINIC',
    email: 'clinic@integration.test',
    phone: '+70000000000',
    address: 'Test street 1',
    status: 'active',
    ...overrides,
  });
}

async function createUser(overrides = {}) {
  const passwordHash = await bcrypt.hash(overrides.password || PASSWORD, 4);

  return models.User.create({
    email: 'user@integration.test',
    passwordHash,
    role: 'patient',
    status: 'active',
    firstName: 'Test',
    lastName: 'User',
    isEmailVerified: true,
    ...overrides,
  });
}

async function createPatient(clinicId = null) {
  const user = await createUser({
    email: `patient-${Date.now()}-${Math.random().toString(16).slice(2)}@integration.test`,
    role: 'patient',
    clinicId,
  });

  const patient = await models.Patient.create({
    userId: user.id,
    clinicId,
    firstName: 'Test',
    lastName: 'Patient',
  });

  return { user, patient };
}

async function createDoctor(clinicId = null) {
  const user = await createUser({
    email: `doctor-${Date.now()}-${Math.random().toString(16).slice(2)}@integration.test`,
    role: 'doctor',
    clinicId,
  });

  const doctor = await models.Doctor.create({
    userId: user.id,
    clinicId,
    invitationStatus: 'accepted',
    category: 'therapist',
  });

  return { user, doctor };
}

async function createAdmin() {
  return createUser({
    email: `admin-${Date.now()}-${Math.random().toString(16).slice(2)}@integration.test`,
    role: 'system_admin',
  });
}

// One token per fixture user: a request test reuses it, and registerSession
// writes the matching Session row for it.
const sessionTokens = new Map();

function tokenFor(user) {
  if (!sessionTokens.has(user.id)) {
    sessionTokens.set(user.id, jwt.sign({ id: user.id }, process.env.JWT_SECRET, { expiresIn: '15m' }));
  }
  return sessionTokens.get(user.id);
}

/**
 * authenticate() only accepts a token that belongs to an active Session row
 * (session hardening), so a bare JWT is not enough for a request test.
 * The row stores the same hash createAccessSession writes in production, so
 * the tests exercise the real lookup instead of the legacy plaintext path.
 */
async function registerSession(user) {
  const token = tokenFor(user);
  await models.Session.create({
    sessionId: randomUUID(),
    userId: user.id,
    token: hashOneTimeToken(token, 'access-token'),
    isActive: true,
    expiresAt: new Date(Date.now() + 15 * 60 * 1000),
  });
  return token;
}

async function createCompletedTransaction(userId, overrides = {}) {
  return models.Transaction.create({
    userId,
    type: 'message_payment',
    status: 'completed',
    amount: 500,
    currency: 'RUB',
    paymentMethod: 'test_balance',
    description: 'Integration test transaction',
    ...overrides,
  });
}

async function balanceOf(userId) {
  const balance = await models.Balance.findOne({ where: { userId } });
  return balance ? Number(balance.amount) : null;
}

module.exports = {
  PASSWORD,
  models,
  resetDatabase,
  createClinic,
  createUser,
  createPatient,
  createDoctor,
  createAdmin,
  tokenFor,
  registerSession,
  createCompletedTransaction,
  balanceOf,
};
