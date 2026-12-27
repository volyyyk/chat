'use strict';

// The unit suite must behave the same on any machine: a developer's server/.env
// must not leak into tests (they delete env keys to prove fail-closed defaults),
// and the variables CI sets explicitly get the same local defaults.
process.env.DOTENV_CONFIG_PATH = require('path').join(__dirname, 'nonexistent.env');
process.env.NODE_ENV = 'test';
process.env.JWT_SECRET = process.env.JWT_SECRET || 'ci-test-secret';
process.env.JWT_EXPIRES_IN = process.env.JWT_EXPIRES_IN || '15m';
process.env.JWT_REFRESH_EXPIRES_IN = process.env.JWT_REFRESH_EXPIRES_IN || '30d';
