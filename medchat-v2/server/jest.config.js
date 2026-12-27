module.exports = {
  testEnvironment: 'node',
  testMatch: ['**/tests/**/*.test.js'],
  // The Postgres suite needs a live database and its own setup; it runs through
  // `npm run test:postgres` (tests/postgres/jest.config.js).
  testPathIgnorePatterns: ['/node_modules/', '[\\\\/]tests[\\\\/]postgres[\\\\/]'],
  setupFiles: ['<rootDir>/tests/setup-env.js'],
  verbose: true,
  // uuid 14 ESM-only: jest на Node 22 не может require(esm) (см. tests/shims/uuid.cjs).
  moduleNameMapper: {
    '^uuid$': '<rootDir>/tests/shims/uuid.cjs',
  },
};
