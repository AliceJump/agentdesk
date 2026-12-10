import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, appendFile, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createHash } from 'node:crypto';
import { enumerateAntigravity, inspectAntigravity, loadAntigravity } from '../src/importer.mjs';

const SOURCE = '11111111-2222-4333-8444-555555555555';
const OTHER = '22222222-3333-4444-8555-666666666666';

async function fixture(t, recordsOrText, id = SOURCE) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agentdesk-import-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const brainDir = path.join(root, 'brain');
  const logDir = path.join(brainDir, id, '.system_generated', 'logs');
  await mkdir(logDir, { recursive: true });
  const sourcePath = path.join(logDir, 'transcript.jsonl');
  const text = Array.isArray(recordsOrText) ? recordsOrText.map(record => JSON.stringify(record)).join('\n') + '\n' : recordsOrText;
  await writeFile(sourcePath, text);
  return { root, brainDir, sourcePath, conversationId: id };
}

function record(step_index, type, content, extra = {}) {
  return { step_index, type, content, created_at: '2026-11-12T09:00:00Z', ...extra };
}

test('imports canonical transcript without executing tools or injecting private thinking', async t => {
  const input = [
    record(1, 'USER_INPUT', '继续处理项目'),
    record(2, 'PLANNER_RESPONSE', '已读取项目。', {
      thinking: 'PRIVATE_REASONING_SENTINEL',
      tool_calls: [{ name: 'run_command', args: { command: 'DANGEROUS_OLD_COMMAND' } }],
    }),
    record(3, 'GENERIC', 'OLD_TOOL_RESULT_SENTINEL'),
    record(4, 'CHECKPOINT', '项目目录 D:\\work\\demo；下一步检查启动。', { truncated_fields: ['content'] }),
    record(5, 'USER_INPUT', [{ type: 'input_text', text: '现在先解释错误。' }]),
  ];
  const f = await fixture(t, input);
  const before = await readFile(f.sourcePath);
  const result = await loadAntigravity(f);
  assert.equal(result.sourceId, SOURCE);
  assert.equal(result.records.length, 5);
  assert.deepEqual(result.records.map(r => r.step_index), [1, 2, 3, 4, 5]);
  assert.equal(result.records[0].id, `${SOURCE}:1`);
  assert.deepEqual(result.records[1].toolSummary, ['run_command']);
  assert.equal(result.records[3].truncated, true);
  assert.equal(result.stats.truncatedRecords, 1);
  assert.equal(result.sourceHash, createHash('sha256').update(before).digest('hex'));
  assert.deepEqual(await readFile(f.sourcePath), before, 'the original is not modified');
  assert.equal(result.bootstrapItems.length, 1);
  assert.equal(result.bootstrapItems[0].role, 'user');
  const bootstrap = JSON.stringify(result.bootstrapItems);
  assert.match(bootstrap, /当前用户指令优先/);
  assert.match(bootstrap, /来源已截断/);
  assert.match(bootstrap, /现在先解释错误/);
  assert.doesNotMatch(bootstrap, /PRIVATE_REASONING_SENTINEL|DANGEROUS_OLD_COMMAND|OLD_TOOL_RESULT_SENTINEL/);
  assert.match(result.records[1].raw, /PRIVATE_REASONING_SENTINEL/);
  assert.equal(result.stats.incompleteTailLines, 0);
});

test('deduplicates by step and returns stable identities for repeated/incremental imports', async t => {
  const first = record(7, 'PLANNER_RESPONSE', '写入中');
  const completed = record(7, 'PLANNER_RESPONSE', '写入完成');
  const f = await fixture(t, [record(5, 'USER_INPUT', '开始'), first, completed, completed]);
  const a = await loadAntigravity(f);
  assert.equal(a.records.length, 2);
  assert.equal(a.records[1].content, '写入完成');
  assert.equal(a.stats.duplicateRecords, 2);
  assert.equal(a.stats.revisedRecords, 1);
  const repeat = await loadAntigravity(f);
  assert.equal(a.sourceHash, repeat.sourceHash);
  assert.deepEqual(a.records.map(r => [r.id, r.recordHash]), repeat.records.map(r => [r.id, r.recordHash]));
  await appendFile(f.sourcePath, `${JSON.stringify(record(8, 'USER_INPUT', '下一步'))}\n`);
  const b = await loadAntigravity(f);
  assert.notEqual(a.sourceHash, b.sourceHash);
  const index = new Map(a.records.map(r => [r.id, r]));
  for (const item of b.records) index.set(item.id, item);
  assert.equal(index.size, 3, 'upserting the second import does not duplicate history');
  assert.equal(b.stats.maxStepIndex, 8);
});

