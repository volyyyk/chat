const { Sequelize } = require('sequelize');
const dotenv = require('dotenv');
const { redactString } = require('../utils/redactSecrets');

dotenv.config();

const { DB_HOST, DB_PORT, DB_NAME, DB_USER, DB_PASSWORD, DB_DIALECT, NODE_ENV, DB_SSL } = process.env;

const parsePoolSize = (value, fallback, minimum = 0) => {
  const parsed = Number.parseInt(value, 10);
  return Number.isInteger(parsed) && parsed >= minimum ? parsed : fallback;
};
const productionPoolMax = Math.max(1, parsePoolSize(process.env.DB_POOL_MAX, 10, 1));
const productionPoolMin = Math.min(
  productionPoolMax,
  parsePoolSize(process.env.DB_POOL_MIN, 0, 0),
);

const databaseConfig = {
  development: {
    username: DB_USER || 'postgres',
    password: DB_PASSWORD || 'postgres',
    database: DB_NAME || 'medchat_v2',
    host: DB_HOST || 'localhost',
    port: DB_PORT || 5432,
    dialect: DB_DIALECT || 'postgres',
    dialectOptions: {
      ssl: false,
    },
    logging: NODE_ENV === 'development' ? console.log : false,
    pool: {
      max: 20,
      min: 0,
      acquire: 30000,
      idle: 10000,
    },
    retry: {
      match: [
        /ETIMEDOUT/,
        /EHOSTUNREACH/,
        /ECONNRESET/,
        /ECONNREFUSED/,
        /ETIMEDOUT/,
        /ESOCKETTIMEDOUT/,
        /EHOSTUNREACH/,
        /EPIPE/,
        /EAI_AGAIN/,
        /SequelizeConnectionError/,
        /SequelizeConnectionRefusedError/,
        /SequelizeHostNotFoundError/,
        /SequelizeHostNotReachableError/,
        /SequelizeInvalidConnectionError/,
        /SequelizeConnectionTimedOutError/,
      ],
      max: 5,
    },
  },
  test: {
    username: DB_USER || 'postgres',
    password: DB_PASSWORD || 'postgres',
    database: `${DB_NAME || 'medchat_v2'}_test`,
    host: DB_HOST || 'localhost',
    port: DB_PORT || 5432,
    dialect: DB_DIALECT || 'postgres',
    dialectOptions: {
      ssl: false,
    },
    logging: false,
    pool: {
      max: 5,
      min: 0,
      acquire: 30000,
      idle: 10000,
    },
  },
  production: {
    username: DB_USER,
    password: DB_PASSWORD,
    database: DB_NAME || 'medchat_v2',
    host: DB_HOST,
    port: DB_PORT || 5432,
    dialect: DB_DIALECT || 'postgres',
    dialectOptions: {
      // Прод-режим по умолчанию требует TLS (managed-Postgres). Прод-контур
      // deploy/ (postgres в той же compose-сети, без TLS) ставит DB_SSL=false;
      // любое другое значение оставляет ssl require:true как раньше.
      ssl: DB_SSL === 'false' ? false : {
        require: true,
        // Validate the database certificate by default. Operators with a
        // private CA should provide it through the driver config; disabling
        // verification is an explicit, documented emergency opt-out only.
        rejectUnauthorized: true,
        ...(process.env.DB_SSL_CA
          ? { ca: process.env.DB_SSL_CA.replace(/\\n/g, '\n') }
          : {}),
      },
    },
    logging: false,
    // Keep defaults conservative for a single small instance and allow
    // operators to budget connections across multiple app replicas.
    pool: {
      max: productionPoolMax,
      min: productionPoolMin,
      acquire: 30000,
      idle: 10000,
    },
    retry: {
      match: [
        /ETIMEDOUT/,
        /EHOSTUNREACH/,
        /ECONNRESET/,
        /ECONNREFUSED/,
        /ETIMEDOUT/,
        /ESOCKETTIMEDOUT/,
        /EHOSTUNREACH/,
        /EPIPE/,
        /EAI_AGAIN/,
        /SequelizeConnectionError/,
        /SequelizeConnectionRefusedError/,
        /SequelizeHostNotFoundError/,
        /SequelizeHostNotReachableError/,
        /SequelizeInvalidConnectionError/,
        /SequelizeConnectionTimedOutError/,
      ],
      max: 10,
    },
  },
};

// Staging is production-like for security policy and uses the production
// connection/TLS/pool settings. Keep NODE_ENV=production in deployed staging
// by convention, but tolerate NODE_ENV=staging safely as well.
const env = NODE_ENV || 'development';
const config = databaseConfig[env === 'staging' ? 'production' : env];
if (!config) {
  throw new Error(`Unsupported NODE_ENV "${env}" for database configuration`);
}

const sequelize = new Sequelize(config.database, config.username, config.password, {
  host: config.host,
  port: config.port,
  dialect: config.dialect,
  dialectOptions: config.dialectOptions,
  logging: config.logging,
  pool: config.pool,
  retry: config.retry,
  define: {
    timestamps: true,
    underscored: true,
    paranoid: true,
    freezeTableName: true,
  },
});

// Connection check is triggered by the server entry point so importing models
// or controllers (including under Jest) never starts DB I/O as a side effect.
async function verifyConnection() {
  try {
    await sequelize.authenticate();
    console.log(`✅ Database connection has been established successfully (${env}).`);
  } catch (err) {
    // Driver errors repeat the connection string, so log the redacted stack only.
    console.error('❌ Unable to connect to the database:', redactString(err && err.stack ? err.stack : String(err)));
  }
}

module.exports = sequelize;
module.exports.verifyConnection = verifyConnection;
