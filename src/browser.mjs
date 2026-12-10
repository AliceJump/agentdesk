import { spawn } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const MAX_MESSAGE_BYTES = 48 * 1024 * 1024;
const ownError = (message) => new Error(message);
const abortError = () => new DOMException('浏览器操作已取消。', 'AbortError');

function checkAbort(signal) {
  if (signal?.aborted) throw abortError();
}

function delay(ms, signal) {
  checkAbort(signal);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(done, ms);
    function done() { signal?.removeEventListener('abort', cancelled); resolve(); }
    function cancelled() { clearTimeout(timer); signal?.removeEventListener('abort', cancelled); reject(abortError()); }
    signal?.addEventListener('abort', cancelled, { once: true });
  });
}

/** Navigation is intentionally limited to normal web pages and our empty tab. */
export function validateBrowserUrl(value) {
  if (value === 'about:blank') return value;
  if (typeof value !== 'string' || value.length > 8192) throw ownError('请提供完整的 HTTP 或 HTTPS 网页地址。');
  let url;
  try { url = new URL(value); } catch { throw ownError('请提供完整的 HTTP 或 HTTPS 网页地址。'); }
  if (!['http:', 'https:'].includes(url.protocol)) throw ownError('浏览器仅支持 HTTP、HTTPS 和 about:blank 地址。');
  if (url.username || url.password) throw ownError('网页地址不能包含用户名或密码。');
  return url.href;
}

function validateSocketUrl(value, port) {
  const url = new URL(value);
  if (url.protocol !== 'ws:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) || Number(url.port) !== port || !url.pathname.startsWith('/devtools/')) {
    throw ownError('浏览器返回了不属于当前本地进程的调试地址。');
  }
  return `ws://127.0.0.1:${port}${url.pathname}${url.search}`;
}

/** A small, bounded CDP transport. It never replays a timed-out command. */
export class CDPConnection {
  constructor(url, { WebSocketImpl = globalThis.WebSocket, onEvent = () => {} } = {}) {
    if (!WebSocketImpl) throw ownError('需要 Node.js 22.15 或更新版本的 WebSocket 支持。');
    this.url = url;
    this.WebSocketImpl = WebSocketImpl;
    this.onEvent = onEvent;
    this.socket = null;
    this.pending = new Map();
    this.nextId = 1;
    this.opening = null;
    this.closed = false;
  }

