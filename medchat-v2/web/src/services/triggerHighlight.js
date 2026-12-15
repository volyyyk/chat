/**
 * Локальная подсветка триггеров (спецификация §7.1).
 *
 * Словари встроены в клиент: текст сообщения никогда не уходит на сервер за
 * определением триггеров. Поддержаны русские словоформы; совпадение только по
 * целому слову, поэтому «большой» не подсвечивается как «боль».
 *
 * Это инструмент визуальной ориентации, а не диагностика, поэтому категории
 * ровно три и сформулированы словами владельца продукта.
 */

export const TRIGGER_CATEGORIES = {
  symptom: { label: 'Симптомы и ухудшение', color: 'pale-red' },
  improvement: { label: 'Улучшение', color: 'pale-green' },
  question: { label: 'Вопросы', color: 'pale-blue' },
};

const PATTERNS = [
  ['symptom', /больн(?!ич|иц)\p{L}*|бол(?:езн\p{L}*|е\p{L}*|ью|ь|ит|и|я\p{L}*)|хуж\p{L}*|плох\p{L}*|рвот\p{L}*|колик\p{L}*|упад\p{L}*/iu],
  ['improvement', /легч\p{L}*|полегчал\p{L}*|улучш\p{L}*|свободн\p{L}*/iu],
  ['question', /вопрос\p{L}*|интересн\p{L}*|подскаж\p{L}*/iu],
];

const WORD_START = /[^\p{L}\p{N}]/u;
const LETTER = /[\p{L}\p{N}]/u;

function matchAt(text, index) {
  // Слово начинается здесь только с начала строки или после не-буквы.
  if (index > 0 && !WORD_START.test(text[index - 1])) return null;
  for (const [category, pattern] of PATTERNS) {
    const sticky = new RegExp(pattern.source, pattern.flags.replace('g', '') + 'y');
    sticky.lastIndex = index;
    const match = sticky.exec(text);
    if (!match) continue;
    const end = index + match[0].length;
    // И слово должно закончиться здесь: иначе «большой» станет «боль».
    if (end < text.length && LETTER.test(text[end])) continue;
    return { category, end };
  }
  return null;
}

/**
 * Разбить текст на сегменты: обычный текст и подсвеченные слова с категорией.
 * Пустые сегменты не возвращаются; текст собирается обратно без потерь.
 */
export function highlightTriggers(text) {
  const source = typeof text === 'string' ? text : '';
  const segments = [];
  let plainStart = 0;
  let index = 0;

  while (index < source.length) {
    const found = matchAt(source, index);
    if (!found) {
      index += 1;
      continue;
    }
    if (index > plainStart) {
      segments.push({ text: source.slice(plainStart, index), category: null });
    }
    segments.push({ text: source.slice(index, found.end), category: found.category });
    index = found.end;
    plainStart = index;
  }

  if (plainStart < source.length) {
    segments.push({ text: source.slice(plainStart), category: null });
  }
  return segments;
}

/** Есть ли в тексте хотя бы один триггер. */
export function hasTriggers(text) {
  return highlightTriggers(text).some((segment) => segment.category);
}
