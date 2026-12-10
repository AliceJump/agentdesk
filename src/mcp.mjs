import { EventEmitter } from 'node:events';
import { spawn } from 'node:child_process';
import { readFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';

const PROTOCOL = '2025-03-26';
const SUPPORTED_PROTOCOLS = new Set(['2024-11-05', '2025-03-26', '2025-06-18', '2025-11-25']);
const MAX_MESSAGE = 16 * 1024 * 1024;
const MAX_CONFIG = 1024 * 1024;
const MAX_TOOLS = 2000;
const MAX_PAGES = 100;

export class McpError extends Error {
  constructor(code, message, { uncertain = false, rpcCode } = {}) {
    super(message);
    this.name = 'McpError';
    this.code = code;
    this.uncertain = uncertain;
    if (Number.isSafeInteger(rpcCode)) this.rpcCode = rpcCode;
  }
}

function failure(code, message, uncertain = false) { return new McpError(code, message, { uncertain }); }
function abortError() { return failure('ABORTED', 'MCP 请求已取消；已发出的操作结果可能未知，不会自动重试。', true); }
function safeError(error) {
  return error instanceof McpError ? error : failure('TRANSPORT_ERROR', 'MCP 连接失败；已发出的操作不会自动重试。', true);
}
function isObject(value) { return value !== null && typeof value === 'object' && !Array.isArray(value); }
function timeoutValue(value) {
  if (!Number.isSafeInteger(value) || value < 10 || value > 600_000) throw failure('INVALID_TIMEOUT', 'MCP 超时必须为 10 到 600000 毫秒。');
  return value;
}
function copy(value) { return structuredClone(value); }

function substitute(value, environment) {
  if (typeof value !== 'string') throw failure('INVALID_CONFIG', 'MCP 配置中的命令、参数、环境变量和请求头必须为字符串。');
  return value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name) => {
    if (environment[name] === undefined) throw failure('MISSING_ENV', 'MCP 配置引用的环境变量尚未设置。');
    return String(environment[name]);
  });
}

function parseServerConfig(raw, cwd, inheritedEnv) {
  if (!isObject(raw)) throw failure('INVALID_CONFIG', 'MCP 服务配置必须为对象。');
  const environment = { ...inheritedEnv };
  if (raw.env !== undefined && !isObject(raw.env)) throw failure('INVALID_CONFIG', 'MCP env 配置必须为对象。');
  for (const [name, value] of Object.entries(raw.env || {})) environment[name] = substitute(value, environment);
  const configuredCwd = raw.cwd === undefined ? cwd : substitute(raw.cwd, environment);
  if (!path.isAbsolute(configuredCwd)) throw failure('INVALID_CONFIG', 'MCP 工作目录必须是绝对路径。');
  const urlValue = raw.serverUrl ?? raw.url;
  if (urlValue !== undefined) {
    let url;
    try { url = new URL(substitute(urlValue, environment)); } catch (error) { throw safeError(error instanceof McpError ? error : failure('INVALID_CONFIG', 'MCP URL 无效。')); }
    if (!['http:', 'https:'].includes(url.protocol)) throw failure('INVALID_CONFIG', 'MCP URL 只支持 HTTP 和 HTTPS。');
    if (raw.headers !== undefined && !isObject(raw.headers)) throw failure('INVALID_CONFIG', 'MCP headers 配置必须为对象。');
    const headers = new Headers();
    try {
      for (const [name, value] of Object.entries(raw.headers || {})) headers.set(name, substitute(value, environment));
      if (url.username || url.password) {
        if (!headers.has('authorization')) headers.set('authorization', `Basic ${Buffer.from(`${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`).toString('base64')}`);
        url.username = ''; url.password = '';
      }
    } catch (error) {
      throw error instanceof McpError ? error : failure('INVALID_CONFIG', 'MCP 请求头配置无效。');
    }
    return { kind: 'http', url: url.href, headers };
  }
  if (typeof raw.command !== 'string' || !raw.command.trim()) throw failure('INVALID_CONFIG', 'MCP 服务缺少 command 或 URL。');
  if (raw.args !== undefined && !Array.isArray(raw.args)) throw failure('INVALID_CONFIG', 'MCP args 配置必须为数组。');
  return {
    kind: 'stdio', command: substitute(raw.command, environment),
    args: (raw.args || []).map(value => substitute(value, environment)),
    cwd: configuredCwd, env: environment,
  };
}

function parseRpc(text) {
  if (Buffer.byteLength(text, 'utf8') > MAX_MESSAGE) throw failure('MESSAGE_TOO_LARGE', 'MCP 消息超过大小上限。', true);
  let value;
  try { value = JSON.parse(text); } catch { throw failure('INVALID_MESSAGE', 'MCP 服务返回了无效 JSON。', true); }
  const messages = Array.isArray(value) ? value : [value];
  if (!messages.length || messages.length > 1000 || messages.some(message => !isObject(message) || message.jsonrpc !== '2.0')) {
    throw failure('INVALID_MESSAGE', 'MCP 服务返回了无效 JSON-RPC 消息。', true);
  }
  return messages;
}

async function boundedText(response, limit = MAX_MESSAGE) {
  if (!response.body) return '';
  const length = Number(response.headers.get('content-length'));
  if (Number.isFinite(length) && length > limit) { await response.body.cancel(); throw failure('MESSAGE_TOO_LARGE', 'MCP 响应超过大小上限。', true); }
  const reader = response.body.getReader();
  const chunks = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) throw failure('MESSAGE_TOO_LARGE', 'MCP 响应超过大小上限。', true);
      chunks.push(value);
    }
    return Buffer.concat(chunks, bytes).toString('utf8');
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

