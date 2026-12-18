import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { createServer } from 'vite';

const require = createRequire(new URL('../package.json', import.meta.url));
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { MemoryRouter } = require('react-router-dom');

const renderPage = async (componentPath, initialPath) => {
  const server = await createServer({
    root: new URL('..', import.meta.url).pathname,
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent',
  });
  try {
    const Page = (await server.ssrLoadModule(componentPath)).default;
    return renderToStaticMarkup(
      React.createElement(MemoryRouter, { initialEntries: [initialPath] }, React.createElement(Page)),
    );
  } finally {
    await server.close();
  }
};

test('AppointmentsPage renders heading and loading state without crashing', async () => {
  const html = await renderPage('/src/pages/AppointmentsPage.jsx', '/appointments');
  assert.ok(html.length > 0);
  assert.ok(html.includes('Записи к врачу'), 'missing heading');
  assert.ok(html.includes('Предстоящие') || html.includes('Загрузка'), 'no sections rendered');
});

test('BalancePage renders heading and loading state without crashing', async () => {
  const html = await renderPage('/src/pages/BalancePage.jsx', '/balance');
  assert.ok(html.length > 0);
  assert.ok(html.includes('Баланс и платежи'), 'missing heading');
  assert.ok(html.includes('Доступно') || html.includes('Загрузка'), 'no stat band rendered');
});
