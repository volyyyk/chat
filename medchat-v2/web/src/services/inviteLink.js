/**
 * Разбор ссылки QR-приглашения (пациент входит без регистрации).
 *
 * Врач получает от сервера (`POST /api/chats/invites`) ссылку вида
 * `https://<host>/connect?token=<64 hex>`. Ссылку приносят разными путями:
 * сканирование QR, вставка из мессенджера, ручной ввод токена. До любого
 * сетевого запроса проверяем формат и отбрасываем всё, что не является
 * приглашением: чужой протокол, чужой путь, подменённый токен.
 *
 * Функции чистые (без DOM и сети), поэтому проверяются обычным node-тестом.
 */

/** Токен приглашения: 32 случайных байта в hex (crypto.randomBytes(32)). */
export const INVITE_TOKEN_PATTERN = /^[0-9a-f]{64}$/i;

/** Путь страницы, на которую ведёт приглашение. */
export const GUEST_CONNECT_PATH = '/connect';

export const INVITE_ERRORS = {
  EMPTY: 'EMPTY',
  UNSAFE_LINK: 'UNSAFE_LINK',
  NOT_INVITE_LINK: 'NOT_INVITE_LINK',
  BAD_TOKEN: 'BAD_TOKEN',
};

/**
 * Разбирает строку пользователя: полную ссылку приглашения или голый токен.
 * Возвращает `{ token }` либо `{ error }`; одновременно оба значения не бывают.
 */
export function parseInviteInput(raw) {
  const value = typeof raw === 'string' ? raw.trim() : '';
  if (!value) return { token: null, error: INVITE_ERRORS.EMPTY };

  // Голый токен — самый частый ручной ввод.
  if (INVITE_TOKEN_PATTERN.test(value)) {
    return { token: value.toLowerCase(), error: null };
  }

  let url;
  try {
    url = new URL(value);
  } catch (err) {
    // Не ссылка и не токен: показываем формат, а не сетевую ошибку.
    return { token: null, error: INVITE_ERRORS.BAD_TOKEN };
  }

  // javascript:, data:, file: и прочие схемы не открываем и не передаём в API.
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    return { token: null, error: INVITE_ERRORS.UNSAFE_LINK };
  }

  const path = url.pathname.replace(/\/+$/, '');
  if (path !== GUEST_CONNECT_PATH) {
    return { token: null, error: INVITE_ERRORS.NOT_INVITE_LINK };
  }

  const token = url.searchParams.get('token') || '';
  if (!INVITE_TOKEN_PATTERN.test(token)) {
    return { token: null, error: INVITE_ERRORS.BAD_TOKEN };
  }

  return { token: token.toLowerCase(), error: null };
}

/** Каноническая ссылка для показа и копирования. */
export function buildInvitePath(token) {
  return `${GUEST_CONNECT_PATH}?token=${encodeURIComponent(String(token).toLowerCase())}`;
}
