/**
 * Локальная подсветка триггеров на телефоне: тот же контракт, что web
 * triggerHighlight. Совпадение только по целому слову; регресс на порядок
 * альтернатив (длинная форма раньше короткой) и на «больницу/больничный».
 */
import { highlightTriggers, hasTriggers, TRIGGER_CATEGORIES } from './triggerHighlight';

function highlighted(text) {
  return highlightTriggers(text).filter((segment) => segment.category !== null);
}

describe('mobile triggerHighlight', () => {
  test('long wordform wins: «больно» is one symptom segment', () => {
    const segments = highlighted('Мне больно');
    expect(segments).toHaveLength(1);
    expect(segments[0]).toMatchObject({ text: 'больно', category: 'symptom' });
  });

  test('covers inflected pain wordforms that the old dictionary missed', () => {
    for (const word of ['болит', 'болью', 'болезнь', 'болях', 'болят', 'болею', 'хуже']) {
      expect(highlighted(word)[0]?.category).toBe('symptom');
    }
  });

  test('place words sharing the stem stay dark', () => {
    for (const word of ['большой', 'болото', 'больница', 'больничный', 'болтает', 'проболел']) {
      expect(hasTriggers(word)).toBe(false);
    }
  });

  test('whole-word matching across categories and punctuation', () => {
    expect(highlighted('легчает')[0]?.category).toBe('improvement');
    expect(highlighted('Подскажите,')[0]?.category,).toBe('question');
    expect(highlighted('Боль, рвота')).toHaveLength(2);
  });

  test('rebuilds the original text without loss', () => {
    const source = 'Мне больно, но легче. Большой вопрос — есть ли улучшение?';
    expect(highlightTriggers(source).map((s) => s.text).join('')).toBe(source);
  });

  test('exposes exactly three categories and tolerates empty input', () => {
    expect(Object.keys(TRIGGER_CATEGORIES)).toEqual(['symptom', 'improvement', 'question']);
    expect(highlightTriggers('')).toEqual([]);
    expect(hasTriggers(undefined)).toBe(false);
  });
});
