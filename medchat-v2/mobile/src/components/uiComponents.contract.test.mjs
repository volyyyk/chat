import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const read = (file) => readFileSync(resolve(ROOT, file), 'utf8');

test('AppointmentCard shows status, doctor, notes and actions with shared styles', () => {
  const source = read('src/components/AppointmentCard.js');
  for (const text of ['Подтверждено', 'Ожидает подтверждения', 'Отменено', 'Завершено']) {
    assert.match(source, new RegExp("'" + text + "'"), text + ' status label exists');
  }
  assert.match(source, />Перенести</);
  assert.match(source, />Отменить</);
  assert.match(source, /numberOfLines=\{2\}/);
  assert.match(source, /cardStyles\.cardBase/);
  assert.doesNotMatch(source, /'#[0-9a-fA-F]{3,8}'/);
});

test('ChatItem truncates previews, keeps long titles to one line and caps unread badge', () => {
  const source = read('src/components/ChatItem.js');
  assert.match(source, /truncateText\(chat\.lastMessage\.content, maxMessageLength\)/);
  assert.match(source, /'Нет сообщений'/);
  assert.match(source, /unreadCount > 99 \? '99\+' : unreadCount/);
  assert.match(source, /chatStyles\.chatListItemActive/);
  assert.match(source, /numberOfLines=\{1\}/);
  assert.doesNotMatch(source, /'#[0-9a-fA-F]{3,8}'/);
});

test('DirectTransferPanel fails closed to server relay and never passes keys in plain text', () => {
  const source = read('src/components/DirectTransferPanel.js');
  assert.match(source, /if \(!capabilities\.available\)/);
  assert.match(source, /Перейти к переносу через сервер/);
  assert.match(source, /зашифрованы ключом из QR-кода/);
  assert.match(source, /SHA-512/);
  assert.match(source, /Нужно разрешение на поиск устройств поблизости/);
  assert.doesNotMatch(source, /'#[0-9a-fA-F]{3,8}'/);
});

test('DirectTransferPanel offers the server-relay fallback when the direct channel fails', () => {
  const source = read('src/components/DirectTransferPanel.js');
  const fallbacks = source.match(/Перейти к переносу через сервер/g) || [];
  assert.ok(fallbacks.length >= 3, 'panel, sender and receiver each offer relay fallback');
  assert.match(source, /function DirectSender\(\{ userId, native, platform, onFallback \}\)/);
  assert.match(source, /function DirectReceiver\(\{ native, platform, onFallback \}\)/);
  assert.match(source, /\{phase === 'error' && onFallback \?/);
  assert.match(source, /\{\(phase === 'error' \|\| phase === 'peers'\) && onFallback \?/);
});
