'use strict';

/**
 * One-shot runner for the expired-file cleanup service.
 *
 * Intended for an operator-managed scheduler (cron/systemd timer/Kubernetes
 * CronJob). It is deliberately not started inside every API process, avoiding
 * duplicate cleanup loops when the server is horizontally scaled.
 */
async function runCleanup() {
  const { redactString } = require('../src/utils/redactSecrets');
  const models = require('../src/models');
  const FileCleanupService = require('../src/services/fileCleanupService');

  let exitCode = 0;
  try {
    await models.sequelize.authenticate();
    const result = await FileCleanupService.cleanupExpiredFiles();
    process.stdout.write(JSON.stringify(result) + '\n');
    if (!result.success || (result.errors && result.errors.length > 0)) {
      exitCode = 1;
    }
  } catch (error) {
    process.stderr.write('Expired-file cleanup failed: ' + redactString(error.message || 'unknown error') + '\n');
    exitCode = 1;
  } finally {
    try {
      await models.sequelize.close();
    } catch (error) {
      process.stderr.write('Database connection close failed: ' + redactString(error.message || 'unknown error') + '\n');
      exitCode = 1;
    }
  }
  return exitCode;
}

if (require.main === module) {
  runCleanup().then((exitCode) => {
    process.exitCode = exitCode;
  });
}

module.exports = runCleanup;
