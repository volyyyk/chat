import test from 'node:test';
import assert from 'node:assert/strict';

import { highlightTriggers, hasTriggers, TRIGGER_CATEGORIES } from '../src/services/triggerHighlight.js';

function highlighted(text) {
  return highlightTriggers(text).filter((segment) => segment.category !== null);
}

test('matches long wordforms before the short alternative: «больно» is one symptom segment', () => {
  const segments = highlighted('Мне больно');
  assert.equal(segments.length, 1);
  assert.equal(segments[0].text, 'больно');
  assert.equal(segments[0].category, 'symptom');
});

test('covers inflected pain wordforms: болит, болью, болезнь, болях, хуже', () => {
  for (const word of ['болит', 'болью', 'болезнь', 'болях', 'болят', 'болею', 'хуже']) {
    assert.equal(highlighted(word)[0]?.category, 'symptom', word);
  }
});

test('does not light up place words that merely share the stem', () => {
  for (const word of ['большой', 'болото', 'больница', 'больничный', 'болтает', 'проболел']) {
    assert.equal(hasTriggers(word), false, word);
  }
});

test('requires a whole word: «боль» inside «заболел» is not a symptom', () => {
  assert.equal(hasTriggers('заболел'), false);
});

test('matches common Russian wordforms of each category', () => {
  assert.equal(highlighted('стало хуже')[0]?.category, 'symptom');
  assert.equal(highlighted('стало легче')[0]?.category, 'improvement');
  assert.equal(highlighted('Подскажите, пожалуйста')[0]?.category, 'question');
  assert.equal(highlighted('есть вопрос')[0]?.category, 'question');
});

test('respects word boundaries with punctuation and adjacent lines', () => {
  const segments = highlighted('Боль, рвота;\nлегчает');
  assert.deepEqual(segments.map((s) => s.category), ['symptom', 'symptom', 'improvement']);
});

test('rebuilds the original text without loss', () => {
  const source = 'Мне больно, но легче. Большой вопрос — есть ли улучшение?';
  const rebuilt = highlightTriggers(source).map((s) => s.text).join('');
  assert.equal(rebuilt, source);
});

test('exposes exactly the three owner-worded categories', () => {
  assert.deepEqual(Object.keys(TRIGGER_CATEGORIES), ['symptom', 'improvement', 'question']);
});

test('non-string and empty input produce no segments', () => {
  assert.deepEqual(highlightTriggers(''), []);
  assert.deepEqual(highlightTriggers(null), []);
  assert.equal(hasTriggers(undefined), false);
});
