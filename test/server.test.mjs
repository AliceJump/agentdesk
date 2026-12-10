import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createApp } from '../src/server.mjs';

function fakeMcp() { return Object.assign(new EventEmitter(), { status: [{ name: 'mock', status: 'ready', toolsCount: 0 }], listTools: () => [], start: async () => {}, close: async () => {} }); }
function fakeApi() { return { models: async () => [{ id: 'test-model', name: 'Test' }], respond: async () => ({ status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'saved answer' }] }] }) }; }
async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agentdesk-server-'));
  let app = await createApp({ dataDir: root, port: 0, api: fakeApi(), mcp: fakeMcp(), defaults: { model: 'test-model' }, startEngine: false });
  t.after(async () => { await app.close(); await rm(root, { recursive: true, force: true }); });
  const auth = async () => {
    const response = await fetch(`${app.url}/`); await response.arrayBuffer();
    return response.headers.get('set-cookie').split(';')[0];
  };
  return { root, get app() { return app; }, auth, restart: async () => { await app.close(); app = await createApp({ dataDir: root, port: 0, api: fakeApi(), mcp: fakeMcp(), defaults: { model: 'test-model' }, startEngine: false }); } };
}
async function jsonRequest(f, cookie, route, { method = 'GET', body, headers = {} } = {}) {
  const response = await fetch(`${f.app.url}${route}`, { method, headers: { cookie, 'x-agentdesk': '1', ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: response.status, value: await response.json(), headers: response.headers };
}
function rawRequest(app, target, headers = {}) {
  return new Promise((resolve, reject) => {
    const request = http.request({ hostname: '127.0.0.1', port: app.address.port, path: target, method: 'GET', headers }, response => {
      let body = ''; response.on('data', data => { body += data; }); response.on('end', () => resolve({ status: response.statusCode, body }));
    });
    request.on('error', reject); request.end();
  });
}

test('local API requires its session and request marker and rejects cross-origin callers', async t => {
  const f = await fixture(t);
  assert.equal((await fetch(`${f.app.url}/api/state`)).status, 401);
  const cookie = await f.auth();
  assert.equal((await fetch(`${f.app.url}/api/state`, { headers: { cookie } })).status, 403);
  const authorized = await jsonRequest(f, cookie, '/api/state');
  assert.equal(authorized.status, 200);
  assert.equal(authorized.value.settings.model, 'test-model');
  assert.match(authorized.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  for (const headers of [{ origin: 'https://unrelated.example' }, { 'sec-fetch-site': 'cross-site' }]) {
    assert.equal((await jsonRequest(f, cookie, '/api/state', { headers })).status, 403, JSON.stringify(headers));
  }
  // fetch may synthesize its own Host header, so use a literal HTTP request.
  assert.equal((await rawRequest(f.app, '/api/state', { host: 'attacker.example', cookie, 'x-agentdesk': '1' })).status, 403);
});

test('malformed authentication and request targets cannot terminate the local server', async t => {
  const f = await fixture(t);
  const malformedCookie = await rawRequest(f.app, '/api/state', { cookie: `agentdesk_session=${'é'.repeat(64)}`, 'x-agentdesk': '1' });
  assert.equal(malformedCookie.status, 401);
  const malformedTarget = await rawRequest(f.app, 'http://[');
  assert.ok([400, 403].includes(malformedTarget.status));
  assert.equal((await fetch(`${f.app.url}/health`)).status, 200);
});

test('saved conversation resumes after restart while the old browser session is invalidated', async t => {
  const f = await fixture(t);
  const oldCookie = await f.auth();
  const created = await jsonRequest(f, oldCookie, '/api/threads', { method: 'POST', body: { title: 'Persistent conversation' } });
  assert.equal(created.status, 201);
  const id = created.value.thread.id;
  const sent = await jsonRequest(f, oldCookie, `/api/threads/${id}/message`, { method: 'POST', body: { text: 'keep this context' } });
  assert.equal(sent.status, 202);
  await Promise.all([...f.app.engine.running.values()].map(run => run.promise));
  const before = f.app.store.context(id);
  assert.equal(before[0].content[0].text, 'keep this context');
  await f.restart();
  assert.equal((await jsonRequest(f, oldCookie, '/api/state')).status, 401);
  const cookie = await f.auth();
  const detail = await jsonRequest(f, cookie, `/api/threads/${id}`);
  assert.equal(detail.status, 200);
  assert.ok(detail.value.messages.some(message => message.content === 'saved answer'));
  assert.deepEqual(f.app.store.context(id), before);
});

test('settings accept only supported values and do not persist injected credential fields', async t => {
  const f = await fixture(t);
  const cookie = await f.auth();
  const updated = await jsonRequest(f, cookie, '/api/settings', { method: 'POST', body: { workspace: f.root, model: 'test-model-2', apiKey: 'PRIVATE_TEST_KEY', mcpHeaders: { authorization: 'PRIVATE_MCP_KEY' } } });
  assert.equal(updated.status, 200);
  assert.equal(f.app.store.settings().model, 'test-model-2');
  assert.equal(f.app.store.settings().apiKey, undefined);
  assert.doesNotMatch(JSON.stringify(updated.value), /PRIVATE_TEST_KEY|PRIVATE_MCP_KEY/);
  const invalid = await jsonRequest(f, cookie, '/api/settings', { method: 'POST', body: { workspace: '../relative', model: 'test-model' } });
  assert.equal(invalid.status, 400);
  assert.equal(f.app.store.settings().model, 'test-model-2');
});

test('background reads cannot replace an explicit thread selection across restart', async t => {
  const f = await fixture(t);
  let cookie = await f.auth();
  const first = await f.app.engine.newThread({ title: 'Selected conversation' });
  const other = await f.app.engine.newThread({ title: 'Old browser tab' });
  const selected = await jsonRequest(f, cookie, `/api/threads/${first.id}/select`, { method: 'POST', body: {} });
  assert.equal(selected.status, 200);
  assert.equal(selected.value.activeThreadId, first.id);
  await Promise.all(Array.from({ length: 3 }, () => jsonRequest(f, cookie, `/api/threads/${other.id}`)));
  assert.equal((await jsonRequest(f, cookie, '/api/state')).value.activeThreadId, first.id);
  await f.restart();
  cookie = await f.auth();
  await jsonRequest(f, cookie, `/api/threads/${other.id}`);
  assert.equal((await jsonRequest(f, cookie, '/api/state')).value.activeThreadId, first.id);
  assert.equal((await jsonRequest(f, cookie, `/api/threads/${other.id}/select`, { method: 'POST', body: {} })).status, 200);
  assert.equal((await jsonRequest(f, cookie, '/api/state')).value.activeThreadId, other.id);
});

test('a second server on the same port cannot recover or change an active first instance', async t => {
  const f = await fixture(t);
  const thread = await f.app.engine.newThread({ title: 'in progress' });
  f.app.store.updateThread(thread.id, { busy: true, turnId: 'live-turn', status: 'running' });
  await assert.rejects(createApp({ dataDir: f.root, port: f.app.address.port, api: fakeApi(), mcp: fakeMcp(), startEngine: false }), error => error.code === 'EADDRINUSE');
  const live = f.app.store.thread(thread.id);
  assert.equal(live.busy, true); assert.equal(live.turnId, 'live-turn'); assert.equal(live.status, 'running');
});
