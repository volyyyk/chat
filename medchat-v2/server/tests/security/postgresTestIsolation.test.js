/**
 * Security tests: the PostgreSQL integration suite must not reach a database
 * nobody pointed it at on purpose.
 *
 * tests/postgres creates its own database, applies migrations and TRUNCATEs
 * every table, so a DB_HOST sourced from a production environment file would
 * make `npm run test:postgres` write to that server. The setup file therefore
 * refuses any non-local host unless PG_TEST_ALLOW_REMOTE=1 is set explicitly.
 *
 * The guard throws at require time, before Jest can report anything from inside
 * the suite, so each case runs the setup file in a child process.
 */

const { spawnSync } = require('child_process');
const path = require('path');

const serverRoot = path.resolve(__dirname, '../..');
const envModule = './tests/postgres/setup/env.js';

function runEnv(overrides) {
  const env = { ...process.env, ...overrides };

  for (const [key, value] of Object.entries(overrides)) {
    if (value === undefined) delete env[key];
  }

  return spawnSync(
    process.execPath,
    ['-e', `const e = require(${JSON.stringify(envModule)}); console.log(JSON.stringify(e))`],
    { cwd: serverRoot, env, encoding: 'utf8' }
  );
}

describe('the PostgreSQL suite is isolated from production', () => {
  test('a non-local DB_HOST is refused', () => {
    const result = runEnv({
      DB_HOST: 'db.production.internal',
      PG_TEST_ALLOW_REMOTE: undefined,
    });

    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain('Refusing to run the PostgreSQL integration suite');
  });

  test('loopback is accepted without any opt-in', () => {
    const result = runEnv({ DB_HOST: '127.0.0.1', PG_TEST_ALLOW_REMOTE: undefined });

    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });

  test('a disposable remote server needs the explicit opt-in', () => {
    const result = runEnv({ DB_HOST: 'postgres', PG_TEST_ALLOW_REMOTE: '1' });

    expect(result.stderr).toBe('');
    expect(result.status).toBe(0);
  });

  test('the connection targets a _test database even when DB_NAME is a production name', () => {
    const result = runEnv({
      DB_HOST: '127.0.0.1',
      DB_NAME: 'medchat_prod',
      PG_TEST_ALLOW_REMOTE: undefined,
    });

    expect(result.status).toBe(0);
    const { databaseName } = JSON.parse(result.stdout);
    expect(databaseName).toBe('medchat_prod_test');
    expect(databaseName).not.toBe('medchat_prod');
  });
});
