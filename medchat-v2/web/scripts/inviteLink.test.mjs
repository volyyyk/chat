/**
 * Разбор ссылки QR-приглашения до сетевого запроса: формат токена,
 * допустимый протокол, правильный путь страницы. Тест держит границу,
 * за которую не должны проходить чужие ссылки и подменённые токены.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  INVITE_ERRORS,
  INVITE_TOKEN_PATTERN,
  buildInvitePath,
  parseInviteInput,
} from '../src/services/inviteLink.js';

const TOKEN = 'a'.repeat(32) + '0123456789abcdef0123456789abcdef';
const MIXED = TOKEN.slice(0, 32).toUpperCase() + TOKEN.slice(32);

test('токен приглашения — 64 hex-символа', () => {
  assert.equal(INVITE_TOKEN_PATTERN.test(TOKEN), true);
  assert.equal(INVITE_TOKEN_PATTERN.test(TOKEN.slice(1)), false);
  assert.equal(INVITE_TOKEN_PATTERN.test(TOKEN.slice(0, 63) + 'g'), false);
});

test('голая строка токена принимается и приводится к нижнему регистру', () => {
  const { token, error } = parseInviteInput(`  ${MIXED}  `);
  assert.equal(error, null);
  assert.equal(token, MIXED.toLowerCase());
});

test('полная ссылка /connect?token=… даёт токен', () => {
  const { token, error } = parseInviteInput(`https://medchat.ru/connect?token=${TOKEN}`);
  assert.equal(error, null);
  assert.equal(token, TOKEN);
});

test('ссылка с завершающим слэшем и дополнительными параметрами принимается', () => {
  const { token, error } = parseInviteInput(`http://localhost:3000/connect/?token=${TOKEN}&from=qr`);
  assert.equal(error, null);
  assert.equal(token, TOKEN);
});

test('чужая страница того же домена не считается приглашением', () => {
  const { token, error } = parseInviteInput(`https://medchat.ru/login?token=${TOKEN}`);
  assert.equal(token, null);
  assert.equal(error, INVITE_ERRORS.NOT_INVITE_LINK);
});

test('опасные схемы отбрасываются, а не открываются', () => {
  for (const raw of [
    `javascript:alert(1)//connect?token=${TOKEN}`,
    `data:text/html,<script>alert(1)</script>`,
    `file:///etc/passwd`,
  ]) {
    const { token, error } = parseInviteInput(raw);
    assert.equal(token, null, raw);
    assert.ok(
      error === INVITE_ERRORS.UNSAFE_LINK || error === INVITE_ERRORS.BAD_TOKEN,
      `${raw} → ${error}`
    );
  }
});

test('обрезанный или подменённый токен не проходит', () => {
  for (const raw of [
    `https://medchat.ru/connect?token=${TOKEN.slice(0, 63)}`,
    `https://medchat.ru/connect?token=${TOKEN}extra`,
    'https://medchat.ru/connect',
    'https://medchat.ru/connect?token=',
  ]) {
    const { token, error } = parseInviteInput(raw);
    assert.equal(token, null, raw);
    assert.equal(error, INVITE_ERRORS.BAD_TOKEN, raw);
  }
});

test('пустой ввод отличается от неверного', () => {
  assert.deepEqual(parseInviteInput('   '), { token: null, error: INVITE_ERRORS.EMPTY });
  assert.deepEqual(parseInviteInput(undefined), { token: null, error: INVITE_ERRORS.EMPTY });
});

test('канонический путь собирается из токена', () => {
  assert.equal(buildInvitePath(MIXED), `/connect?token=${MIXED.toLowerCase()}`);
  assert.equal(buildInvitePath(TOKEN), `/connect?token=${TOKEN}`);
});
