/**
 * Локальная подсветка триггеров (спецификация §7.1) на телефоне.
 *
 * Словари встроены в приложение: текст сообщения не отправляется на сервер за
 * определением триггеров. Совпадение только по целому слову и с русскими
 * словоформами, поэтому «большой» не подсвечивается как «боль».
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
  if (index > 0 && !WORD_START.test(text[index - 1])) return null;
  for (const [category, pattern] of PATTERNS) {
    const sticky = new RegExp(pattern.source, pattern.flags.replace('g', '') + 'y');
    sticky.lastIndex = index;
    const match = sticky.exec(text);
    if (!match) continue;
    const end = index + match[0].length;
    if (end < text.length && LETTER.test(text[end])) continue;
    return { category, end };
  }
  return null;
}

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

export function hasTriggers(text) {
  return highlightTriggers(text).some((segment) => segment.category);
}
