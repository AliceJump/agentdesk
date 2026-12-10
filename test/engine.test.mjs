import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.mjs';
import { Engine } from '../src/engine.mjs';

const response = text => ({ status: 'completed', output: [{ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] }], usage: { input_tokens: 10, output_tokens: 2 } });
async function fixture(t, { respond = async () => response('done'), poll = async () => ({ events: [] }) } = {}) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agentdesk-engine-'));
  const store = new Store(path.join(root, 'state.sqlite'));
  store.addThread({ id: 'thread', workspace: root, model: 'test-model' });
  const api = { models: async () => [{ id: 'test-model', name: 'Test' }], respond };
  const mcp = { status: [], listTools: () => [{ server: 'mock', originalName: 'poll', name: 'poll', annotations: { readOnlyHint: true } }], serverTool: poll, close: async () => {} };
  const engine = new Engine({ store, api, mcp, dataDir: root, settings: { workspace: root, model: 'test-model', contextChars: 220_000 } });
  t.after(async () => { await engine.close(); store.close(); await rm(root, { recursive: true, force: true }); });
  return { root, store, api, mcp, engine };
}
async function idle(engine) { await Promise.all([...engine.running.values()].map(run => run.promise)); }

test('large events are split into durable turns and duplicate polls cannot repeat them', async t => {
  const calls = [];
  const events = [{ id: 'a', content: 'a'.repeat(55_000) }, { id: 'b', content: 'b'.repeat(55_000) }];
  const f = await fixture(t, { respond: async request => { calls.push(request); return response('processed'); }, poll: async () => ({ structuredContent: { events } }) });
  const created = f.engine.manageWatcher('thread', { action: 'create', server: 'mock', tool: 'poll', prompt: 'Handle the supplied events.', result_path: 'events', id_path: 'id' });
  const watcher = () => f.engine.watchers().find(w => w.id === created.id);
  await f.engine.pollWatcher(watcher()); await idle(f.engine);
  const first = f.store.db.prepare('SELECT handled_at FROM events ORDER BY id').all();
  assert.equal(first.filter(row => row.handled_at).length, 1);
  assert.equal(first.filter(row => row.handled_at === null).length, 1);
  await f.engine.pollWatcher(watcher()); await idle(f.engine);
  await f.engine.pollWatcher(watcher()); await idle(f.engine);
  assert.equal(calls.length, 2);
  const users = f.store.messages('thread').filter(m => m.role === 'user');
  assert.equal(users.length, 2);
  assert.ok(users.every(m => m.content.length < 100_000));
  const rows = f.store.db.prepare('SELECT handled_at FROM events').all();
  assert.ok(rows.every(row => /^turn:/.test(row.handled_at)));
  assert.equal(new Set(rows.map(row => row.handled_at)).size, 2);
});

test('failed trigger persistence rolls back both the event claim and thread state', async t => {
  const f = await fixture(t);
  f.store.db.prepare('INSERT INTO events VALUES (?,?,?,?,NULL)').run('event', 'watcher', '{"id":"event"}', new Date().toISOString());
  const original = f.store.addMessage;
  f.store.addMessage = () => { throw new Error('simulated persistence failure'); };
  await assert.rejects(f.engine.send('thread', 'event task', { trigger: 'event', eventIds: ['event'] }), /persistence failure/);
  f.store.addMessage = original;
  assert.equal(f.store.thread('thread').busy, false);
  assert.deepEqual(f.store.context('thread'), []);
  assert.equal(f.store.db.prepare('SELECT handled_at FROM events WHERE id=?').get('event').handled_at, null);
  assert.equal(f.engine.running.size, 0);
  await f.engine.send('thread', 'event task', { trigger: 'event', eventIds: ['event'], wait: true });
  assert.match(f.store.db.prepare('SELECT handled_at FROM events WHERE id=?').get('event').handled_at, /^turn:/);
});

test('a long single user turn compacts only at complete tool boundaries', async t => {
  const compactions = [];
  const f = await fixture(t, { respond: async request => { compactions.push(request); return response('Durable summary: five reads completed.'); } });
  const original = [{ role: 'user', content: 'Long task without another user turn.' }];
  for (let i = 0; i < 5; i += 1) original.push(
    { type: 'function_call', call_id: `c${i}`, name: 'read_file', arguments: '{}' },
    { type: 'function_call_output', call_id: `c${i}`, output: `result ${i} ` + 'x'.repeat(70_000) },
  );
  f.store.appendContext('thread', original);
  await f.engine.maybeCompact('thread');
  assert.equal(compactions.length, 1);
  assert.deepEqual(compactions[0].tools, []);
  const assertPairs = context => {
    const pending = new Set();
    for (const item of context) {
      if (item.type === 'function_call') pending.add(item.call_id);
      if (item.type === 'function_call_output') { assert.ok(pending.has(item.call_id), `orphan result ${item.call_id}`); pending.delete(item.call_id); }
    }
    assert.equal(pending.size, 0);
  };
  assertPairs(compactions[0].input);
  assertPairs(f.store.context('thread'));
  assert.ok(JSON.stringify(f.store.context('thread')).length < 220_000);
  assert.equal(f.store.db.prepare('SELECT count(*) AS n FROM context_items WHERE active=0').get().n, original.length);
});

test('failed compaction retains every original active context item', async t => {
  const f = await fixture(t, { respond: async () => { throw new Error('upstream unavailable'); } });
  const original = [
    { role: 'user', content: 'older' + 'x'.repeat(180_000) },
    { role: 'assistant', content: 'old result' + 'x'.repeat(80_000) },
    { role: 'user', content: 'recent' },
  ];
  f.store.appendContext('thread', original);
  await assert.rejects(f.engine.maybeCompact('thread'), /upstream unavailable/);
  assert.deepEqual(f.store.context('thread'), original);
});

test('a fast scheduled turn is linked before completion and cannot stay running forever', async t => {
  let requests = 0;
  const f = await fixture(t, { respond: async () => { requests += 1; return response('finished'); } });
  const schedule = f.engine.createSchedule({ threadId: 'thread', prompt: 'One task.', nextRunAt: new Date(Date.now() - 1000).toISOString() });
  await f.engine.tick(); await idle(f.engine);
  assert.equal(f.store.schedule(schedule.id).status, 'completed');
  assert.equal(f.store.schedule(schedule.id).enabled, false);
  const run = f.store.db.prepare('SELECT * FROM schedule_runs WHERE schedule_id=?').get(schedule.id);
  assert.equal(run.status, 'completed');
  assert.ok(run.turn_id);
  await f.engine.tick(); await idle(f.engine);
  assert.equal(requests, 1);
});

test('a missing configured event identity cannot silently collapse different notifications', async t => {
  const f = await fixture(t, { poll: async () => ({ structuredContent: { events: [{ text: 'first' }, { text: 'second' }] } }) });
  const created = f.engine.manageWatcher('thread', { action: 'create', server: 'mock', tool: 'poll', prompt: 'Read events.', result_path: 'events', id_path: 'missing_id' });
  await f.engine.pollWatcher(f.engine.watchers().find(w => w.id === created.id)); await idle(f.engine);
  const watcher = f.engine.watchers().find(w => w.id === created.id);
  const count = f.store.db.prepare('SELECT count(*) AS n FROM events').get().n;
  assert.ok(watcher.enabled === false || count === 2, 'missing IDs must pause visibly or use distinct content hashes');
});
