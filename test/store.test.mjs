import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Store } from '../src/store.mjs';

async function fixture(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agentdesk-store-'));
  const file = path.join(root, 'state.sqlite');
  let store = new Store(file);
  t.after(async () => { store.close(); await rm(root, { recursive: true, force: true }); });
  const reopen = () => { store.close(); store = new Store(file); return store; };
  store.addThread({ id: 'thread', workspace: root, model: 'test-model' });
  return { root, file, get store() { return store; }, reopen };
}

test('tool ledger survives restart and blocks both completed and uncertain duplicate effects', async t => {
  const f = await fixture(t);
  assert.equal(f.store.claimTool('thread', 'call-done', 'write_file'), true);
  f.store.finishTool('thread', 'call-done', JSON.stringify('exact prior output'));
  assert.equal(f.store.claimTool('thread', 'call-unknown', 'send_message'), true);
  f.reopen();
  assert.equal(f.store.claimTool('thread', 'call-done', 'write_file'), false);
  assert.equal(f.store.claimTool('thread', 'call-unknown', 'send_message'), false);
  assert.equal(JSON.parse(f.store.tool('thread', 'call-done').output), 'exact prior output');
  assert.notEqual(f.store.tool('thread', 'call-unknown').status, 'completed');
  assert.equal(f.store.tool('thread', 'call-unknown').output, null);
});

test('restart preserves context and marks an unfinished turn interrupted without replaying schedules', async t => {
  const f = await fixture(t);
  const context = [
    { role: 'user', content: 'keep this task' },
    { type: 'function_call', call_id: 'call', name: 'write_file', arguments: '{"path":"test"}' },
    { type: 'function_call_output', call_id: 'call', output: 'saved result' },
  ];
  f.store.appendContext('thread', context);
  f.store.updateThread('thread', { busy: true, status: 'running', turnId: 'turn' });
  f.store.addMessage({ id: 'partial', threadId: 'thread', role: 'assistant', content: 'partial but retained', status: 'running', turnId: 'turn' });
  const due = new Date(Date.now() - 60_000).toISOString();
  const schedule = f.store.addSchedule({ threadId: 'thread', prompt: 'perform once', nextRunAt: due });
  assert.equal(f.store.claimSchedule(schedule.id, due), true);
  f.reopen();
  assert.deepEqual(f.store.context('thread'), context);
  assert.equal(f.store.thread('thread').busy, false);
  assert.equal(f.store.thread('thread').status, 'interrupted');
  assert.equal(f.store.message('partial').content, 'partial but retained');
  assert.equal(f.store.message('partial').status, 'interrupted');
  assert.equal(f.store.schedule(schedule.id).enabled, false);
  assert.equal(f.store.schedule(schedule.id).status, 'interrupted');
  assert.equal(f.store.claimSchedule(schedule.id, due), false);
});

test('compaction changes active context atomically while retaining archived items', async t => {
  const f = await fixture(t);
  const old = [
    { role: 'user', content: 'old task' },
    { type: 'function_call', call_id: 'c1', name: 'write_file', arguments: '{}' },
    { type: 'function_call_output', call_id: 'c1', output: 'old durable result' },
    { role: 'user', content: 'recent task' },
    { type: 'function_call', call_id: 'c2', name: 'read_file', arguments: '{}' },
    { type: 'function_call_output', call_id: 'c2', output: 'recent result' },
  ];
  f.store.appendContext('thread', old);
  const summary = { role: 'user', content: 'prior summary' };
  f.store.compactContext('thread', summary, 3);
  assert.deepEqual(f.store.context('thread'), [summary, ...old.slice(-3)]);
  const archive = f.store.db.prepare('SELECT item FROM context_items WHERE active=0 ORDER BY seq').all().map(row => JSON.parse(row.item));
  assert.deepEqual(archive, old);
  f.reopen();
  assert.deepEqual(f.store.context('thread'), [summary, ...old.slice(-3)]);
});

test('context append rollback prevents a partially saved assistant/tool result batch', async t => {
  const f = await fixture(t);
  const before = [{ role: 'user', content: 'existing' }];
  f.store.appendContext('thread', before);
  const cyclic = {}; cyclic.self = cyclic;
  assert.throws(() => f.store.appendContext('thread', [{ role: 'assistant', content: 'must roll back' }, cyclic]));
  assert.deepEqual(f.store.context('thread'), before);
});

