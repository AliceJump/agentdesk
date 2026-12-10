import http from 'node:http';
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import { spawn } from 'node:child_process';
import { Store } from './store.mjs';
import { ResponsesClient } from './api.mjs';
import { secretProvider } from './secrets.mjs';
import { McpManager } from './mcp.mjs';
import { Engine, publicError } from './engine.mjs';

export const APP_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const DEFAULT_DATA = process.env.AGENTDESK_DATA_DIR || path.join(process.platform === 'win32' ? process.env.LOCALAPPDATA || os.homedir() : path.join(os.homedir(), '.local', 'share'), 'AgentDesk');

export async function createApp({ dataDir = DEFAULT_DATA, port = Number(process.env.AGENTDESK_PORT || 4317), api, mcp, defaults = {}, startEngine = true } = {}) {
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new Error('端口无效。');
  // Reserve the listening port before opening/recovering persistent state. A
  // second instance must not mark the first instance's active turns interrupted.
  const server = http.createServer((_req, res) => send(res, 503, { error: '工作台正在启动。' }));
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  let store, engine;
  try {
  await fs.mkdir(dataDir, { recursive: true, mode: 0o700 });
  store = new Store(path.join(dataDir, 'agentdesk.sqlite'));
  let localCfg = {};
  const localCfgPath = process.env.AGENTDESK_CONFIG || path.join(APP_ROOT, 'config.local.json');
  try {
    const rawCfg = JSON.parse(await fs.readFile(localCfgPath, 'utf8'));
    if (rawCfg && typeof rawCfg === 'object') {
      for (const k of ['workspace', 'model', 'apiBase', 'brainDir', 'mcpConfig', 'preferredSource', 'contextChars']) {
        if (rawCfg[k] !== undefined && rawCfg[k] !== '') localCfg[k] = rawCfg[k];
      }
    }
  } catch {}
  const settings = store.settings({
    workspace: process.env.AGENTDESK_WORKSPACE || localCfg.workspace || path.join(dataDir, 'workspace'),
    model: process.env.AGENTDESK_MODEL || localCfg.model || 'gpt-6.1-sol',
    apiBase: process.env.AGENTDESK_API_BASE || localCfg.apiBase || 'http://127.0.0.1:3210/api/v1',
    brainDir: process.env.AGENTDESK_BRAIN_DIR || localCfg.brainDir || path.join(os.homedir(), '.gemini', 'antigravity', 'brain'),
    mcpConfig: process.env.AGENTDESK_MCP_CONFIG || localCfg.mcpConfig || path.join(os.homedir(), '.gemini', 'antigravity', 'mcp_config.json'),
    preferredSource: process.env.AGENTDESK_PREFERRED_SOURCE || localCfg.preferredSource || '',
    contextChars: Number(process.env.AGENTDESK_CONTEXT_CHARS || localCfg.contextChars || 220_000),
    ...defaults,
  });
  await fs.mkdir(settings.workspace, { recursive: true });
  api ||= new ResponsesClient({ baseUrl: settings.apiBase, keyProvider: secretProvider(dataDir) });
  mcp ||= new McpManager({ configPath: settings.mcpConfig, cwd: settings.workspace, timeoutMs: 60_000 });
  engine = new Engine({ store, api, mcp, dataDir, settings });
  const session = randomBytes(32).toString('hex'), listeners = new Set();
  let address = server.address(), closing = false;
  const broadcast = data => { const text = `data: ${JSON.stringify(data)}\n\n`; for (const res of listeners) if (!res.write(text)) { res.end(); listeners.delete(res); } };
  engine.on('event', broadcast); mcp.on?.('status', () => broadcast({ type: 'state' }));
  server.removeAllListeners('request');
  server.on('request', async (req, res) => {
    const origin = `http://127.0.0.1:${address?.port || port}`;
    const allowedHosts = new Set([`127.0.0.1:${address?.port || port}`, `localhost:${address?.port || port}`]);
    res.setHeader('Cache-Control', 'no-store'); res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    if (!allowedHosts.has(req.headers.host) || (req.headers.origin && ![origin, origin.replace('127.0.0.1', 'localhost')].includes(req.headers.origin)) || req.headers['sec-fetch-site'] === 'cross-site') return send(res, 403, { error: '仅允许本机同源访问。' });
    let url;
    try { url = new URL(req.url, origin); } catch { return send(res, 400, { error: '请求地址无效。' }); }
    if (req.method === 'GET' && url.pathname === '/health') return send(res, 200, { app: 'AgentDesk', version: '1.0.0', status: 'running' });
    if (req.method === 'GET' && url.pathname === '/favicon.ico') { res.writeHead(204); res.end(); return; }
    if (req.method === 'GET' && ['/', '/index.html'].includes(url.pathname)) {
      res.setHeader('Set-Cookie', `agentdesk_session=${session}; Path=/; HttpOnly; SameSite=Strict`);
      return asset(res, 'index.html', 'text/html; charset=utf-8');
    }
    if (req.method === 'GET' && url.pathname === '/app.js') return asset(res, 'app.js', 'text/javascript; charset=utf-8');
    if (req.method === 'GET' && url.pathname === '/style.css') return asset(res, 'style.css', 'text/css; charset=utf-8');
    const cookie = (req.headers.cookie || '').split(';').map(s => s.trim()).find(s => s.startsWith('agentdesk_session='))?.slice(18) || '';
    if (!secureEqual(cookie, session)) return send(res, 401, { error: '会话已更新，请刷新工作台。' });
    if (req.method === 'GET' && url.pathname === '/api/events') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive', 'X-Accel-Buffering': 'no' });
      res.write('data: {"type":"state"}\n\n'); listeners.add(res);
      const heartbeat = setInterval(() => res.write(': heartbeat\n\n'), 20_000); heartbeat.unref();
      req.on('close', () => { clearInterval(heartbeat); listeners.delete(res); }); return;
    }
    if (req.headers['x-agentdesk'] !== '1') return send(res, 403, { error: '缺少本机请求标识。' });
    try {
      const method = req.method, parts = url.pathname.split('/').filter(Boolean);
      if (method === 'GET' && url.pathname === '/api/state') return send(res, 200, engine.state());
      if (method === 'GET' && url.pathname === '/api/import/sources') return send(res, 200, await engine.sources());
      if (method === 'POST' && url.pathname === '/api/import') { const body = await readBody(req); return send(res, 200, await engine.importSource(body.sourceId)); }
      if (method === 'GET' && url.pathname === '/api/history/search') return send(res, 200, store.searchHistory(url.searchParams.get('threadId'), url.searchParams.get('q')));
      if (method === 'POST' && url.pathname === '/api/threads') return send(res, 201, { thread: await engine.newThread(await readBody(req)) });
      if (parts[0] === 'api' && parts[1] === 'threads' && parts[2]) {
        const id = parts[2];
        if (!store.thread(id)) return send(res, 404, { error: '会话不存在。' });
        // Background reads from another tab must not change the user's saved
        // selection. Only an explicit selection request persists that choice.
        if (method === 'GET' && parts.length === 3) return send(res, 200, engine.detail(id));
        if (method === 'POST' && parts.length === 4 && parts[3] === 'select') { await readBody(req); store.setSettings({ activeThreadId: id }); return send(res, 200, { activeThreadId: id }); }
        if (method === 'POST' && parts[3] === 'message') { const body = await readBody(req); return send(res, 202, await engine.send(id, body.text)); }
        if (method === 'POST' && parts[3] === 'stop') { await readBody(req); engine.stop(id); return send(res, 200, { stopped: true }); }
      }
      if (method === 'POST' && url.pathname === '/api/settings') {
        const body = await readBody(req);
        if (typeof body.workspace !== 'string' || !path.isAbsolute(body.workspace) || !(await fs.stat(body.workspace)).isDirectory()) throw new Error('请选择已存在的绝对工作目录。');
        if (typeof body.model !== 'string' || !/^[A-Za-z0-9._:/-]{1,128}$/.test(body.model)) throw new Error('模型名称无效。');
        Object.assign(settings, { workspace: body.workspace, model: body.model }); store.setSettings({ workspace: body.workspace, model: body.model }); engine.changed(); return send(res, 200, { settings });
      }
      if (method === 'POST' && url.pathname === '/api/schedules') return send(res, 201, engine.createSchedule(await readBody(req)));
      if (parts[0] === 'api' && parts[1] === 'schedules' && parts[2]) {
        const s = store.schedule(parts[2]); if (!s) return send(res, 404, { error: '计划不存在。' });
        if (method === 'POST') { const body = await readBody(req); if (typeof body.enabled !== 'boolean') throw new Error('enabled必须为布尔值。'); store.enableSchedule(s.id, body.enabled); engine.changed(); return send(res, 200, store.schedule(s.id)); }
        if (method === 'DELETE') { if (s.status === 'running') engine.stop(s.threadId); store.deleteSchedule(s.id); engine.changed(); return send(res, 200, { deleted: true }); }
      }
      if (method === 'GET' && url.pathname === '/api/watchers') return send(res, 200, { watchers: engine.watchers() });
      if (method === 'POST' && url.pathname === '/api/watchers') { const b = await readBody(req); return send(res, 200, engine.manageWatcher(b.threadId, b)); }
      if (method === 'POST' && url.pathname === '/api/connection/refresh') { await readBody(req); await engine.startConnection?.(); return send(res, 200, engine.state()); }
      if (method === 'POST' && url.pathname === '/api/shutdown') { await readBody(req); send(res, 200, { stopping: true }); setTimeout(() => close(), 100); return; }
      return send(res, 404, { error: '接口不存在。' });
    } catch (e) { return send(res, e.code === 'CONFLICT' ? 409 : 400, { error: publicError(e), code: e.code || 'REQUEST' }); }
  });
  server.requestTimeout = 120_000; server.headersTimeout = 15_000; server.keepAliveTimeout = 5000;
  const close = async () => {
    if (closing) return; closing = true;
    for (const res of listeners) res.end(); listeners.clear();
    server.close(); server.closeIdleConnections();
    await engine.close(); store.close(); engine.emit('closed');
  };
  const ready = startEngine ? Promise.allSettled([mcp.start(), engine.start()]).then(() => engine.changed()) : Promise.resolve();
  return { server, engine, store, address, url: `http://127.0.0.1:${address.port}`, ready, close };
  } catch (error) { server.close(); await engine?.close().catch(() => {}); store?.close(); throw error; }
}