  async connect({ signal, timeoutMs = 10000 } = {}) {
    checkAbort(signal);
    if (this.socket?.readyState === 1) return this;
    if (this.closed) throw ownError('浏览器连接已关闭。');
    if (this.opening) return this.opening;
    this.opening = new Promise((resolve, reject) => {
      const socket = new this.WebSocketImpl(this.url);
      this.socket = socket;
      let settled = false;
      const finish = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        if (error) { this.closed = true; try { socket.close(); } catch {} reject(error); }
        else resolve(this);
      };
      const timer = setTimeout(() => finish(ownError('连接本地浏览器超时。')), timeoutMs);
      const onAbort = () => finish(abortError());
      signal?.addEventListener('abort', onAbort, { once: true });
      socket.addEventListener('open', () => finish());
      socket.addEventListener('error', () => {
        finish(ownError('无法连接本地浏览器。'));
        this.failPending(ownError('浏览器连接发生错误。'));
      });
      socket.addEventListener('close', () => {
        this.closed = true;
        finish(ownError('浏览器连接已关闭。'));
        this.failPending(ownError('浏览器连接已关闭；已发出的动作不会自动重试。'));
      });
      socket.addEventListener('message', (event) => this.receive(event.data));
    });
    return this.opening;
  }

  async receive(data) {
    try {
      const text = typeof data === 'string' ? data : data instanceof ArrayBuffer ? Buffer.from(data).toString('utf8') : await data.text();
      if (Buffer.byteLength(text) > MAX_MESSAGE_BYTES) { this.failPending(ownError('浏览器返回的数据超过大小限制。')); this.close(); return; }
      const message = JSON.parse(text);
      if (message.id !== undefined) {
        const pending = this.pending.get(message.id);
        if (!pending) return;
        this.pending.delete(message.id);
        pending.cleanup();
        if (message.error) pending.reject(ownError(`浏览器命令失败：${String(message.error.message || '未知错误').slice(0, 350)}`));
        else pending.resolve(message.result || {});
      } else if (message.method) {
        try { this.onEvent(message.method, message.params || {}); } catch {}
      }
    } catch { this.failPending(ownError('浏览器返回了无法解析的消息。')); }
  }

  send(method, params = {}, { signal, timeoutMs = 20000 } = {}) {
    checkAbort(signal);
    if (this.closed || this.socket?.readyState !== 1) return Promise.reject(ownError('浏览器连接尚未就绪。'));
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); };
      const fail = (error) => { if (!this.pending.has(id)) return; this.pending.delete(id); cleanup(); reject(error); };
      const timer = setTimeout(() => fail(ownError('浏览器命令超时，动作可能已发生。请先读取页面状态；程序不会自动重试该动作。')), timeoutMs);
      const onAbort = () => fail(abortError());
      this.pending.set(id, { resolve, reject, cleanup });
      signal?.addEventListener('abort', onAbort, { once: true });
      try { this.socket.send(JSON.stringify({ id, method, params })); }
      catch { fail(ownError('无法发送浏览器命令。')); }
    });
  }

  failPending(error) {
    for (const item of this.pending.values()) { item.cleanup(); item.reject(error); }
    this.pending.clear();
  }

  close() {
    this.closed = true;
    this.failPending(ownError('浏览器连接已关闭。'));
    try { this.socket?.close(); } catch {}
  }
}

