'use strict';

const UNIT_MS = Object.freeze({
  ms: 1,
  s: 1000,
  m: 60 * 1000,
  h: 60 * 60 * 1000,
  d: 24 * 60 * 60 * 1000,
  w: 7 * 24 * 60 * 60 * 1000,
});

function parseDurationMs(value) {
  if (typeof value !== 'string') {
    throw new TypeError('Duration must be a string such as "15m" or "7d"');
  }
  const match = /^([1-9]\d*)(ms|s|m|h|d|w)$/i.exec(value.trim());
  if (!match) {
    throw new TypeError('Duration must be a positive integer followed by ms, s, m, h, d, or w');
  }
  const amount = Number(match[1]);
  const unit = match[2].toLowerCase();
  const duration = amount * UNIT_MS[unit];
  if (!Number.isSafeInteger(duration) || duration <= 0 || duration > 365 * UNIT_MS.d) {
    throw new RangeError('Duration must not exceed 365 days');
  }
  return duration;
}

module.exports = { parseDurationMs };
