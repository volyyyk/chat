#!/usr/bin/env node
// Датчик ночной смены: сколько осталось до дедлайна (по умолчанию 06:00).
// Использование: node scripts/night-clock.mjs [HH:MM]
const deadline = (process.argv[2] || '06:00').match(/^(\d{1,2}):(\d{2})$/);
if (!deadline) {
  console.error('usage: node scripts/night-clock.mjs [HH:MM]');
  process.exit(2);
}

const now = new Date();
const end = new Date(now);
end.setHours(Number(deadline[1]), Number(deadline[2]), 0, 0);
if (end <= now) end.setDate(end.getDate() + 1);

const left = end - now;
const h = Math.floor(left / 3600000);
const m = Math.floor((left % 3600000) / 60000);
const pad = (n) => String(n).padStart(2, '0');
const clock = `${pad(now.getHours())}:${pad(now.getMinutes())}`;
const hardStop = left <= 0;

console.log(`${clock} — до ${deadline[1].padStart(2, '0')}:${deadline[2]} осталось ${h}ч ${pad(m)}м`);
process.exit(hardStop ? 1 : 0);