test('skips an incomplete tail but refuses silently corrupted complete lines', async t => {
  const valid = JSON.stringify(record(1, 'USER_INPUT', '你好'));
  const f = await fixture(t, `${valid}\n{"step_index":2,"content":"正在写`);
  const result = await loadAntigravity(f);
  assert.equal(result.records.length, 1);
  assert.equal(result.stats.incompleteTailLines, 1);
  assert.ok(result.stats.skippedTailBytes > 0);
  assert.match(result.stats.warnings[0], /增量导入/);
  await writeFile(f.sourcePath, `${valid}\nnot-json\n${valid}\n`);
  await assert.rejects(loadAntigravity(f), error => error.code === 'CORRUPT_TRANSCRIPT' && error.details.lineNumber === 2);
  await writeFile(f.sourcePath, `${valid}\nnot-json\n`);
  await assert.rejects(loadAntigravity(f), error => error.code === 'CORRUPT_TRANSCRIPT');
});

test('accepts valid EOF without newline, BOM, CRLF, and UTF-8 across stream chunks', async t => {
  const long = '你'.repeat(25_000);
  const one = record(0, 'USER_INPUT', long);
  const two = record(1, 'PLANNER_RESPONSE', '完成');
  const f = await fixture(t, `\uFEFF${JSON.stringify(one)}\r\n\r\n${JSON.stringify(two)}`);
  const result = await loadAntigravity(f);
  assert.equal(result.records[0].content, long);
  assert.equal(result.records[1].content, '完成');
  assert.equal(result.stats.blankLines, 1);
  assert.equal(result.stats.incompleteTailLines, 0);
  assert.ok(result.stats.bootstrapChars <= 36_000);
});

test('retains the latest checkpoint and recent conversation within strict context budget', async t => {
  const records = [record(1, 'CHECKPOINT', 'OLD_CHECKPOINT_SENTINEL')];
  for (let i = 2; i < 80; i += 1) records.push(record(i, i % 2 ? 'PLANNER_RESPONSE' : 'USER_INPUT', `历史 ${i} ` + '内容'.repeat(5000)));
  records.push(record(80, 'CHECKPOINT', 'LATEST_CHECKPOINT_SENTINEL ' + '摘要'.repeat(10_000)));
  records.push(record(81, 'USER_INPUT', 'LATEST_USER_SENTINEL ' + '目前状态'.repeat(5000)));
  const f = await fixture(t, records);
  const result = await loadAntigravity({ ...f, maxBootstrapChars: 5000 });
  const text = result.bootstrapItems[0].content[0].text;
  assert.ok(text.length <= 5000);
  assert.match(text, /LATEST_CHECKPOINT_SENTINEL/);
  assert.match(text, /LATEST_USER_SENTINEL/);
  assert.doesNotMatch(text, /OLD_CHECKPOINT_SENTINEL/);
  assert.ok(result.stats.bootstrapStepIndices.includes(80));
  assert.ok(result.stats.bootstrapStepIndices.includes(81));
  assert.equal(result.records.length, 81, 'context truncation does not truncate the local archive');
});

test('enforces byte, record, line, and option limits with content-free errors', async t => {
  const f = await fixture(t, [record(0, 'USER_INPUT', 'CONFIDENTIAL_TEXT '.repeat(50)), record(1, 'PLANNER_RESPONSE', 'ok')]);
  for (const [options, code] of [
    [{ maxBytes: 1 }, 'SOURCE_TOO_LARGE'],
    [{ maxRecords: 1 }, 'TOO_MANY_RECORDS'],
    [{ maxLineBytes: 128 }, 'LINE_TOO_LARGE'],
    [{ maxBytes: -1 }, 'INVALID_OPTION'],
    [{ maxBootstrapChars: 36_001 }, 'INVALID_OPTION'],
  ]) {
    await assert.rejects(loadAntigravity({ ...f, ...options }), error => {
      assert.equal(error.code, code);
      assert.doesNotMatch(JSON.stringify(error), /CONFIDENTIAL_TEXT/);
      return true;
    });
  }
});

test('does not accept invalid step IDs and does not leak malformed JSON', async t => {
  const f = await fixture(t, [{ type: 'USER_INPUT', content: 'secret' }]);
  await assert.rejects(loadAntigravity(f), error => error.code === 'INVALID_RECORD' && !error.message.includes('secret'));
  await writeFile(f.sourcePath, `${JSON.stringify(record(-1, 'USER_INPUT', 'secret'))}\n`);
  await assert.rejects(loadAntigravity(f), error => error.code === 'INVALID_RECORD');
  await writeFile(f.sourcePath, `${JSON.stringify(record(Number.MAX_SAFE_INTEGER + 1, 'USER_INPUT', 'secret'))}\n`);
  await assert.rejects(loadAntigravity(f), error => error.code === 'INVALID_RECORD');
});

