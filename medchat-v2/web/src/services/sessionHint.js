/**
 * Non-secret hint that this browser has completed a cookie login.
 * Lets the boot sequence skip a doomed /api/auth/refresh probe on a fresh
 * browser (which would otherwise log a 401 in the console). Session
 * credentials themselves stay in HttpOnly cookies.
 */
const HINT_KEY = 'loomed.session';

export function markSessionHint() {
  try {
    localStorage.setItem(HINT_KEY, '1');
  } catch (e) {
    // Storage may be unavailable (private mode, blocked site data).
  }
}

export function hasSessionHint() {
  try {
    return localStorage.getItem(HINT_KEY) === '1';
  } catch (e) {
    return true;
  }
}

export function clearSessionHint() {
  try {
    localStorage.removeItem(HINT_KEY);
  } catch (e) {
    // Ignore unavailable storage.
  }
}
