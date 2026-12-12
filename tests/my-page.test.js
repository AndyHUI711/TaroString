import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const html = readFileSync(new URL('../public/my.html', import.meta.url), 'utf8');
const script = html.match(/<script>\s*([\s\S]*?)\s*<\/script>/)[1];

async function openPage(api) {
  const elements = new Map();
  const document = {
    getElementById(id) {
      if (!elements.has(id)) {
        elements.set(id, {
          hidden: true,
          dataset: {},
          listeners: {},
          addEventListener(type, handler) { this.listeners[type] = handler; },
        });
      }
      return elements.get(id);
    },
  };
  const location = { href: '' };
  runInNewContext(script, { document, location, window: {}, api, alert() {} });
  await new Promise((resolve) => setImmediate(resolve));
  return { elements, location };
}

test('my rackets loads and displays an empty account', async () => {
  const calls = [];
  const { elements } = await openPage(async (path) => {
    calls.push(path);
    return { ok: true, data: { email: 'user@example.com', rackets: [] } };
  });
  assert.deepEqual(calls, ['/api/my']);
  assert.equal(elements.get('loading').hidden, true);
  assert.equal(elements.get('empty-box').hidden, false);
  assert.equal(elements.get('stat-count').textContent, '0 支');
});

test('my rackets redirects logged-out users and displays request errors', async () => {
  const loggedOut = await openPage(async () => ({ status: 401 }));
  assert.equal(loggedOut.location.href, '/login?next=/my');

  const failed = await openPage(async () => { throw new Error('network error'); });
  assert.equal(failed.elements.get('loading').hidden, true);
  assert.equal(failed.elements.get('error-box').hidden, false);
});

test('saving a custom name reloads the racket list', async () => {
  const calls = [];
  const racket = { uuid: 'racket-1', racket_model: 'Model', main_model: 'String' };
  const { elements } = await openPage(async (path, options) => {
    calls.push({ path, options });
    if (path === '/api/my') return { ok: true, data: { email: 'user@example.com', rackets: [racket] } };
    return { ok: true, data: {} };
  });
  const button = { disabled: false };
  const form = {
    dataset: { nameForm: 'racket-1' },
    querySelector(selector) {
      return selector === 'input' ? { value: '  My racket  ' } : button;
    },
  };
  await elements.get('list').listeners.submit({
    target: { closest: () => form },
    preventDefault() {},
  });
  assert.equal(calls[1].path, '/api/rackets/racket-1/custom-name');
  assert.equal(calls[1].options.method, 'PUT');
  assert.equal(calls[1].options.body, JSON.stringify({ custom_name: 'My racket' }));
  assert.equal(calls[2].path, '/api/my');
  assert.equal(button.disabled, false);
  assert.equal(elements.get('list-card').hidden, false);
});
