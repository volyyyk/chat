'use strict';

/**
 * Express expects a number for a hop-count trust-proxy policy. Environment
 * variables are strings, so TRUST_PROXY=1 must be parsed as numeric 1 rather
 * than passed to proxy-addr as the invalid subnet "1". Named subnets and
 * comma-separated CIDRs remain strings.
 */
function parseTrustProxy(value) {
  if (value === undefined || value === null || value === '') return undefined;
  if (value === 'true') return 1;
  if (value === 'false') return false;
  if (/^\d+$/.test(String(value))) return Number(value);
  return String(value);
}

module.exports = { parseTrustProxy };