async function findExecutable(preferred) {
  const candidates = preferred ? [preferred] : process.platform === 'win32' ? [
    path.join(process.env['PROGRAMFILES(X86)'] || 'C:\\Program Files (x86)', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.PROGRAMFILES || 'C:\\Program Files', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ] : process.platform === 'darwin' ? [
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  ] : ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/bin/google-chrome', '/opt/google/chrome/chrome'];
  for (const candidate of candidates) {
    try { if ((await fs.stat(candidate)).isFile()) return candidate; } catch {}
  }
  throw ownError('没有找到 Edge 或 Chrome。请安装浏览器，或在本机配置中指定 browserExecutable。');
}

function selectionScript({ ref, selector }) {
  if (ref !== undefined) return `globalThis.__agentdeskRefs?.get(${JSON.stringify(ref)})`;
  return `document.querySelector(${JSON.stringify(selector)})`;
}

function targetValidation(selector) {
  return `const target = ${selector}; if (!target || !target.isConnected) throw new Error('页面元素已失效，请重新获取 snapshot。'); if (target.disabled || target.getAttribute('aria-disabled') === 'true') throw new Error('页面元素已禁用。');`;
}

const SNAPSHOT_SCRIPT = (prefix) => `(() => {
  const elements = [];
  const refs = new Map();
  const prefix = ${JSON.stringify(prefix)};
  const selectorFor = element => {
    if (element.id) {
      const candidate = '#' + CSS.escape(element.id);
      if (document.querySelectorAll(candidate).length === 1) return candidate;
    }
    const parts = [];
    let node = element;
    for (let i = 0; node && node.nodeType === 1 && i < 18; i++, node = node.parentElement) {
      let part = node.tagName.toLowerCase();
      if (node.id) { parts.unshift('#' + CSS.escape(node.id)); break; }
      const peers = node.parentElement ? [...node.parentElement.children].filter(e => e.tagName === node.tagName) : [];
      if (peers.length > 1) part += ':nth-of-type(' + (peers.indexOf(node) + 1) + ')';
      parts.unshift(part);
    }
    return parts.join(' > ');
  };
  const candidates = document.querySelectorAll('a[href],button,input:not([type="hidden"]),textarea,select,[role="button"],[role="link"],[role="textbox"],[role="checkbox"],[role="tab"],[contenteditable="true"],[tabindex]');
  for (const node of candidates) {
    const style = getComputedStyle(node), rect = node.getBoundingClientRect();
    if (!rect.width || !rect.height || style.visibility === 'hidden' || style.display === 'none' || node.closest('[inert],[aria-hidden="true"]')) continue;
    if (elements.length >= 300) break;
    const ref = prefix + '-e' + (elements.length + 1);
    refs.set(ref, node);
    const labels = node.labels ? [...node.labels].map(n => n.innerText).join(' ') : '';
    const text = String(node.getAttribute('aria-label') || labels || node.innerText || node.getAttribute('title') || node.getAttribute('placeholder') || '').trim().slice(0, 300);
    const item = { ref, tag: node.tagName.toLowerCase(), role: node.getAttribute('role') || '', text, selector: selectorFor(node), disabled: Boolean(node.disabled), editable: Boolean(node.isContentEditable || ['INPUT', 'TEXTAREA'].includes(node.tagName)) };
    if (node.getAttribute('type')) item.type = node.getAttribute('type');
    if (node.getAttribute('placeholder')) item.placeholder = node.getAttribute('placeholder').slice(0, 200);
    if ('checked' in node) item.checked = node.checked;
    if (node.tagName === 'SELECT') item.options = [...node.options].slice(0, 60).map(o => ({text:o.text.slice(0,100),value:o.value.slice(0,100),selected:o.selected}));
    if (node.tagName === 'A' && /^https?:/.test(node.href)) item.href = node.href.slice(0, 2048);
    elements.push(item);
  }
  globalThis.__agentdeskRefs = refs;
  const text = (document.body || document.documentElement)?.innerText || '';
  return { title: document.title, url: location.href, text: text.slice(0, 20000), textTruncated: text.length > 20000, elements, elementsTruncated: candidates.length > 300, iframeCount: document.querySelectorAll('iframe').length };
})()`;

/** Owns one independent browser profile; it never attaches to a user's browser. */
export class BrowserTools {
  constructor({ dataDir, executable, spawnImpl = spawn, fetchImpl = fetch, WebSocketImpl = globalThis.WebSocket } = {}) {
    if (!dataDir) throw new TypeError('BrowserTools 需要 dataDir。');
    this.dataDir = path.resolve(dataDir);
    this.profileDir = path.join(this.dataDir, 'browser-profile');
    this.executable = executable;
    this.spawnImpl = spawnImpl;
    this.fetchImpl = fetchImpl;
    this.WebSocketImpl = WebSocketImpl;
    this.process = null;
    this.port = null;
    this.browserSocket = null;
    this.tabsById = new Map();
    this.activeTabId = null;
    this.starting = null;
    this.closed = false;
    this.lifecycle = new AbortController();
    this.queue = Promise.resolve();
    this.generation = 0;
  }

  run(params = {}, { signal } = {}) {
    signal = signal ? AbortSignal.any([signal, this.lifecycle.signal]) : this.lifecycle.signal;
    const task = this.queue.then(() => {
      checkAbort(signal);
      if (this.closed) throw ownError('浏览器工具已关闭。');
      return this.perform(params, signal);
    });
    this.queue = task.catch(() => {});
    return task;
  }

  async ensureStarted(signal) {
    checkAbort(signal);
    if (this.port && this.process && this.process.exitCode === null) return;
    if (this.starting) return this.starting;
    this.starting = (async () => {
      await fs.mkdir(this.profileDir, { recursive: true, mode: 0o700 });
      const portFile = path.join(this.profileDir, 'DevToolsActivePort');
      await fs.rm(portFile, { force: true });
      const executable = await findExecutable(this.executable);
      let launchError = null;
      let launchExited = false;
      const child = this.spawnImpl(executable, [
        '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
        `--user-data-dir=${this.profileDir}`, '--no-first-run', '--no-default-browser-check',
        '--disable-sync', '--window-size=1280,900', '--new-window', 'about:blank',
      ], { stdio: 'ignore', windowsHide: true, detached: false });
      this.process = child;
      child.once('error', () => { launchError = ownError('无法启动独立浏览器进程。'); });
      child.once('exit', () => {
        launchExited = true;
        if (this.process !== child) return;
        this.port = null;
        this.process = null;
        for (const tab of this.tabsById.values()) tab.connection.close();
        this.tabsById.clear();
        this.browserSocket?.close();
        this.browserSocket = null;
      });
      const deadline = Date.now() + 20000;
      try {
        while (Date.now() < deadline) {
          checkAbort(signal);
          if (launchError) throw launchError;
          if (launchExited || child.exitCode !== null) throw ownError('独立浏览器提前退出。请确认浏览器可以正常运行，且该工作台未重复启动。');
          let contents;
          try { contents = await fs.readFile(portFile, 'utf8'); } catch {}
          const port = Number(contents?.split(/\r?\n/)[0]);
          if (Number.isInteger(port) && port > 0 && port < 65536) { this.port = port; break; }
          await delay(100, signal);
        }
        if (!this.port) throw ownError('独立浏览器启动超时。');
        const version = await this.http('/json/version', { signal });
        const socketUrl = validateSocketUrl(version.webSocketDebuggerUrl, this.port);
        this.browserSocket = new CDPConnection(socketUrl, { WebSocketImpl: this.WebSocketImpl });
        await this.browserSocket.connect({ signal });
      } catch (error) {
        try { child.kill(); } catch {}
        this.port = null;
        throw error;
      }
    })();
    try { await this.starting; } finally { this.starting = null; }
  }

  async http(route, { method = 'GET', signal } = {}) {
    checkAbort(signal);
    if (!this.port) throw ownError('浏览器尚未启动。');
    const response = await this.fetchImpl(`http://127.0.0.1:${this.port}${route}`, {
      method, redirect: 'error', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000),
    });
    if (!response.ok) throw ownError(`浏览器调试接口返回 HTTP ${response.status}。`);
    return response.json();
  }

  async listTabs(signal) {
    await this.ensureStarted(signal);
    const targets = await this.http('/json/list', { signal });
    if (!Array.isArray(targets)) throw ownError('浏览器没有返回有效的标签页列表。');
    return targets.filter(t => t.type === 'page' && t.id && t.webSocketDebuggerUrl);
  }

  async tab(tabId, signal) {
    const targets = await this.listTabs(signal);
    let target = targets.find(t => t.id === (tabId || this.activeTabId));
    if (tabId && !target) throw ownError('指定的浏览器标签页已经关闭或不存在。');
    if (!target) target = targets[0];
    if (!target) target = await this.http('/json/new?about:blank', { method: 'PUT', signal });
    this.activeTabId = target.id;
    let tab = this.tabsById.get(target.id);
    if (tab && !tab.connection.closed) return tab;
    tab = { id: target.id, contextId: null, frameId: null, refs: new Set(), connection: null };
    const invalidate = () => { tab.contextId = null; tab.refs.clear(); };
    const connection = new CDPConnection(validateSocketUrl(target.webSocketDebuggerUrl, this.port), {
      WebSocketImpl: this.WebSocketImpl,
      onEvent: (method, params) => {
        if (method === 'Page.frameNavigated' && !params.frame?.parentId) { tab.frameId = params.frame?.id || null; invalidate(); }
        if (method === 'Page.navigatedWithinDocument' && params.frameId === tab.frameId) tab.refs.clear();
        if (method === 'Runtime.executionContextsCleared' || (method === 'Runtime.executionContextDestroyed' && params.executionContextId === tab.contextId)) invalidate();
      },
    });
    tab.connection = connection;
    this.tabsById.set(target.id, tab);
    await connection.connect({ signal });
    await connection.send('Page.enable', {}, { signal });
    await connection.send('Runtime.enable', {}, { signal });
    return tab;
  }

  async world(tab, signal) {
    if (tab.contextId) return tab.contextId;
    const frame = await tab.connection.send('Page.getFrameTree', {}, { signal });
    tab.frameId = frame.frameTree?.frame?.id;
    if (!tab.frameId) throw ownError('无法获取当前网页。');
    const result = await tab.connection.send('Page.createIsolatedWorld', { frameId: tab.frameId, worldName: 'agentdesk-tools', grantUniveralAccess: false }, { signal });
    if (!result.executionContextId) throw ownError('无法创建网页工具上下文。');
    tab.contextId = result.executionContextId;
    return tab.contextId;
  }

  async evaluate(tab, expression, signal, timeoutMs = 10000) {
    const contextId = await this.world(tab, signal);
    const result = await tab.connection.send('Runtime.evaluate', { expression, contextId, returnByValue: true, awaitPromise: true, userGesture: true }, { signal, timeoutMs });
    if (result.exceptionDetails) throw ownError(`网页操作失败：${String(result.exceptionDetails.exception?.description || result.exceptionDetails.text || '页面状态已变化').slice(0, 350)}`);
    return result.result?.value;
  }

  async snapshot(tab, signal) {
    const prefix = `s${++this.generation}`;
    const result = await this.evaluate(tab, SNAPSHOT_SCRIPT(prefix), signal);
    if (!result || !Array.isArray(result.elements)) throw ownError('无法读取网页快照。');
    tab.refs = new Set(result.elements.map(e => e.ref));
    return { tabId: tab.id, ...result };
  }

  target(params, tab) {
    if (params.ref !== undefined) {
      if (typeof params.ref !== 'string' || !tab.refs.has(params.ref)) throw ownError('页面引用已过期或不存在，请先重新获取 snapshot。');
      return selectionScript({ ref: params.ref });
    }
    if (typeof params.selector !== 'string' || !params.selector.trim() || params.selector.length > 2048) throw ownError('请提供当前 snapshot 的 ref 或有效 CSS selector。');
    return selectionScript({ selector: params.selector });
  }

  async waitReady(tab, signal) {
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline) {
      checkAbort(signal);
      try {
        const state = await this.evaluate(tab, 'document.readyState', signal, 2500);
        if (state === 'interactive' || state === 'complete') return true;
      } catch (error) {
        if (error.name === 'AbortError') throw error;
        if (!/context|Context|frame|Frame|navigation|navigat|页面状态/.test(error.message)) throw error;
        tab.contextId = null;
      }
      await delay(150, signal);
    }
    return false;
  }

  async perform(params, signal) {
    const action = params.action;
    if (!['navigate', 'snapshot', 'click', 'fill', 'press', 'screenshot', 'tabs', 'close'].includes(action)) throw ownError('不支持的浏览器动作。可用动作：navigate、snapshot、click、fill、press、screenshot、tabs、close。');
    const url = action === 'navigate' ? validateBrowserUrl(params.url) : null;
    if (action === 'tabs') {
      const tabs = await this.listTabs(signal);
      return { tabs: tabs.map(t => ({ tabId: t.id, title: String(t.title || '').slice(0, 500), url: String(t.url || '').slice(0, 8192), active: t.id === this.activeTabId })) };
    }
    const tab = await this.tab(params.tabId, signal);
    if (action === 'snapshot') return this.snapshot(tab, signal);
    if (action === 'navigate') {
      tab.refs.clear(); tab.contextId = null;
      const result = await tab.connection.send('Page.navigate', { url }, { signal, timeoutMs: 20000 });
      if (result.errorText) throw ownError(`网页导航失败：${String(result.errorText).slice(0, 240)}`);
      const ready = await this.waitReady(tab, signal);
      return { action, ready, ...await this.snapshot(tab, signal) };
    }
    if (action === 'click') {
      const selection = this.target(params, tab);
      const point = await this.evaluate(tab, `(() => { ${targetValidation(selection)} target.scrollIntoView({block:'center',inline:'center',behavior:'instant'}); const rect = target.getBoundingClientRect(); const left = Math.max(0,rect.left), right = Math.min(innerWidth,rect.right), top = Math.max(0,rect.top), bottom = Math.min(innerHeight,rect.bottom); if (right <= left || bottom <= top) throw new Error('页面元素不可见。'); const x=(left+right)/2,y=(top+bottom)/2,hit=document.elementFromPoint(x,y); if (!hit || !(hit===target || target.contains(hit))) throw new Error('页面元素被其他内容遮挡，请先检查 snapshot。'); return {x,y}; })()`, signal);
      await tab.connection.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: point.x, y: point.y }, { signal });
      await tab.connection.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: point.x, y: point.y, button: 'left', clickCount: 1 }, { signal });
      // A cancellation after mouse-down must not leave a held button in this profile.
      await tab.connection.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: point.x, y: point.y, button: 'left', clickCount: 1 }, { timeoutMs: 3000 });
      checkAbort(signal);
      await delay(120, signal);
      await this.waitReady(tab, signal);
      return { action, ...await this.snapshot(tab, signal) };
    }
    if (action === 'fill') {
      if (typeof params.text !== 'string' || params.text.length > 100000) throw ownError('填写内容必须是字符串，且不能超过 100000 字符。');
      const selection = this.target(params, tab);
      await this.evaluate(tab, `(() => { ${targetValidation(selection)} const text = ${JSON.stringify(params.text)}; target.scrollIntoView({block:'center',inline:'center',behavior:'instant'}); target.focus(); if (target.isContentEditable) target.textContent = text; else { if (!['INPUT','TEXTAREA','SELECT'].includes(target.tagName) || target.type === 'file' || target.readOnly) throw new Error('该元素不能填写文本。'); const proto = target.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : target.tagName === 'SELECT' ? HTMLSelectElement.prototype : HTMLInputElement.prototype; const setter = Object.getOwnPropertyDescriptor(proto,'value')?.set; if (!setter) throw new Error('无法填写该元素。'); setter.call(target,text); } target.dispatchEvent(new Event('input',{bubbles:true})); target.dispatchEvent(new Event('change',{bubbles:true})); return {filled:true}; })()`, signal);
      return { action, ...await this.snapshot(tab, signal) };
    }
    if (action === 'press') {
      await this.press(tab, params.key, signal);
      await delay(80, signal);
      await this.waitReady(tab, signal);
      return { action, ...await this.snapshot(tab, signal) };
    }
    if (action === 'screenshot') {
      const result = await tab.connection.send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false }, { signal });
      if (typeof result.data !== 'string' || result.data.length > 32 * 1024 * 1024) throw ownError('网页截图为空或超过大小限制。');
      const bytes = Buffer.from(result.data, 'base64');
      if (bytes.length < 8 || bytes.subarray(0, 8).toString('hex') !== '89504e470d0a1a0a') throw ownError('浏览器没有返回有效的 PNG 截图。');
      const artifacts = path.join(this.dataDir, 'artifacts');
      await fs.mkdir(artifacts, { recursive: true, mode: 0o700 });
      const screenshotPath = path.join(artifacts, `browser-${Date.now()}-${randomUUID().slice(0, 8)}.png`);
      await fs.writeFile(screenshotPath, bytes, { mode: 0o600, flag: 'wx' });
      return { action, tabId: tab.id, path: screenshotPath, mimeType: 'image/png', dataURL: `data:image/png;base64,${result.data}` };
    }
    if (action === 'close') {
      await this.browserSocket.send('Target.closeTarget', { targetId: tab.id }, { signal });
      tab.connection.close(); this.tabsById.delete(tab.id);
      if (this.activeTabId === tab.id) this.activeTabId = null;
      return { action, tabId: tab.id, closed: true };
    }
  }

  async press(tab, value, signal) {
    if (typeof value !== 'string' || !value || value.length > 80) throw ownError('请提供有效按键，例如 Enter、Tab、Escape 或 Control+A。');
    const parts = value.split('+');
    const raw = parts.pop();
    let modifiers = 0;
    for (const modifier of parts) {
      const bit = { alt: 1, control: 2, ctrl: 2, meta: 4, command: 4, cmd: 4, shift: 8 }[modifier.toLowerCase()];
      if (!bit) throw ownError('不支持的组合键修饰符。');
      modifiers |= bit;
    }
    const alias = { enter: 'Enter', return: 'Enter', tab: 'Tab', esc: 'Escape', escape: 'Escape', backspace: 'Backspace', delete: 'Delete', arrowup: 'ArrowUp', arrowdown: 'ArrowDown', arrowleft: 'ArrowLeft', arrowright: 'ArrowRight', home: 'Home', end: 'End', pageup: 'PageUp', pagedown: 'PageDown', space: ' ', spacebar: ' ' };
    const key = alias[raw.toLowerCase()] || (/^f(?:[1-9]|1[0-2])$/i.test(raw) ? raw.toUpperCase() : raw);
    if ([...key].length === 1 && !modifiers && key !== ' ') {
      await tab.connection.send('Input.insertText', { text: key }, { signal }); return;
    }
    const keyCodes = { Enter: 13, Tab: 9, Escape: 27, Backspace: 8, Delete: 46, ArrowUp: 38, ArrowDown: 40, ArrowLeft: 37, ArrowRight: 39, Home: 36, End: 35, PageUp: 33, PageDown: 34, ' ': 32 };
    let code = key === ' ' ? 'Space' : key;
    let keyCode = keyCodes[key];
    if (/^[a-z]$/i.test(key)) { code = `Key${key.toUpperCase()}`; keyCode = key.toUpperCase().charCodeAt(0); }
    else if (/^\d$/.test(key)) { code = `Digit${key}`; keyCode = key.charCodeAt(0); }
    else if (/^F\d{1,2}$/.test(key)) keyCode = 111 + Number(key.slice(1));
    if (!keyCode) throw ownError('不支持的按键。文本内容请使用 fill，按键可用 Enter、Tab、Escape 等。');
    const text = !modifiers || modifiers === 8 ? key === 'Enter' ? '\r' : key.length === 1 ? key : undefined : undefined;
    const keyParams = { key, code, modifiers, windowsVirtualKeyCode: keyCode, nativeVirtualKeyCode: keyCode };
    await tab.connection.send('Input.dispatchKeyEvent', { type: text ? 'keyDown' : 'rawKeyDown', ...keyParams, ...(text ? { text, unmodifiedText: text } : {}) }, { signal });
    await tab.connection.send('Input.dispatchKeyEvent', { type: 'keyUp', ...keyParams }, { timeoutMs: 3000 });
    checkAbort(signal);
  }

  async close() {
    this.closed = true;
    this.lifecycle.abort();
    try { if (this.browserSocket && !this.browserSocket.closed) await this.browserSocket.send('Browser.close', {}, { timeoutMs: 1500 }); } catch {}
    for (const tab of this.tabsById.values()) tab.connection.close();
    this.tabsById.clear();
    this.browserSocket?.close();
    this.browserSocket = null;
    try { if (this.process?.exitCode === null) this.process.kill(); } catch {}
    this.process = null; this.port = null;
  }
}
