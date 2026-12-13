'use strict';

async function probe(operation, timeoutMs) {
  let timer;
  try {
    await Promise.race([
      Promise.resolve().then(operation),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Dependency probe timed out')), timeoutMs);
      }),
    ]);
    return 'ok';
  } catch {
    return 'unavailable';
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Readiness is stricter than liveness: the process must be able to use every
 * mandatory data dependency before it receives production traffic.
 */
async function checkReadiness({
  sequelize,
  redisClient,
  minioClient,
  bucketName,
  timeoutMs = 3000,
}) {
  const [database, redis, storage] = await Promise.all([
    probe(() => sequelize.authenticate(), timeoutMs),
    probe(() => redisClient.ping(), timeoutMs),
    probe(async () => {
      const exists = await minioClient.bucketExists(bucketName);
      if (!exists) throw new Error('Configured storage bucket does not exist');
    }, timeoutMs),
  ]);

  const checks = { database, redis, storage };
  return {
    ready: Object.values(checks).every((status) => status === 'ok'),
    checks,
  };
}

module.exports = { checkReadiness };
