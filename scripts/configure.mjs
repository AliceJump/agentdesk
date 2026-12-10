// One-time, owner-initiated setup through the real Codex Pool dashboard.
// The generated key stays in this process and Windows DPAPI storage, never stdout.
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { BrowserTools } from '../src/browser.mjs';
import { ResponsesClient } from '../src/api.mjs';
import { secretProvider } from '../src/secrets.mjs';

const appRoot = path.dirname(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')));
let localCfg = {};
try { localCfg = JSON.parse(await fs.readFile(process.env.AGENTDESK_CONFIG || path.join(appRoot, 'config.local.json'), 'utf8')); } catch {}
const dashboardUrl = (process.env.AGENTDESK_DASHBOARD_URL || localCfg.dashboardUrl || 'http://127.0.0.1:3210').replace(/\/+$/, '');
const apiBase = process.env.AGENTDESK_API_BASE || localCfg.apiBase || `${dashboardUrl}/api/v1`;
const dataDir = process.env.AGENTDESK_DATA_DIR || path.join(process.env.LOCALAPPDATA || os.homedir(), 'AgentDesk');
const secretFile = path.join(dataDir, 'api-key.dpapi');
await fs.mkdir(dataDir, { recursive: true });
let already = false;
try { await fs.access(secretFile); already = true; } catch {}
if (already) {
  const models = await new ResponsesClient({ baseUrl: apiBase, keyProvider: secretProvider(dataDir) }).models();
  console.log(JSON.stringify({ configured: true, reused: true, modelCount: models.length }));
} else {
  if (process.platform !== 'win32') throw new Error('此配置向导用于 Windows。其他系统请设置 AGENTDESK_API_KEY。');
  const browser = new BrowserTools({ dataDir: path.join(dataDir, 'setup') });
  try {
    await browser.run({ action: 'navigate', url: `${dashboardUrl}/#/access` });
    const tab = await browser.tab();
    let ready = false;
    for (let i = 0; i < 60; i++) {
      ready = await browser.evaluate(tab, '!!document.querySelector("#model-key-name") && !document.querySelector("#workspace")?.hidden');
      if (ready) break;
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    if (!ready) throw new Error('本机 Codex Pool 应用接入页面未就绪。');
    await browser.run({ action: 'click', selector: 'a[data-view="access"]' });
    const name = `AgentDesk ${new Date().toISOString().slice(0, 19)}`;
    await browser.run({ action: 'fill', selector: '#model-key-name', text: name });
    // Observe the successful browser-generated POST response. No credentials printed.
    await tab.connection.send('Network.enable');
    let keyResponseId = null;
    const previousEvent = tab.connection.onEvent;
    tab.connection.onEvent = (method, params) => {
      previousEvent(method, params);
      if (method === 'Network.responseReceived' && params.response?.url === `${dashboardUrl}/model-keys/create` && params.response.status === 200) keyResponseId = params.requestId;
    };
    await browser.run({ action: 'click', selector: '#model-key-create button[type="submit"]' });
    let secret = '';
    for (let i = 0; i < 100; i++) {
      secret = await browser.evaluate(tab, 'document.querySelector("#model-key-secret")?.value || ""');
      if (secret) break;
      await new Promise(resolve => setTimeout(resolve, 200));
    }
    if (!secret.startsWith('cpk_')) throw new Error('创建模型密钥未返回可用结果；未重试创建。请检查 Dashboard。');
    let meta = { name, createdAt: new Date().toISOString() };
    if (keyResponseId) {
      const result = await tab.connection.send('Network.getResponseBody', { requestId: keyResponseId }).catch(() => null);
      if (result) { const body = JSON.parse(result.base64Encoded ? Buffer.from(result.body, 'base64').toString('utf8') : result.body); meta.id = body.id; }
    }
    await protect(secret, secretFile);
    secret = '';
    await fs.writeFile(path.join(dataDir, 'model-key-info.json'), JSON.stringify(meta, null, 2), { flag: 'wx' });
    await browser.run({ action: 'click', selector: '#model-key-dismiss' });
    const models = await new ResponsesClient({ baseUrl: apiBase, keyProvider: secretProvider(dataDir) }).models();
    console.log(JSON.stringify({ configured: true, created: true, name, modelCount: models.length, keyId: meta.id || null }));
  } finally { await browser.close(); }
}

async function protect(secret, file) {
  const script = `[Console]::InputEncoding=[Text.UTF8Encoding]::new($false)\nAdd-Type -AssemblyName System.Security\n$j=[Console]::In.ReadToEnd()|ConvertFrom-Json\n$b=[Text.Encoding]::UTF8.GetBytes($j.secret)\n$d=[Security.Cryptography.ProtectedData]::Protect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)\n[IO.File]::WriteAllBytes($j.path,$d)`;
  await new Promise((resolve, reject) => {
    const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, stdio: ['pipe', 'ignore', 'ignore'] });
    const timer = setTimeout(() => { p.kill(); reject(new Error('保存加密密钥超时。')); }, 15_000);
    p.on('error', () => { clearTimeout(timer); reject(new Error('无法保存加密密钥。')); });
    p.on('exit', code => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error('保存加密密钥失败。')); });
    p.stdin.end(JSON.stringify({ secret, path: file }));
  });
}