test('discovery only lists canonical UUID sources and metadata does not contain messages', async t => {
  const f = await fixture(t, [record(0, 'USER_INPUT', 'DO_NOT_DISCLOSE_IN_METADATA')]);
  await mkdir(path.join(f.brainDir, 'unrelated-folder'), { recursive: true });
  await mkdir(path.join(f.brainDir, OTHER), { recursive: true });
  const found = await enumerateAntigravity(f);
  assert.equal(found.length, 1);
  assert.equal(found[0].sourceId, SOURCE);
  assert.doesNotMatch(JSON.stringify(found), /DO_NOT_DISCLOSE_IN_METADATA/);
  const info = await inspectAntigravity(f);
  assert.equal(info.sourcePath, f.sourcePath);
  assert.ok(info.sizeBytes > 0);
  assert.equal(info.artifactsPath, path.join(f.brainDir, SOURCE));
  assert.deepEqual(await enumerateAntigravity({ brainDir: path.join(f.root, 'not-installed') }), []);
});

test('rejects traversal IDs and conversation links escaping the selected root', async t => {
  const f = await fixture(t, [record(0, 'USER_INPUT', 'ok')]);
  await assert.rejects(inspectAntigravity({ ...f, conversationId: '../outside' }), error => error.code === 'INVALID_SOURCE_ID');
  await assert.rejects(inspectAntigravity({ ...f, brainDir: './relative' }), error => error.code === 'INVALID_BRAIN_PATH');
  const link = path.join(f.brainDir, OTHER);
  try {
    await symlink(path.join(f.brainDir, SOURCE), link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (error.code === 'EPERM') return t.skip('symlink permissions are unavailable');
    throw error;
  }
  await assert.rejects(loadAntigravity({ ...f, conversationId: OTHER }), error => error.code === 'UNSAFE_SOURCE_PATH');
  assert.equal((await enumerateAntigravity(f)).length, 1);
});

test('handles prototype-like tool names and never copies reasoning content into bootstrap', async t => {
  const f = await fixture(t, [
    record(0, 'USER_INPUT', [
      { type: 'text', text: '正文' },
      { type: 'reasoning', text: 'SHOULD_NOT_BECOME_CONTENT' },
    ], { tool_calls: [{ name: '__proto__' }, { name: 'constructor' }] }),
    record(1, '__proto__', '元数据'),
  ]);
  const result = await loadAntigravity(f);
  assert.equal(result.stats.tools.__proto__, 1);
  assert.equal(result.stats.types.__proto__, 1);
  assert.equal(result.records[1].role, 'system');
  assert.doesNotMatch(JSON.stringify(result.bootstrapItems), /SHOULD_NOT_BECOME_CONTENT/);
  const hidden = await loadAntigravity({ ...f, includeTools: false });
  assert.deepEqual(hidden.records[0].toolSummary, []);
});

test('does not silently replace malformed UTF-8 and tolerates only an unfinished tail', async t => {
  const prefix = `${JSON.stringify(record(0, 'USER_INPUT', '完整消息'))}\n`;
  const f = await fixture(t, prefix);
  await appendFile(f.sourcePath, Buffer.concat([Buffer.from('{"step_index":1,"content":"'), Buffer.from([0xe4, 0xbd])]));
  const partial = await loadAntigravity(f);
  assert.equal(partial.records.length, 1);
  assert.equal(partial.stats.incompleteTailLines, 1);
  await writeFile(f.sourcePath, Buffer.concat([Buffer.from(prefix), Buffer.from('{"step_index":1,"content":"'), Buffer.from([0xff]), Buffer.from('"}\n')]));
  await assert.rejects(loadAntigravity(f), error => error.code === 'INVALID_ENCODING');
});

test('empty source has a usable bounded background note and an explicit warning', async t => {
  const f = await fixture(t, '');
  const result = await loadAntigravity(f);
  assert.equal(result.records.length, 0);
  assert.equal(result.sourceHash, createHash('sha256').update('').digest('hex'));
  assert.equal(result.stats.minStepIndex, null);
  assert.match(result.stats.warnings[0], /没有可用历史/);
  assert.match(result.bootstrapItems[0].content[0].text, /没有可注入/);
});
