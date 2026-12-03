'use strict';

function getAppEnvironment(env = process.env) {
  return env.APP_ENV || env.NODE_ENV || 'development';
}

function isProductionLike(env = process.env) {
  const appEnv = getAppEnvironment(env);
  return env.NODE_ENV === 'production'
    || env.NODE_ENV === 'staging'
    || appEnv === 'production'
    || appEnv === 'staging';
}

function isTestBalanceEnabled(env = process.env) {
  const appEnv = getAppEnvironment(env);
  if (isProductionLike(env)) {
    return appEnv === 'staging' && env.TEST_BALANCE_ENABLED === 'true';
  }
  return appEnv === 'development' || appEnv === 'test';
}

module.exports = {
  getAppEnvironment,
  isProductionLike,
  isTestBalanceEnabled,
};