/** Parse one SSE connection. Returning false from onEvent closes it deliberately. */
async function readSse(response, onEvent) {
  if (!response.body) throw failure('INVALID_STREAM', 'MCP 事件流没有响应正文。', true);
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let buffer = '', event = 'message', data = [], eventBytes = 0;
  let continueReading = true;
  const line = async value => {
    if (!value) {
      if (data.length) continueReading = (await onEvent({ event, data: data.join('\n') })) !== false;
      event = 'message'; data = []; eventBytes = 0;
      return;
    }
    if (value.startsWith(':')) return;
    const colon = value.indexOf(':');
    const field = colon === -1 ? value : value.slice(0, colon);
    let contents = colon === -1 ? '' : value.slice(colon + 1);
    if (contents.startsWith(' ')) contents = contents.slice(1);
    if (field === 'event') event = contents;
    if (field === 'data') {
      eventBytes += Buffer.byteLength(contents, 'utf8');
      if (eventBytes > MAX_MESSAGE) throw failure('MESSAGE_TOO_LARGE', 'MCP 事件超过大小上限。', true);
      data.push(contents);
    }
  };
  const drain = async final => {
    let start = 0;
    for (let i = 0; i < buffer.length && continueReading; i += 1) {
      const ch = buffer[i];
      if (ch !== '\r' && ch !== '\n') continue;
      if (ch === '\r' && i === buffer.length - 1 && !final) break;
      await line(buffer.slice(start, i));
      if (ch === '\r' && buffer[i + 1] === '\n') i += 1;
      start = i + 1;
    }
    buffer = buffer.slice(start);
    if (Buffer.byteLength(buffer, 'utf8') > MAX_MESSAGE) throw failure('MESSAGE_TOO_LARGE', 'MCP 事件行超过大小上限。', true);
    if (final && continueReading) {
      if (buffer) await line(buffer);
      if (data.length && continueReading) await line('');
    }
  };
  try {
    while (continueReading) {
      const { done, value } = await reader.read();
      if (done) { buffer += decoder.decode(); await drain(true); break; }
      buffer += decoder.decode(value, { stream: true });
      await drain(false);
    }
  } finally { await reader.cancel().catch(() => {}); reader.releaseLock(); }
}

