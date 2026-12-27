import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(new URL('../package.json', import.meta.url));
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { MemoryRouter, Routes, Route } = require('react-router-dom');

test('ChatPage renders without temporal dead zone errors', async () => {
  const server = await createServer({
    root: ROOT,
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent',
  });
  try {
    const { AuthProvider } = await server.ssrLoadModule('/src/context/AuthContext.jsx');
    const ChatPage = (await server.ssrLoadModule('/src/pages/ChatPage.jsx')).default;
    const html = renderToStaticMarkup(
      React.createElement(
        AuthProvider,
        null,
        React.createElement(
          MemoryRouter,
          { initialEntries: ['/chats/c1'] },
          React.createElement(
            Routes,
            null,
            React.createElement(Route, {
              path: '/chats/:chatId',
              element: React.createElement(ChatPage),
            })
          )
        )
      )
    );
    assert.ok(html.length > 0);
  } finally {
    await server.close();
  }
});
