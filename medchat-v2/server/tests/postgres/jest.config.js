/**
 * Jest configuration for the PostgreSQL integration suite.
 *
 * The default jest.config.js mocks the Sequelize models in almost every file, so
 * those tests prove controller logic, not database behaviour. This project runs
 * the same code against a real Postgres: migrations first (globalSetup), then
 * requests through the real Express app, then assertions on rows read back.
 *
 * It inherits the base config so the uuid ESM shim keeps working.
 */

const base = require('../../jest.config');

module.exports = {
  ...base,
  rootDir: '../..',
  // Only the Postgres suite: testsMatch must not pick up the mocked suites.
  testMatch: ['<rootDir>/tests/postgres/**/*.test.js'],
  // The base config skips tests/postgres for the unit run; this project runs them.
  testPathIgnorePatterns: ['/node_modules/'],
  setupFiles: ['<rootDir>/tests/postgres/setup/env.js'],
  globalSetup: '<rootDir>/tests/postgres/setup/globalSetup.js',
  testTimeout: 60000,
  // One database, one worker: the suite truncates tables between tests.
  maxWorkers: 1,
  collectCoverage: false,
};
