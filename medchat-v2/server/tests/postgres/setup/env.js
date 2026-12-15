/**
 * Environment for the PostgreSQL integration suite (tests/postgres).
 *
 * Unlike tests/ (Jest with the Sequelize models mocked), these tests talk to a
 * real Postgres instance: migrations run in globalSetup and every assertion
 * reads rows back from the database. src/config/database.js appends "_test" to
 * DB_NAME in the test environment, so DB_NAME=medchat_it uses medchat_it_test.
 */

process.env.NODE_ENV = 'test';
process.env.DB_HOST = process.env.DB_HOST || '127.0.0.1';
process.env.DB_PORT = process.env.DB_PORT || '5432';
process.env.DB_USER = process.env.DB_USER || 'postgres';
process.env.DB_PASSWORD = process.env.DB_PASSWORD || 'postgres';
process.env.DB_NAME = process.env.DB_NAME || 'medchat_it';
process.env.DB_DIALECT = process.env.DB_DIALECT || 'postgres';

/**
 * This suite creates its own database and TRUNCATEs every table in it, so it
 * must never reach a server nobody pointed it at on purpose. The default is
 * loopback; a non-local DB_HOST (a production host sourced into the shell, for
 * example) is refused unless the operator opts in explicitly. The database name
 * always gets the "_test" suffix in src/config/database.js, so the production
 * database itself is never the target.
 */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1']);
const dbHost = String(process.env.DB_HOST).toLowerCase();

if (!LOOPBACK_HOSTS.has(dbHost) && process.env.PG_TEST_ALLOW_REMOTE !== '1') {
  throw new Error(
    `Refusing to run the PostgreSQL integration suite against DB_HOST=${process.env.DB_HOST}: ` +
      'it creates a database and truncates its tables. Set PG_TEST_ALLOW_REMOTE=1 only when ' +
      'that server is a disposable test instance.'
  );
}

process.env.JWT_SECRET =
  process.env.JWT_SECRET || 'postgres-integration-jwt-secret-at-least-8';
process.env.JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '30m';
process.env.JWT_REFRESH_EXPIRES_IN = process.env.JWT_REFRESH_EXPIRES_IN || '30d';

process.env.PORT = process.env.PORT || '4021';
// The suite opens many sessions from one loopback address (each registration is
// a login-shaped request), so the production 10-per-window auth limit would turn
// the later tests into 429s. The limiter's own behaviour is tested in
// tests/rateLimiter.test.js.
process.env.RATE_LIMIT_AUTH_MAX = process.env.RATE_LIMIT_AUTH_MAX || '200';
process.env.MESSAGE_PRICE_RUB = process.env.MESSAGE_PRICE_RUB || '50';
process.env.FREE_MESSAGE_DAYS = process.env.FREE_MESSAGE_DAYS || '30';
process.env.DOCTOR_SHARE_PERCENT = process.env.DOCTOR_SHARE_PERCENT || '80';
process.env.CLINIC_SHARE_PERCENT = process.env.CLINIC_SHARE_PERCENT || '20';

// The suite proves that the default is closed; a stray value in the shell would
// silently reopen balance crediting.
delete process.env.ALLOW_SELF_SERVICE_TEST_DEPOSIT;
delete process.env.PAYMENT_WEBHOOK_SECRET;
delete process.env.YOOMONEY_WEBHOOK_SECRET;
delete process.env.TINKOFF_WEBHOOK_SECRET;

module.exports = {
  databaseName: `${process.env.DB_NAME}_test`,
  connection: {
    host: process.env.DB_HOST,
    port: Number(process.env.DB_PORT),
    user: process.env.DB_USER,
    password: process.env.DB_PASSWORD,
  },
};
