import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Toolset, displayOutput, toolOutput } from '../src/tools.mjs';

test('native UTF-8 file and terminal results survive model/UI serialization', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agentdesk-tools-'));
  const tools = new Toolset({ dataDir: root, store: { thread: () => ({ workspace: root }) }, mcp: {} });
  const ctx = { threadId: 'test' };
  try {
    const written = await tools.execute('write_file', { path: '测试.txt', content: '第一行\n第二行' }, ctx);
    assert.equal((await readFile(written.path, 'utf8')), '第一行\n第二行');
    const read = await tools.execute('read_file', { path: '测试.txt' }, ctx);
    assert.match(JSON.parse(toolOutput(read)).content, /1: 第一行/);
    assert.match(displayOutput(read), /第二行/);
    await tools.execute('edit_file', { path: '测试.txt', old_text: '第二行', new_text: '已修改' }, ctx);
    await assert.rejects(tools.execute('write_file', { path: '测试.txt', content: '过期覆盖', expected_sha256: read.sha256 }, ctx), /文件已变化/);
    assert.match(await readFile(written.path, 'utf8'), /已修改/);
    const command = process.platform === 'win32' ? "Write-Output '终端_UTF8_通过'" : "printf '终端_UTF8_通过'";
    const job = await tools.execute('run_command', { command, yield_ms: 1000 }, ctx);
    const out = job.done ? job : await tools.execute('terminal', { id: job.id, wait_ms: 10_000 }, ctx);
    assert.equal(out.exitCode, 0); assert.match(out.output, /终端_UTF8_通过/);
    assert.match(displayOutput(out), /终端_UTF8_通过/);
  } finally { await tools.close(); await rm(root, { recursive: true, force: true }); }
});

test('MCP image/text content is distinct from a native file content string', () => {
  assert.equal(JSON.parse(toolOutput({ content: 'native text' })).content, 'native text');
  assert.match(displayOutput({ content: 'native text' }), /native text/);
  const value = { content: [{ type: 'text', text: 'image caption' }, { type: 'image', mimeType: 'image/png', data: 'test' }] };
  assert.equal(toolOutput(value)[1].type, 'input_image');
  assert.match(displayOutput(value), /图片已传给模型/);
  assert.doesNotMatch(displayOutput(value), /base64|test/);
});