test('schedule occurrences are durably claimed once and delayed periodic runs skip catch-up replay', async t => {
  const f = await fixture(t);
  const due = new Date(Date.now() - 60 * 60_000).toISOString();
  const schedule = f.store.addSchedule({ threadId: 'thread', prompt: 'periodic task', nextRunAt: due, intervalMinutes: 5 });
  assert.equal(f.store.claimSchedule(schedule.id, due), true);
  assert.equal(f.store.claimSchedule(schedule.id, due), false);
  f.store.setScheduleTurn(schedule.id, due, 'turn');
  f.store.completeSchedule(schedule.id, due, 'completed');
  const next = f.store.schedule(schedule.id);
  assert.equal(next.enabled, true);
  assert.equal(next.status, 'waiting');
  assert.ok(Date.parse(next.nextRunAt) > Date.now());
  assert.ok(Date.parse(next.nextRunAt) <= Date.now() + 5 * 60_000);
  f.reopen();
  assert.equal(f.store.claimSchedule(schedule.id, due), false);
  assert.equal(f.store.schedule(schedule.id).nextRunAt, next.nextRunAt);
});

test('resuming a failed periodic schedule advances past the claimed occurrence instead of staying stuck', async t => {
  const f = await fixture(t);
  const due = new Date(Date.now() - 60 * 60_000).toISOString();
  const schedule = f.store.addSchedule({ threadId: 'thread', prompt: 'periodic task', nextRunAt: due, intervalMinutes: 5 });
  f.store.claimSchedule(schedule.id, due);
  f.store.completeSchedule(schedule.id, due, 'failed', 'unknown effect; paused');
  assert.equal(f.store.schedule(schedule.id).enabled, false);
  f.store.enableSchedule(schedule.id, true);
  const resumed = f.store.schedule(schedule.id);
  assert.equal(resumed.enabled, true);
  assert.equal(resumed.status, 'waiting');
  assert.ok(Date.parse(resumed.nextRunAt) > Date.now(), 'resume must select a future occurrence, not the already claimed failed one');
  assert.notEqual(resumed.nextRunAt, due);
  assert.equal(f.store.claimSchedule(schedule.id, due), false, 'the old effect must not replay');
});

test('history updates replace changed records without duplicate imports and stay scoped to the source', async t => {
  const f = await fixture(t);
  f.store.addThread({ id: 'imported', workspace: f.root, model: 'test', sourceId: 'source-a' });
  f.store.addThread({ id: 'other', workspace: f.root, model: 'test', sourceId: 'source-b' });
  const record = { step_index: 1, role: 'user', type: 'USER_INPUT', content: '100%_ literal shared keyword', toolSummary: [], truncated: true, raw: '{"secretRaw":"not returned"}', recordHash: 'hash-1' };
  assert.equal(f.store.importRecords({ sourceId: 'source-a', records: [record] }), 1);
  assert.equal(f.store.importRecords({ sourceId: 'source-a', records: [record] }), 0);
  assert.equal(f.store.importRecords({ sourceId: 'source-a', records: [{ ...record, content: '100%_ literal shared keyword revised', recordHash: 'hash-2' }] }), 1);
  f.store.importRecords({ sourceId: 'source-b', records: [{ ...record, content: 'other source shared keyword' }] });
  const found = f.store.searchHistory('imported', '100%_', 10);
  assert.equal(found.total, 1);
  assert.match(found.results[0].content, /revised/);
  assert.equal(found.results[0].truncated, true);
  assert.doesNotMatch(JSON.stringify(found), /secretRaw|other source/);
  assert.equal(f.store.searchHistory('thread', 'shared keyword', 10).total, 0);
  assert.equal(f.store.readHistory('imported', 0, 10).records.length, 1);
});

test('task ownership and turn completion do not overwrite a different conversation', async t => {
  const f = await fixture(t);
  f.store.addThread({ id: 'other', workspace: f.root, model: 'test' });
  f.store.upsertTask('thread', { id: 'task', title: 'original task' });
  assert.throws(() => f.store.upsertTask('other', { id: 'task', title: 'wrong owner' }));
  assert.equal(f.store.tasks('thread')[0].title, 'original task');
  f.store.addMessage({ id: 'one', threadId: 'thread', role: 'assistant', status: 'running', turnId: 'turn-1' });
  f.store.addMessage({ id: 'two', threadId: 'other', role: 'assistant', status: 'running', turnId: 'turn-2' });
  f.store.finishTurn('thread', 'turn-1', 'failed');
  assert.equal(f.store.message('one').status, 'failed');
  assert.equal(f.store.message('two').status, 'running');
});
