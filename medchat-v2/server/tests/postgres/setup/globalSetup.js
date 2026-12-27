/**
 * Creates the integration database and applies the real migrations once, before
 * any test file runs. No model is stubbed and no table is created with sync():
 * the schema the tests run against is the one migrations produce.
 */

const path = require('path');
const { execFileSync } = require('child_process');
const { databaseName, connection } = require('./env');

const serverRoot = path.resolve(__dirname, '../../..');

module.exports = async () => {
  const { Client } = require(path.join(serverRoot, 'node_modules', 'pg'));

  const admin = new Client({ ...connection, database: 'postgres' });
  await admin.connect();

  try {
    const existing = await admin.query('SELECT 1 FROM pg_database WHERE datname = $1', [
      databaseName,
    ]);

    if (existing.rowCount === 0) {
      await admin.query(`CREATE DATABASE "${databaseName}"`);
    }
  } finally {
    await admin.end();
  }

  const sequelizeCli = require.resolve('sequelize-cli/lib/sequelize', { paths: [serverRoot] });
  execFileSync(process.execPath, [sequelizeCli, 'db:migrate'], {
    cwd: serverRoot,
    env: { ...process.env },
    stdio: 'inherit',
  });
};