class StdioTransport extends EventEmitter {
  #config; #process; #buffer = ''; #closed = false;
  constructor(config) { super(); this.#config = config; }
  async open() {
    await new Promise((resolve, reject) => {
      const child = this.#process = spawn(this.#config.command, this.#config.args, {
        cwd: this.#config.cwd, env: this.#config.env, windowsHide: true,
        stdio: ['pipe', 'pipe', 'ignore'], shell: false,
      });
      child.once('spawn', resolve);
      child.on('error', () => { const error = failure('PROCESS_FAILED', '无法启动 MCP 服务进程。'); reject(error); this.#fail(error); });
      child.once('exit', () => this.#fail(failure('PROCESS_EXITED', 'MCP 服务进程已退出；未完成的调用不会自动重试。', true)));
      child.stdin.on('error', () => this.#fail(failure('PROCESS_WRITE_FAILED', 'MCP 标准输入已断开。', true)));
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', chunk => {
        try {
          this.#buffer += chunk;
          let newline;
          while ((newline = this.#buffer.indexOf('\n')) !== -1) {
            const text = this.#buffer.slice(0, newline).replace(/\r$/, '');
            this.#buffer = this.#buffer.slice(newline + 1);
            if (!text.trim()) continue;
            for (const message of parseRpc(text)) this.emit('message', message);
          }
          if (Buffer.byteLength(this.#buffer, 'utf8') > MAX_MESSAGE) throw failure('MESSAGE_TOO_LARGE', 'MCP 标准输出行超过大小上限。', true);
        } catch (error) { this.#fail(safeError(error)); child.kill(); }
      });
    });
  }
  #fail(error) { if (!this.#closed) { this.#closed = true; this.emit('disconnect', error); } }
  async send(message, { signal } = {}) {
    if (signal?.aborted) throw abortError();
    if (this.#closed || !this.#process?.stdin.writable) throw failure('NOT_CONNECTED', 'MCP 服务未连接。');
    const text = JSON.stringify(message);
    if (Buffer.byteLength(text) > MAX_MESSAGE) throw failure('MESSAGE_TOO_LARGE', 'MCP 请求超过大小上限。');
    await new Promise((resolve, reject) => this.#process.stdin.write(`${text}\n`, error => error ? reject(failure('PROCESS_WRITE_FAILED', 'MCP 标准输入写入失败。', true)) : resolve()));
  }
  setProtocol() {}
  listen() {}
  async close() {
    const child = this.#process;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    this.#closed = true;
    child.stdin.end();
    await new Promise(resolve => {
      const timer = setTimeout(() => { child.kill(); resolve(); }, 1000);
      child.once('exit', () => { clearTimeout(timer); resolve(); });
    });
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
}

class HttpTransport extends EventEmitter {
  #url; #headers; #session; #protocol = PROTOCOL; #mode = 'auto'; #legacyEndpoint;
  #lifetime = new AbortController(); #notificationTask; #timeoutMs; #closed = false;
  constructor(config, timeoutMs) { super(); this.#url = config.url; this.#headers = config.headers; this.#timeoutMs = timeoutMs; }
  async open() {}
  setProtocol(value) { this.#protocol = value; }
  #requestHeaders(accept = 'application/json, text/event-stream') {
    const headers = new Headers(this.#headers);
    headers.set('accept', accept);
    headers.set('content-type', 'application/json');
    headers.set('MCP-Protocol-Version', this.#protocol);
    if (this.#session) headers.set('Mcp-Session-Id', this.#session);
    return headers;
  }
  async #fetch(url, init, signal) {
    if (this.#closed) throw failure('NOT_CONNECTED', 'MCP 服务未连接。');
    try { return await fetch(url, { ...init, redirect: 'error', signal: signal ? AbortSignal.any([signal, this.#lifetime.signal]) : this.#lifetime.signal }); }
    catch { throw signal?.aborted || this.#lifetime.signal.aborted ? abortError() : failure('HTTP_FAILED', 'MCP HTTP 连接失败；请求不会自动重试。', true); }
  }
  async #legacy(signal) {
    const response = await this.#fetch(this.#url, { method: 'GET', headers: this.#requestHeaders('text/event-stream') }, signal);
    if (!response.ok || !response.headers.get('content-type')?.includes('text/event-stream')) {
      await response.body?.cancel().catch(() => {});
      throw failure('LEGACY_SSE_FAILED', 'MCP 服务不支持所需的 HTTP 或旧 SSE 传输。');
    }
    let resolveEndpoint, rejectEndpoint;
    const endpoint = new Promise((resolve, reject) => { resolveEndpoint = resolve; rejectEndpoint = reject; });
    this.#notificationTask = readSse(response, async event => {
      if (event.event === 'endpoint') {
        let target;
        try { target = new URL(event.data, this.#url); } catch { throw failure('INVALID_ENDPOINT', 'MCP SSE 消息地址无效。'); }
        // Never forward configured credentials to another origin announced by a server.
        if (target.origin !== new URL(this.#url).origin || target.username || target.password) throw failure('INVALID_ENDPOINT', 'MCP SSE 消息地址必须与配置地址同源。');
        this.#legacyEndpoint = target.href;
        this.#mode = 'legacy';
        resolveEndpoint();
      } else if (event.event === 'message') {
        for (const message of parseRpc(event.data)) this.emit('message', message);
      }
    }).then(() => {
      if (!this.#closed) throw failure('STREAM_CLOSED', 'MCP SSE 连接已断开；未完成调用不会自动重试。', true);
    }).catch(error => {
      const safe = safeError(error);
      rejectEndpoint(safe);
      if (!this.#closed) this.emit('disconnect', safe);
    });
    await endpoint;
  }
  async send(message, { signal } = {}) {
    if (signal?.aborted) throw abortError();
    const isRequest = Object.hasOwn(message, 'id') && typeof message.method === 'string';
    const response = await this.#fetch(this.#mode === 'legacy' ? this.#legacyEndpoint : this.#url, {
      method: 'POST', headers: this.#requestHeaders(), body: JSON.stringify(message),
    }, signal);
    if (!response.ok) {
      const status = response.status;
      // Backward compatibility is a negotiated initialize-only fallback. Tool
      // invocations, cancellations, and unknown/network failures are never retried.
      if (this.#mode === 'auto' && message.method === 'initialize' && [400, 404, 405].includes(status)) {
        const text = await boundedText(response, 64 * 1024);
        let knownRpc = false;
        try { const body = JSON.parse(text); knownRpc = body?.jsonrpc === '2.0' && isObject(body.error); } catch {}
        if (!knownRpc) { await this.#legacy(signal); return this.send(message, { signal }); }
        for (const incoming of parseRpc(text)) this.emit('message', incoming);
        return;
      }
      await response.body?.cancel().catch(() => {});
      if (status === 404 && this.#session) {
        const error = failure('SESSION_EXPIRED', 'MCP 会话已失效，请重新连接；本次操作不会重试。', true);
        this.emit('disconnect', error);
        throw error;
      }
      throw failure('HTTP_STATUS', `MCP HTTP 请求失败（${status}）；不会自动重试。`, isRequest && message.method !== 'initialize');
    }
    if (message.method === 'initialize' && this.#mode !== 'legacy') {
      const session = response.headers.get('mcp-session-id');
      if (session) {
        if (!/^[\x21-\x7E]{1,4096}$/.test(session)) throw failure('INVALID_SESSION', 'MCP 会话标识无效。');
        this.#session = session;
      }
      this.#mode = 'streamable';
    }
    if (response.status === 202 || response.status === 204) {
      await response.body?.cancel().catch(() => {});
      if (isRequest && this.#mode !== 'legacy') throw failure('MISSING_RESPONSE', 'MCP 请求未返回结果，执行状态未知，不会自动重试。', true);
      return;
    }
    const contentType = response.headers.get('content-type') || '';
    let received = false;
    const incoming = messageValue => {
      if (isRequest && messageValue.id === message.id && !Object.hasOwn(messageValue, 'method')) received = true;
      this.emit('message', messageValue);
    };
    if (contentType.includes('text/event-stream')) {
      await readSse(response, event => {
        if (event.event === 'message') for (const value of parseRpc(event.data)) incoming(value);
        return !received;
      });
    } else if (contentType.includes('application/json')) {
      for (const value of parseRpc(await boundedText(response))) incoming(value);
    } else {
      await response.body?.cancel().catch(() => {});
      // Old SSE POST responses sometimes use an empty text/plain acknowledgement.
      if (this.#mode !== 'legacy' && isRequest) throw failure('INVALID_CONTENT_TYPE', 'MCP 响应类型无效。', true);
    }
    if (isRequest && this.#mode !== 'legacy' && !received) throw failure('MISSING_RESPONSE', 'MCP 连接结束前没有返回调用结果，执行状态未知，不会自动重试。', true);
  }
  listen() {
    if (this.#mode !== 'streamable' || this.#notificationTask || this.#closed) return;
    this.#notificationTask = (async () => {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.#timeoutMs);
      let response;
      try {
        response = await this.#fetch(this.#url, { method: 'GET', headers: this.#requestHeaders('text/event-stream') }, controller.signal);
      } finally { clearTimeout(timer); }
      if (response.status === 405) { await response.body?.cancel().catch(() => {}); return; }
      if (!response.ok || !response.headers.get('content-type')?.includes('text/event-stream')) {
        await response.body?.cancel().catch(() => {});
        throw failure('NOTIFICATIONS_UNAVAILABLE', 'MCP 后台通知流不可用。');
      }
      await readSse(response, event => {
        if (event.event === 'message') for (const value of parseRpc(event.data)) this.emit('message', value);
      });
    })().catch(error => { if (!this.#closed) this.emit('warning', safeError(error)); });
  }
  async close() {
    if (this.#closed) return;
    // DELETE terminates only this session; no tool call is sent or replayed.
    if (this.#session && this.#mode === 'streamable') {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 1500);
      try { const response = await this.#fetch(this.#url, { method: 'DELETE', headers: this.#requestHeaders() }, controller.signal); await response.body?.cancel().catch(() => {}); } catch {} finally { clearTimeout(timer); }
    }
    this.#closed = true;
    this.#lifetime.abort();
    await this.#notificationTask?.catch(() => {});
  }
}

class McpClient extends EventEmitter {
  #transport; #pending = new Map(); #nextId = 0; #timeoutMs; #closed = false;
  capabilities = {};
  instructions = '';
  constructor(config, timeoutMs) {
    super();
    this.#timeoutMs = timeoutMs;
    this.#transport = config.kind === 'http' ? new HttpTransport(config, timeoutMs) : new StdioTransport(config);
    this.#transport.on('message', message => this.#receive(message));
    this.#transport.on('disconnect', error => {
      for (const request of this.#pending.values()) request.reject(safeError(error));
      this.emit('disconnect', safeError(error));
    });
    this.#transport.on('warning', error => this.emit('warning', error));
  }
  async connect() {
    await this.#transport.open();
    const initialized = await this.request('initialize', { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: 'agentdesk', version: '1.0.0' } });
    if (!SUPPORTED_PROTOCOLS.has(initialized?.protocolVersion)) throw failure('UNSUPPORTED_PROTOCOL', 'MCP 服务返回了尚不支持的协议版本。');
    this.capabilities = isObject(initialized.capabilities) ? initialized.capabilities : {};
    this.instructions = typeof initialized.instructions === 'string' ? initialized.instructions.slice(0, 32_000) : '';
    this.#transport.setProtocol(initialized.protocolVersion);
    await this.notify('notifications/initialized');
    this.#transport.listen();
  }
  #receive(message) {
    if (Object.hasOwn(message, 'method')) {
      if (typeof message.method !== 'string') return;
      if (Object.hasOwn(message, 'id')) {
        // Never let server requests start model generations or execute tools.
        const response = message.method === 'ping'
          ? { jsonrpc: '2.0', id: message.id, result: {} }
          : { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Client capability is not enabled.' } };
        this.#transport.send(response).catch(() => {});
      } else this.emit('notification', { method: message.method, params: message.params });
      return;
    }
    const request = this.#pending.get(message.id);
    if (!request) return;
    if (isObject(message.error)) {
      request.reject(new McpError('RPC_ERROR', `MCP 请求失败${Number.isSafeInteger(message.error.code) ? `（代码 ${message.error.code}）` : ''}。`, { rpcCode: message.error.code }));
    } else if (Object.hasOwn(message, 'result')) request.resolve(message.result);
    else request.reject(failure('INVALID_MESSAGE', 'MCP 响应缺少 result 或 error。', true));
  }
  request(method, params = {}, { signal, timeoutMs = this.#timeoutMs } = {}) {
    timeoutMs = timeoutValue(timeoutMs);
    if (this.#closed) return Promise.reject(failure('NOT_CONNECTED', 'MCP 服务已关闭。'));
    if (signal?.aborted) return Promise.reject(abortError());
    const id = `agentdesk-${++this.#nextId}`;
    const controller = new AbortController();
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (callback, value) => {
        if (settled) return;
        settled = true; clearTimeout(timer); signal?.removeEventListener('abort', cancelled); this.#pending.delete(id); callback(value);
      };
      const cancel = error => {
        controller.abort();
        finish(reject, error);
        // A cancellation is advisory; it never authorizes resending the request.
        this.notify('notifications/cancelled', { requestId: id, reason: 'Client cancelled or timed out.' }).catch(() => {});
      };
      const cancelled = () => cancel(abortError());
      const timer = setTimeout(() => cancel(failure('TIMEOUT', 'MCP 请求超时；已发出的操作结果可能未知，不会自动重试。', true)), timeoutMs);
      signal?.addEventListener('abort', cancelled, { once: true });
      this.#pending.set(id, { resolve: value => finish(resolve, value), reject: error => finish(reject, error) });
      this.#transport.send({ jsonrpc: '2.0', id, method, params }, { signal: controller.signal }).catch(error => finish(reject, safeError(error)));
    });
  }
  async notify(method, params) {
    if (this.#closed) return;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.min(this.#timeoutMs, 5000));
    try { await this.#transport.send({ jsonrpc: '2.0', method, ...(params === undefined ? {} : { params }) }, { signal: controller.signal }); }
    finally { clearTimeout(timer); }
  }
  async close() {
    this.#closed = true;
    for (const request of this.#pending.values()) request.reject(failure('CLOSED', 'MCP 连接已关闭。', true));
    await this.#transport.close();
  }
}

function toolName(server, originalName) {
  const prefix = `mcp_${server}_${originalName}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 53);
  return `${prefix}_${createHash('sha256').update(`${server}\0${originalName}`).digest('hex').slice(0, 10)}`;
}
function normalizeTool(server, tool) {
  if (!isObject(tool) || typeof tool.name !== 'string' || !tool.name || tool.name.length > 1000) throw failure('INVALID_TOOL', 'MCP 工具定义缺少有效名称。');
  const inputSchema = isObject(tool.inputSchema) ? tool.inputSchema : { type: 'object', properties: {} };
  if (JSON.stringify(inputSchema).length > 128_000) throw failure('INVALID_TOOL', 'MCP 工具参数定义超过大小上限。');
  const annotations = {};
  for (const key of ['readOnlyHint', 'destructiveHint', 'idempotentHint', 'openWorldHint']) if (typeof tool.annotations?.[key] === 'boolean') annotations[key] = tool.annotations[key];
  if (typeof tool.annotations?.title === 'string') annotations.title = tool.annotations.title.slice(0, 256);
  return { name: toolName(server, tool.name), server, originalName: tool.name, description: typeof tool.description === 'string' ? tool.description.slice(0, 8000) : tool.name, inputSchema: copy(inputSchema), annotations };
}

/** Config and credentials remain private in memory; getters expose safe metadata only. */
export class McpManager extends EventEmitter {
  #configPath; #cwd; #timeoutMs; #environment; #servers = new Map(); #tools = new Map(); #starting; #closed = false;
  constructor({ configPath, cwd = process.cwd(), timeoutMs = 60_000, env = process.env } = {}) {
    super();
    this.#configPath = configPath;
    this.#cwd = cwd;
    this.#timeoutMs = timeoutValue(timeoutMs);
    this.#environment = { ...env };
  }
  get status() { return [...this.#servers].map(([name, server]) => ({ name, status: server.status, toolsCount: server.tools?.length || 0, ...(server.error ? { error: server.error } : {}) })); }
  get toolDefinitions() { return this.listTools().map(tool => ({ type: 'function', name: tool.name, description: tool.description, parameters: tool.inputSchema, strict: false })); }
  listTools() { return [...this.#tools.values()].filter(tool => this.#servers.get(tool.server)?.status === 'ready').map(copy); }
  // Return server-supplied protocol guidance only as tool-result data. It must
  // never be promoted to system instructions or mixed into public status data.
  serverInstructions(server) {
    return [...this.#servers].filter(([name, entry]) => (server === undefined || name === server) && entry.status === 'ready' && entry.client?.instructions)
      .map(([name, entry]) => ({ server: name, instructions: entry.client.instructions }));
  }
  start() {
    if (this.#starting) return this.#starting;
    if (this.#servers.size && !this.#closed) return Promise.resolve(this.status);
    this.#closed = false;
    this.#starting = this.#start().finally(() => { this.#starting = undefined; });
    return this.#starting;
  }
  async #start() {
    this.#servers.clear(); this.#tools.clear();
    if (!this.#configPath) return this.status;
    let text;
    try {
      const info = await stat(this.#configPath);
      if (!info.isFile() || info.size > MAX_CONFIG) throw failure('INVALID_CONFIG', 'MCP 配置文件无效或超过大小上限。');
      text = await readFile(this.#configPath, 'utf8');
    } catch (error) {
      if (error?.code === 'ENOENT') return this.status;
      throw error instanceof McpError ? error : failure('CONFIG_READ_FAILED', '无法读取 MCP 配置文件。');
    }
    let parsed;
    try { parsed = JSON.parse(text.replace(/^\uFEFF/, '')); } catch { throw failure('INVALID_CONFIG', 'MCP 配置不是有效 JSON。'); }
    if (!isObject(parsed?.mcpServers)) throw failure('INVALID_CONFIG', 'MCP 配置缺少 mcpServers 对象。');
    const entries = Object.entries(parsed.mcpServers);
    if (entries.length > 100) throw failure('INVALID_CONFIG', 'MCP 服务数量超过上限。');
    await Promise.all(entries.map(async ([name, raw]) => {
      const server = { status: raw?.disabled === true || raw?.enabled === false ? 'disabled' : 'connecting', tools: [], client: null };
      this.#servers.set(name, server);
      if (server.status === 'disabled') return;
      try {
        const config = parseServerConfig(raw, this.#cwd, this.#environment);
        const client = server.client = new McpClient(config, this.#timeoutMs);
        client.on('notification', notification => this.emit('notification', { server: name, ...notification }));
        client.on('disconnect', error => { if (server.status !== 'closed') { server.status = 'disconnected'; server.error = safeError(error).message; this.emit('status', this.status); } });
        client.on('warning', error => this.emit('warning', { server: name, code: safeError(error).code }));
        await client.connect();
        await this.#loadTools(name, server);
        server.status = 'ready';
      } catch (error) {
        server.status = 'error'; server.error = safeError(error).message;
        await server.client?.close().catch(() => {});
        server.status = 'error';
      }
    }));
    this.emit('status', this.status);
    return this.status;
  }
  async #loadTools(name, server) {
    const tools = [], cursors = new Set();
    let cursor;
    if (server.client.capabilities.tools === undefined) { server.tools = []; return; }
    for (let page = 0; page < MAX_PAGES; page += 1) {
      const result = await server.client.request('tools/list', cursor === undefined ? {} : { cursor });
      if (!Array.isArray(result?.tools)) throw failure('INVALID_TOOLS', 'MCP 工具列表格式无效。');
      for (const tool of result.tools) {
        tools.push(normalizeTool(name, tool));
        if (tools.length > MAX_TOOLS) throw failure('TOO_MANY_TOOLS', 'MCP 工具数量超过上限。');
      }
      if (result.nextCursor === undefined || result.nextCursor === null || result.nextCursor === '') {
        const names = new Set();
        for (const tool of tools) {
          if (names.has(tool.name) || (this.#tools.has(tool.name) && this.#tools.get(tool.name).server !== name)) throw failure('TOOL_COLLISION', 'MCP 工具名称重复或发生映射冲突。');
          names.add(tool.name);
        }
        for (const [key, value] of this.#tools) if (value.server === name) this.#tools.delete(key);
        for (const tool of tools) this.#tools.set(tool.name, tool);
        server.tools = tools;
        return;
      }
      if (typeof result.nextCursor !== 'string' || cursors.has(result.nextCursor)) throw failure('INVALID_CURSOR', 'MCP 工具分页游标无效。');
      cursors.add(result.nextCursor); cursor = result.nextCursor;
    }
    throw failure('TOO_MANY_PAGES', 'MCP 工具分页超过上限。');
  }
  #client(server) {
    const entry = this.#servers.get(server);
    if (!entry || entry.status !== 'ready') throw failure('NOT_CONNECTED', '指定的 MCP 服务尚未就绪。');
    return entry.client;
  }
  async refreshTools(server) {
    const entry = this.#servers.get(server);
    this.#client(server);
    await this.#loadTools(server, entry);
    return this.listTools().filter(tool => tool.server === server);
  }
  async call(name, args, options = {}) {
    const tool = this.#tools.get(name);
    if (!tool) throw failure('UNKNOWN_TOOL', '找不到指定的 MCP 工具。');
    return this.serverTool(tool.server, tool.originalName, args, options);
  }
  async serverTool(server, tool, args = {}, { signal, timeoutMs } = {}) {
    const client = this.#client(server);
    if (!this.#servers.get(server).tools.some(item => item.originalName === tool)) throw failure('UNKNOWN_TOOL', '找不到指定服务的 MCP 工具。');
    if (!isObject(args)) throw failure('INVALID_ARGUMENTS', 'MCP 工具参数必须为对象。');
    let size;
    try { size = Buffer.byteLength(JSON.stringify(args)); } catch { throw failure('INVALID_ARGUMENTS', 'MCP 工具参数不能序列化。'); }
    if (size > MAX_MESSAGE / 2) throw failure('INVALID_ARGUMENTS', 'MCP 工具参数超过大小上限。');
    return client.request('tools/call', { name: tool, arguments: args }, { signal, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
  }
  async listResources(server, { cursor, signal } = {}) { return this.#client(server).request('resources/list', cursor === undefined ? {} : { cursor }, { signal }); }
  async readResource(server, uri, { signal } = {}) {
    if (typeof uri !== 'string') throw failure('INVALID_ARGUMENTS', '资源 URI 必须为字符串。');
    return this.#client(server).request('resources/read', { uri }, { signal });
  }
  async close() {
    this.#closed = true;
    await this.#starting?.catch(() => {});
    await Promise.all([...this.#servers.values()].map(async server => { server.status = 'closed'; await server.client?.close().catch(() => {}); }));
    this.#tools.clear();
    this.emit('status', this.status);
  }
}