function secureEqual(a, b) { return /^[a-f0-9]{64}$/.test(a) && timingSafeEqual(Buffer.from(a), Buffer.from(b)); }
function send(res, status, value) { if (res.headersSent) { res.end(); return; } const body = JSON.stringify(value); res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' }); res.end(body); }
async function asset(res, file, type) { try { const content = await fs.readFile(path.join(APP_ROOT, 'public', file)); res.writeHead(200, { 'Content-Type': type }); res.end(content); } catch { send(res, 500, { error: '界面文件缺失，请重新解压安装包。' }); } }
async function readBody(req) {
  if (!req.headers['content-type']?.startsWith('application/json')) throw new Error('请求必须为JSON。');
  const chunks = []; let size = 0;
  for await (const c of req) { size += c.length; if (size > 1_500_000) throw new Error('请求内容过大。'); chunks.push(c); }
  try { const b = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); if (!b || typeof b !== 'object' || Array.isArray(b)) throw new Error(); return b; }
  catch { throw new Error('请求JSON格式错误。'); }
}
function openBrowser(url) {
  const p = process.platform === 'win32' ? spawn('rundll32.exe', ['url.dll,FileProtocolHandler', url], { detached: true, windowsHide: true, stdio: 'ignore' })
    : spawn(process.platform === 'darwin' ? 'open' : 'xdg-open', [url], { detached: true, stdio: 'ignore' });
  p.on('error', () => {}); p.unref();
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let lock;
  try {
    const port = Number(process.env.AGENTDESK_PORT || 4317);
    try {
      const res = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(1500) });
      if ((await res.json()).app === 'AgentDesk') { if (process.argv.includes('--open')) openBrowser(`http://127.0.0.1:${port}`); process.exit(0); }
    } catch {}
    await fs.mkdir(DEFAULT_DATA, { recursive: true, mode: 0o700 });
    const lockFile = path.join(DEFAULT_DATA, 'instance.lock');
    try { lock = await fs.open(lockFile, 'wx'); }
    catch (e) {
      if (e.code !== 'EEXIST') throw e;
      let alive = false;
      try {
        const contents = (await fs.readFile(lockFile, 'utf8')).trim(), info = await fs.stat(lockFile), pid = Number(contents);
        if (!contents && Date.now() - info.mtimeMs < 60_000) alive = true;
        else if (Number.isInteger(pid) && pid > 0) { process.kill(pid, 0); alive = true; }
      } catch {}
      if (alive) throw new Error('AgentDesk 已在运行或启动中。请稍后打开 http://127.0.0.1:4317。');
      await fs.rm(lockFile); lock = await fs.open(lockFile, 'wx');
    }
    await lock.writeFile(String(process.pid));
    const app = await createApp({ port });
    console.log(`AgentDesk 1.0.0 · ${app.url}`);
    console.log('关闭此窗口将停止引擎。聊天记录和历史索引会保存在本机。');
    if (process.argv.includes('--open')) openBrowser(app.url);
    let closing = false, released = false;
    const release = async () => { if (released) return; released = true; await lock.close(); await fs.rm(lockFile, { force: true }); };
    const shutdown = async () => { if (closing) return; closing = true; await app.close(); await release(); };
    process.on('SIGINT', shutdown); process.on('SIGTERM', shutdown);
    app.engine.once('closed', release);
  } catch (e) { console.error(publicError(e)); await lock?.close(); if (lock) await fs.rm(path.join(DEFAULT_DATA, 'instance.lock'), { force: true }); process.exitCode = 1; }
}
