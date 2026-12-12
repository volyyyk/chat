'use strict';

const { parseDurationMs } = require('../src/utils/parseDuration');

describe('parseDurationMs', () => {
  test.each([
    ['250ms', 250],
    ['15s', 15_000],
    ['12m', 12 * 60_000],
    ['2h', 2 * 60 * 60_000],
    ['7d', 7 * 24 * 60 * 60_000],
    ['1w', 7 * 24 * 60 * 60_000],
  ])('parses %s', (value, expected) => {
    expect(parseDurationMs(value)).toBe(expected);
  });

  test.each([undefined, null, '', '0d', '-1d', '1.5h', '7', '12months', '366d', '1e3s'])(
    'rejects invalid duration %p',
    (value) => {
      expect(() => parseDurationMs(value)).toThrow();
    }
  );

  test('trims surrounding whitespace and ignores unit case', () => {
    expect(parseDurationMs(' 2H ')).toBe(2 * 60 * 60_000);
  });
});
