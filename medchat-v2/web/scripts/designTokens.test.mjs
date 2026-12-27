import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const css = readFileSync(join(root, 'src/styles.css'), 'utf8');

const block = (selector) => {
  const start = css.indexOf(selector);
  assert.ok(start >= 0, selector + ' block exists');
  const open = css.indexOf('{', start);
  const close = css.indexOf('}', open);
  const body = css.slice(open + 1, close);
  const tokens = {};
  for (const match of body.matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
    tokens[match[1]] = match[2].trim();
  }
  return tokens;
};

const light = block(':root {');
const dark = block(':root[data-theme="dark"] {');

const hexToRgb = (hex) => {
  const value = hex.replace('#', '');
  const full = value.length === 3 ? value.split('').map((c) => c + c).join('') : value;
  return [0, 2, 4].map((i) => parseInt(full.slice(i, i + 2), 16) / 255);
};

const luminance = (hex) => {
  const [r, g, b] = hexToRgb(hex).map((c) => (
    c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4
  ));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
};

const contrast = (a, b) => {
  const la = luminance(a);
  const lb = luminance(b);
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
};

const colorTokens = [
  '--bg', '--surface', '--surface-soft', '--text', '--text-secondary', '--text-muted',
  '--border', '--primary', '--primary-fill', '--on-primary', '--error', '--danger-bg',
  '--success', '--success-bg',
];
const sharedTokens = [
  '--radius', '--radius-sm', '--shadow-card', '--shadow-lift',
  '--focus-ring', '--dur-feedback', '--dur-state', '--dur-scene', '--ease-out', '--ease-in',
  '--font-display', '--font-text',
];

const textPairs = [
  ['--text', '--bg'],
  ['--text', '--surface'],
  ['--text-secondary', '--surface'],
  ['--text-muted', '--surface'],
  ['--primary', '--bg'],
  ['--on-primary', '--primary-fill'],
  ['--error', '--danger-bg'],
  ['--success', '--success-bg'],
];

test('design tokens exist in light and dark themes', () => {
  for (const token of [...colorTokens, ...sharedTokens]) {
    assert.ok(light[token], 'light token ' + token);
  }
  for (const token of colorTokens) {
    assert.ok(dark[token], 'dark token ' + token);
  }
});

test('text contrast is at least 4.5:1 in both themes', () => {
  for (const [themeName, tokens] of [['light', light], ['dark', dark]]) {
    for (const [fg, bg] of textPairs) {
      const ratio = contrast(tokens[fg], tokens[bg]);
      assert.ok(
        ratio >= 4.5,
        `${themeName} ${fg} on ${bg} contrast ${ratio.toFixed(2)} is below 4.5`
      );
    }
  }
});

test('CSS rules use only tokens, not raw colors', () => {
  const withoutTokenBlocks = css
    .replace(/:root\[data-theme="dark"\]\s*\{[^}]*\}/g, '')
    .replace(/:root\s*\{[^}]*\}/g, '');
  const offenders = [];
  withoutTokenBlocks.split('\n').forEach((line, index) => {
    if (/#[0-9a-fA-F]{3,8}\b/.test(line) || /\brgba?\(/.test(line)) {
      offenders.push(`${index + 1}: ${line.trim()}`);
    }
  });
  assert.deepEqual(offenders, [], 'raw colors found outside :root token blocks');
});

test('web components carry no hardcoded hex or rgb colors', () => {
  const files = readdirSync(join(root, 'src'), { recursive: true })
    .filter((name) => /\.(jsx?|mjs)$/.test(name) && !name.endsWith('styles.css'));
  const offenders = [];
  for (const name of files) {
    const source = readFileSync(join(root, 'src', name), 'utf8');
    if (/#[0-9a-fA-F]{3,8}\b/.test(source) || /\brgba?\(/.test(source)) {
      offenders.push(name);
    }
  }
  assert.deepEqual(offenders, []);
});

test('reduced motion and mobile touch targets are declared', () => {
  assert.ok(css.includes('prefers-reduced-motion: reduce'));
  assert.ok(css.includes('.loader-static-ball'));
  assert.match(css, /\.btn\s*\{[^}]*min-height:\s*(4[4-9]|[5-9]\d)px/);
  assert.match(css, /\.btn-small\s*\{[^}]*min-height:\s*(4[4-9]|[5-9]\d)px/);
  assert.doesNotMatch(css, /\.guest-back-button\s*\{[^}]*min-height:\s*(?:[0-3]\d)px/);
});

test('index.html has no external font or script dependencies', () => {
  const html = readFileSync(join(root, 'index.html'), 'utf8');
  assert.doesNotMatch(html, /<script[^>]+src=["']https?:/i);
  assert.doesNotMatch(html, /<link[^>]+href=["']https?:/i);
  assert.match(html, /name="viewport"/);
  assert.match(html, /rel="manifest"/);
});
