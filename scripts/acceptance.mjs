// Opt-in live validation. Uses the configured API and creates only AgentDesk test artifacts.
import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import http from 'node:http';
import { createApp, APP_ROOT, DEFAULT_DATA } from '../src/server.mjs';
import { publicError } from '../src/engine.mjs';

const phase = process.argv[2] || '1';
const research = path.join(APP_ROOT, '.research');
await fs.mkdir(research, { recursive: true });
const reportPath = path.join(research, `acceptance-${phase}.json`);
const report = { phase, startedAt: new Date().toISOString(), checks: [], status: 'running' };
const checkpoint = async () => fs.writeFile(reportPath, JSON.stringify(report, null, 2));
const check = async (name, passed, detail = {}) => { report.checks.push({ name, passed, ...detail }); await checkpoint(); if (!passed) throw new Error(`验收失败：${name}`); };
await checkpoint();
let app;
try {
  app = await createApp({ dataDir: DEFAULT_DATA, port: 4317 }); await app.ready;
  await check('API模型目录', app.engine.runtime.apiStatus === 'ready', { modelCount: app.engine.models.length });
  await check('原MCP连接', app.engine.mcp.status.some(s => s.status === 'ready'), { services: app.engine.mcp.status.map(s => ({ name: s.name, status: s.status, toolsCount: s.toolsCount })), toolCount: app.engine.mcp.listTools().length });
  if (phase === '1') {
    const imported = await app.engine.importSource(app.engine.settings.preferredSource);
    await check('Antigravity只读导入', imported.stats.uniqueRecords > 10_000, { threadId: imported.threadId, records: imported.stats.uniqueRecords, truncated: imported.stats.truncatedRecords, changed: imported.stats.changed });
    const again = await app.engine.importSource(app.engine.settings.preferredSource);
    await check('重复导入去重', again.threadId === imported.threadId && again.stats.changed >= 0, { changed: again.stats.changed });
    const t = await app.engine.newThread({ title: '验收 · API、工具与持久化', activate: false });
    const marker = `AGENTDESK_CONTEXT_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    await fs.writeFile(path.join(research, 'acceptance-state.json'), JSON.stringify({ threadId: t.id, marker, importThreadId: imported.threadId }));
    await app.engine.send(t.id, `这是独立客户端工具验收，仅做下面这些动作：1.调用write_file在当前工作目录写agentdesk-check.txt，内容为「工具_UTF8_通过」。2.用read_file读回这个文件。3.用run_command执行PowerShell命令 Write-Output '终端_UTF8_通过' 并确认输出。4.记住本次上下文校验字符串 ${marker}，留给下一轮。不要调用MCP，不发送消息，不改其他文件。完成后简短报告。`, { wait: true });
    const detail = app.engine.detail(t.id), tools = detail.messages.filter(m => m.role === 'tool');
    await check('真实模型工具调用', detail.thread.status === 'idle' && ['write_file', 'read_file', 'run_command'].every(n => tools.some(m => m.toolName === n && m.status === 'completed')), { toolNames: tools.map(m => m.toolName), usage: detail.usage });
    const content = await fs.readFile(path.join(t.workspace, 'agentdesk-check.txt'), 'utf8');
    await check('Windows中文文件及终端', content.includes('工具_UTF8_通过') && tools.some(m => m.toolName === 'run_command' && m.content.includes('终端_UTF8_通过')));
    app.store.setSettings({ activeThreadId: imported.threadId });
  } else if (phase === '2') {
    const saved = JSON.parse(await fs.readFile(path.join(research, 'acceptance-state.json'), 'utf8'));
    await app.engine.send(saved.threadId, '上一轮要求你记住的上下文校验字符串是什么？只凭此会话上下文回答，不调用任何工具、不读取文件。', { wait: true });
    const detail = app.engine.detail(saved.threadId), last = detail.messages.filter(m => m.role === 'assistant').at(-1);
    await check('新进程重启续聊', detail.thread.status === 'idle' && !!last?.content.includes(saved.marker), { usage: detail.usage });
    await check('真实缓存统计', detail.usage.cachedInputTokens > 0, { inputTokens: detail.usage.inputTokens, cachedInputTokens: detail.usage.cachedInputTokens });
    const history = await app.engine.tools.execute('history_search', { query: 'GitHub', limit: 3 }, { threadId: saved.importThreadId });
    await check('导入历史检索', history.total > 0 && history.results.length > 0, { matches: history.total });
    const fixture = http.createServer((req, res) => { res.setHeader('Content-Type', 'text/html; charset=utf-8'); res.end('<!doctype html><meta charset="utf-8"><title>AgentDesk Browser Acceptance</title><h1>浏览器验收</h1><input id="input"><button id="go" onclick="document.getElementById(\'result\').textContent=document.getElementById(\'input\').value">确认</button><p id="result"></p>'); });
    await new Promise(resolve => fixture.listen(0, '127.0.0.1', resolve));
    try {
      const browser = app.engine.tools.browser;
      await browser.run({ action: 'navigate', url: `http://127.0.0.1:${fixture.address().port}/` });
      await browser.run({ action: 'fill', selector: '#input', text: '浏览器_真实通过' });
      await browser.run({ action: 'click', selector: '#go' });
      const snapshot = await browser.run({ action: 'snapshot' });
      const shot = await browser.run({ action: 'screenshot' });
      await check('真实Edge浏览器操作', snapshot.text.includes('浏览器_真实通过') && (await fs.stat(shot.path)).size > 1000, { screenshotBytes: (await fs.stat(shot.path)).size });
    } finally { await new Promise(resolve => fixture.close(resolve)); }
    const schedule = app.engine.createSchedule({ threadId: saved.threadId, prompt: '这是一次定时唤醒验收。不要调用工具，只回复 SCHEDULE_OK。', nextRunAt: new Date(Date.now() - 100).toISOString() });
    await app.engine.tick();
    await Promise.all([...app.engine.running.values()].map(r => r.promise));
    await check('真实定时唤醒', app.store.schedule(schedule.id).status === 'completed');
    const child = await app.engine.spawnAgent(saved.threadId, { task: '这是独立子代理验收，不调用工具，只回复 SUBAGENT_OK。', title: '验收 · 子代理' });
    await app.engine.running.get(child.agentId)?.promise;
    const childResult = await app.engine.agentStatus(saved.threadId, { id: child.agentId });
    await check('真实子代理', !childResult.busy && childResult.messages.some(m => m.content.includes('SUBAGENT_OK')));
    app.store.setSettings({ activeThreadId: saved.importThreadId });
  } else if (phase === '3') {
    const saved = JSON.parse(await fs.readFile(path.join(research, 'acceptance-state.json'), 'utf8'));
    const result = await app.engine.tools.execute('search_web', { query: '请搜索 Node.js 官方网站，确认 fs.readFile 的官方文档地址。只给出标题和官方URL。' }, { threadId: saved.threadId });
    const text = JSON.stringify(result);
    await check('真实网页检索', /nodejs\.org/.test(text), { hasOfficialUrl: /nodejs\.org/.test(text) });
    await app.engine.send(saved.importThreadId, '这是迁移验收，不执行历史任务。请只调用history_search检索关键词 GitHub，确认历史索引可读。最后只报告找到的记录数量，不发送任何外部消息，不修改文件。', { wait: true });
    const detail = app.engine.detail(saved.importThreadId);
    await check('迁移后模型使用旧历史', detail.thread.status === 'idle' && detail.messages.some(m => m.toolName === 'history_search' && m.status === 'completed'), { usage: detail.usage });
    app.store.setSettings({ activeThreadId: saved.importThreadId });
  } else if (phase === '4') {
    const saved = JSON.parse(await fs.readFile(path.join(research, 'acceptance-state.json'), 'utf8'));
    const previous = app.engine.settings.contextChars;
    app.engine.settings.contextChars = 1;
    try { await app.engine.maybeCompact(saved.threadId); } finally { app.engine.settings.contextChars = previous; }
    const archived = app.store.db.prepare('SELECT count(*) AS n FROM context_items WHERE thread_id=? AND active=0').get(saved.threadId).n;
    await check('真实模型上下文压缩', archived > 0, { archivedItems: archived });
    await app.engine.send(saved.threadId, '只根据现有上下文回答：此前要求你记住的AGENTDESK_CONTEXT开头的校验字符串是什么？不调用工具。', { wait: true });
    const d = app.engine.detail(saved.threadId), last = d.messages.filter(m => m.role === 'assistant').at(-1);
    await check('压缩后接续记忆', d.thread.status === 'idle' && !!last?.content.includes(saved.marker), { usage: d.usage });
    app.store.setSettings({ activeThreadId: saved.importThreadId });
  } else throw new Error('未知验收阶段。');
  report.status = 'passed';
} catch (error) { report.status = 'failed'; report.error = publicError(error); process.exitCode = 1; }
finally { await app?.close(); report.completedAt = new Date().toISOString(); await checkpoint(); console.log(JSON.stringify(report)); }
