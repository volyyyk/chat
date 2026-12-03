'use strict';

function getAppEnvironment(env = process.env) {
  return env.APP_ENV || env.NODE_ENV || 'development';
}

function isProductionLike(env = process.env) {
  const appEnv = getAppEnvironment(env);
  return appEnv === 'production' || appEnv === 'staging';
}

function isTestBalanceEnabled(env = process.env) {
  const appEnv = getAppEnvironment(env);
  return appEnv === 'development'
    || appEnv === 'test'
    || (appEnv === 'staging' && env.TEST_BALANCE_ENABLED === 'true');
}

module.exports = {
  getAppEnvironment,
  isProductionLike,
  isTestBalanceEnabled,
};
