import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const databaseSource = readFileSync(
  fileURLToPath(new URL('./database.js', import.meta.url)),
  'utf8',
);

function findMatching(source, start, opening, closing) {
  let depth = 0;
  let quote = null;
  let escaped = false;

  for (let index = start; index < source.length; index += 1) {
    const character = source[index];

    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (character === '\\') {
        escaped = true;
      } else if (character === quote) {
        quote = null;
      }
      continue;
    }

    if (character === "'" || character === '"' || character === '`') {
      quote = character;
    } else if (character === opening) {
      depth += 1;
    } else if (character === closing) {
      depth -= 1;
      if (depth === 0) return index;
    }
  }

  throw new Error(`Unclosed ${opening} in database service`);
}

function splitTopLevel(source) {
  const parts = [];
  let start = 0;
  const stack = [];
  let quote = null;
  let escaped = false;

  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];

    if (quote) {
      if (escaped) {
        escaped = false;
      } else if (character === '\\') {
        escaped = true;
      } else if (character === quote) {
        quote = null;
      }
      continue;
    }

    if (character === "'" || character === '"' || character === '`') {
      quote = character;
    } else if ('([{'.includes(character)) {
      stack.push(character);
    } else if (')]}'.includes(character)) {
      stack.pop();
    } else if (character === ',' && stack.length === 0) {
      parts.push(source.slice(start, index).trim());
      start = index + 1;
    }
  }

  const tail = source.slice(start).trim();
  if (tail) parts.push(tail);
  return parts;
}

function getExecuteSqlStatements(source) {
  const statements = [];
  let cursor = 0;

  while (true) {
    const callStart = source.indexOf('tx.executeSql(', cursor);
    if (callStart === -1) break;

    const open = callStart + 'tx.executeSql'.length;
    const close = findMatching(source, open, '(', ')');
    const args = splitTopLevel(source.slice(open + 1, close));
    const sqlArgument = args[0] ?? '';

    if (sqlArgument.startsWith('`') && sqlArgument.endsWith('`')) {
      const sql = sqlArgument.slice(1, -1);
      const paramsArgument = args[1] ?? '[]';
      const paramsOpen = paramsArgument.indexOf('[');

      if (paramsOpen !== -1) {
        const paramsClose = findMatching(paramsArgument, paramsOpen, '[', ']');
        const params = splitTopLevel(paramsArgument.slice(paramsOpen + 1, paramsClose));
        statements.push({
          sql: sql.replace(/\\s+/g, ' ').trim(),
          placeholders: (sql.match(/\\?/g) ?? []).length,
          parameters: params.length,
        });
      } else {
        statements.push({
          sql: sql.replace(/\\s+/g, ' ').trim(),
          placeholders: (sql.match(/\\?/g) ?? []).length,
          parameters: 0,
        });
      }
    }

    cursor = close + 1;
  }

  return statements;
}

test('mobile SQLite uses the supported Expo SDK 58 entry point', () => {
  assert.doesNotMatch(databaseSource, /expo-sqlite\\/legacy/);
  assert.match(databaseSource, /from ['"]expo-sqlite['"]/);
});

test('every parameterized SQLite statement binds exactly its placeholders', () => {
  const statements = getExecuteSqlStatements(databaseSource);

  assert.ok(statements.length > 0, 'expected to find SQLite statements');

  const mismatches = statements.filter(
    ({ placeholders, parameters }) => placeholders !== parameters,
  );

  assert.deepEqual(
    mismatches,
    [],
    mismatches.map(
      ({ sql, placeholders, parameters }) =>
        `${sql}: ${placeholders} placeholders, ${parameters} parameters`,
    ).join('\\n'),
  );
});
