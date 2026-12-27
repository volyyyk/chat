import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const require = createRequire(new URL('../package.json', import.meta.url));
const React = require('react');
const { renderToStaticMarkup } = require('react-dom/server');
const { MemoryRouter } = require('react-router-dom');

const renderPage = async (componentPath, initialPath) => {
  const server = await createServer({
    root: ROOT,
    server: { middlewareMode: true },
    appType: 'custom',
    logLevel: 'silent',
  });
  try {
    const Page = (await server.ssrLoadModule(componentPath)).default;
    const { AuthProvider } = await server.ssrLoadModule('/src/context/AuthContext.jsx');
    return renderToStaticMarkup(
      React.createElement(
        AuthProvider,
        null,
        React.createElement(MemoryRouter, { initialEntries: [initialPath] }, React.createElement(Page)),
      ),
    );
  } finally {
    await server.close();
  }
};

test('AiToolsPage renders transcription and prescription draft tools', async () => {
  const html = await renderPage('/src/pages/AiToolsPage.jsx', '/ai-tools');
  assert.ok(html.includes('ИИ-инструменты'));
  assert.ok(html.includes('Расшифровка голосового сообщения'));
  assert.ok(html.includes('Черновик рецепта и МКБ'));
});

test('VitalsPage renders manual entry and wearable import', async () => {
  const html = await renderPage('/src/pages/VitalsPage.jsx', '/vitals');
  assert.ok(html.includes('Показатели здоровья'));
  assert.ok(html.includes('Добавить показатель'));
  assert.ok(html.includes('Импорт с носимого устройства'));
});

test('WaitingRoomPage renders queue information', async () => {
  const html = await renderPage('/src/pages/WaitingRoomPage.jsx', '/waiting-room');
  assert.ok(html.includes('Виртуальная приёмная'));
  assert.ok(html.includes('103') && html.includes('112'));
});

test('InsurancePage renders claims heading', async () => {
  const html = await renderPage('/src/pages/InsurancePage.jsx', '/insurance');
  assert.ok(html.includes('Страховые обращения'));
});

test('aiClient builds valid chat summary payload with consent', async () => {
  const { buildSummaryPayload, buildDraftPayload } = await import('../src/services/aiClient.js').catch(async () => {
    const server = await createServer({
      root: ROOT,
      server: { middlewareMode: true },
      appType: 'custom',
      logLevel: 'silent',
    });
    try {
      return await server.ssrLoadModule('/src/services/aiClient.js');
    } finally {
      await server.close();
    }
  });
  const payload = buildSummaryPayload({
    chatId: 'chat-1',
    consent: true,
    messages: [
      { sender: 'patient', text: '  Болит   горло 3 дня  ' },
      { sender: 'doctor', text: '' },
      { sender: 'unknown-sender', text: 'Температура 38.5' },
    ],
  });
  assert.equal(payload.consent, true);
  assert.equal(payload.locale, 'ru');
  assert.equal(payload.chatId, 'chat-1');
  assert.deepEqual(payload.messages, [
    { role: 'patient', text: 'Болит горло 3 дня' },
    { role: 'patient', text: 'Температура 38.5' },
  ]);
  assert.deepEqual(buildDraftPayload({ text: '  жалобы  ' }), { text: 'жалобы' });
  assert.deepEqual(buildDraftPayload({ text: '' }), {});
});
