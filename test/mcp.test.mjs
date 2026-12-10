import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { McpManager } from '../src/mcp.mjs';

async function temporary(t) {
  const root = await mkdtemp(path.join(os.tmpdir(), 'agentdesk-mcp-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

async function server(t, handler) {
  const instance = http.createServer((req, res) => Promise.resolve(handler(req, res)).catch(() => { res.writeHead(500); res.end(); }));
  instance.listen(0, '127.0.0.1');
  await once(instance, 'listening');
  t.after(async () => { instance.closeAllConnections(); await new Promise(resolve => instance.close(resolve)); });
  return `http://127.0.0.1:${instance.address().port}`;
}

async function body(req) {
  let text = '';
  for await (const chunk of req) text += chunk;
  return text ? JSON.parse(text) : null;
}

function json(res, value, headers = {}) { res.writeHead(200, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(value)); }
function result(res, message, value, headers) { json(res, { jsonrpc: '2.0', id: message.id, result: value }, headers); }
function initialize(res, message, headers, instructions) { result(res, message, { protocolVersion: '2025-03-26', capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'mock', version: '1' }, ...(instructions === undefined ? {} : { instructions }) }, headers); }
function tool(name, extra = {}) { return { name, description: `测试工具 ${name}`, inputSchema: { type: 'object', properties: { text: { type: 'string' } } }, ...extra }; }

async function manager(t, root, config, options = {}) {
  const configPath = path.join(root, `config-${Math.random().toString(36).slice(2)}.json`);
  await writeFile(configPath, JSON.stringify({ mcpServers: config }));
  const instance = new McpManager({ configPath, cwd: root, timeoutMs: 2000, ...options });
  t.after(() => instance.close());
  return instance;
}

test('HTTP initialization, session headers, pagination, JSON/SSE results, notifications and resources', async t => {
  const root = await temporary(t);
  const calls = [], notices = [];
  const instructions = '服务协议说明：保留稳定的 reply_key。' + '协议正文'.repeat(9000);
  let deleted = false;
  const url = await server(t, async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer PRIVATE_MOCK_TOKEN');
    if (req.method === 'DELETE') { deleted = true; assert.equal(req.headers['mcp-session-id'], 'mock-session'); res.writeHead(204); res.end(); return; }
    if (req.method === 'GET') {
      assert.equal(req.headers['mcp-session-id'], 'mock-session');
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('event: message\r\ndata: {"jsonrpc":"2.0","method":"notifications/resources/updated","params":{"uri":"mock://a"}}\r\n\r\n');
      return;
    }
    const message = await body(req);
    calls.push(message.method || 'client-response');
    assert.match(req.headers.accept, /application\/json/);
    if (message.method === 'initialize') { initialize(res, message, { 'Mcp-Session-Id': 'mock-session' }, instructions); return; }
    assert.equal(req.headers['mcp-session-id'], 'mock-session');
    assert.equal(req.headers['mcp-protocol-version'], '2025-03-26');
    if (!message.id) { res.writeHead(202); res.end(); return; }
    if (message.method === 'tools/list') {
      result(res, message, message.params.cursor ? { tools: [tool('echo/tool')] } : { tools: [tool('echo.tool', { annotations: { readOnlyHint: true, privateExtra: 'not-exported' } })], nextCursor: 'page2' });
    } else if (message.method === 'tools/call') {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(': keepalive\n\n');
      res.write('event: message\ndata: {"jsonrpc":"2.0","method":"notifications/progress","params":{"progress":1}}\n\n');
      res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: { content: [{ type: 'text', text: message.params.arguments.text }] } })}\n\n`);
    } else if (message.method === 'resources/list') result(res, message, { resources: [{ uri: 'mock://a', name: 'a' }] });
    else if (message.method === 'resources/read') result(res, message, { contents: [{ uri: message.params.uri, text: 'resource-data' }] });
    else { res.writeHead(202); res.end(); }
  });
  const m = await manager(t, root, { 'qqbot-mcp': { serverUrl: `${url}/mcp`, headers: { Authorization: 'Bearer ${MCP_TEST_TOKEN}' } } }, { env: { ...process.env, MCP_TEST_TOKEN: 'PRIVATE_MOCK_TOKEN' } });
  m.on('notification', value => notices.push(value));
  await m.start();
  assert.deepEqual(m.status, [{ name: 'qqbot-mcp', status: 'ready', toolsCount: 2 }]);
  assert.deepEqual(m.serverInstructions(), [{ server: 'qqbot-mcp', instructions: instructions.slice(0, 32_000) }]);
  assert.deepEqual(m.serverInstructions('qqbot-mcp'), m.serverInstructions());
  assert.deepEqual(m.serverInstructions('not-connected'), []);
  assert.doesNotMatch(JSON.stringify(m.status), /reply_key|instructions/);
  const tools = m.listTools();
  assert.equal(tools.length, 2);
  assert.notEqual(tools[0].name, tools[1].name, 'sanitization collisions retain distinct stable mappings');
  for (const item of tools) { assert.ok(item.name.length <= 64); assert.match(item.name, /^mcp_[A-Za-z0-9_-]+$/); }
  assert.deepEqual(tools[0].annotations, { readOnlyHint: true });
  assert.equal(m.toolDefinitions[0].type, 'function');
  assert.equal(m.toolDefinitions[0].strict, false);
  assert.equal((await m.call(tools[0].name, { text: 'hello' })).content[0].text, 'hello');
  assert.equal((await m.serverTool('qqbot-mcp', 'echo/tool', { text: 'second' })).content[0].text, 'second');
  assert.equal((await m.listResources('qqbot-mcp')).resources[0].uri, 'mock://a');
  assert.equal((await m.readResource('qqbot-mcp', 'mock://a')).contents[0].text, 'resource-data');
  assert.ok(notices.some(n => n.method === 'notifications/resources/updated'));
  assert.ok(notices.some(n => n.method === 'notifications/progress'));
  assert.equal(calls.filter(value => value === 'tools/call').length, 2);
  assert.doesNotMatch(JSON.stringify({ status: m.status, tools: m.listTools(), manager: m }), /PRIVATE_MOCK_TOKEN|Authorization|serverUrl/);
  tools[0].inputSchema.properties.text.type = 'number';
  assert.equal(m.listTools()[0].inputSchema.properties.text.type, 'string', 'public metadata cannot modify the internal schema');
  await m.close();
  assert.equal(deleted, true);
  assert.equal(m.status[0].status, 'closed');
  assert.deepEqual(m.serverInstructions(), []);
});

test('legacy SSE negotiates only initialization and carries subsequent RPC over the announced endpoint', async t => {
  const root = await temporary(t);
  let stream, fallbackPosts = 0, calls = 0;
  const url = await server(t, async (req, res) => {
    if (req.url === '/sse' && req.method === 'POST') { fallbackPosts += 1; res.writeHead(405); res.end(); return; }
    if (req.url === '/sse' && req.method === 'GET') {
      stream = res;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('event: endpoint\ndata: /messages?sessionId=private-session\n\n');
      return;
    }
    assert.equal(req.url, '/messages?sessionId=private-session');
    const message = await body(req);
    res.writeHead(202); res.end();
    if (!message.id) return;
    let value;
    if (message.method === 'initialize') value = { protocolVersion: '2024-11-05', capabilities: { tools: {} } };
    else if (message.method === 'tools/list') value = { tools: [tool('legacy_echo')] };
    else if (message.method === 'tools/call') { calls += 1; value = { content: [{ type: 'text', text: message.params.arguments.text }] }; }
    stream.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id: message.id, result: value })}\n\n`);
  });
  const m = await manager(t, root, { legacy: { url: `${url}/sse` } });
  await m.start();
  assert.equal(m.status[0].status, 'ready');
  assert.equal(fallbackPosts, 1);
  assert.equal((await m.serverTool('legacy', 'legacy_echo', { text: 'old-protocol' })).content[0].text, 'old-protocol');
  assert.equal(calls, 1);
  await m.close();
});

test('stdio uses JSONL, expands configured environment, ignores stderr, and refuses unsolicited execution', async t => {
  const root = await temporary(t);
  const script = path.join(root, 'mock-stdio.mjs');
  await writeFile(script, `
    import readline from 'node:readline';
    const send = value => process.stdout.write(JSON.stringify(value) + '\\n');
    process.stderr.write('PRIVATE_STDERR_SENTINEL\\n');
    const input = readline.createInterface({input:process.stdin});
    input.on('line', line => {
      const m = JSON.parse(line);
      if (m.id === 'server-sampling') { send({jsonrpc:'2.0',method:'test/refused',params:{code:m.error?.code}}); return; }
      if (!m.id) {
        if (m.method === 'notifications/initialized') send({jsonrpc:'2.0',id:'server-sampling',method:'sampling/createMessage',params:{messages:[]}});
        return;
      }
      let result;
      if (m.method === 'initialize') result = {protocolVersion:'2025-03-26',capabilities:{tools:{}}};
      if (m.method === 'tools/list') result = {tools:[{name:'echo',description:'echo',inputSchema:{type:'object',properties:{}}}]};
      if (m.method === 'tools/call') result = {content:[{type:'text',text:process.env.MOCK_VALUE + ':' + process.argv[2]}]};
      send({jsonrpc:'2.0',id:m.id,result});
    });
    input.on('close', () => process.exit(0));
  `);
  const notices = [];
  const m = await manager(t, root, { local: { command: '${MOCK_NODE}', args: [script, '${MOCK_ARG}'], env: { MOCK_VALUE: '${TEST_VALUE}', MOCK_ARG: 'argument' } } }, { env: { ...process.env, MOCK_NODE: process.execPath, TEST_VALUE: 'in-memory-value' } });
  m.on('notification', value => notices.push(value));
  await m.start();
  assert.equal(m.status[0].status, 'ready');
  const value = await m.serverTool('local', 'echo', {});
  assert.equal(value.content[0].text, 'in-memory-value:argument');
  assert.ok(notices.some(n => n.method === 'test/refused' && n.params.code === -32601));
  assert.doesNotMatch(JSON.stringify(m.status), /PRIVATE_STDERR_SENTINEL|in-memory-value/);
  await m.close();
});

test('unknown outcome timeout and explicit cancellation never repeat a tool invocation', async t => {
  const root = await temporary(t);
  let calls = 0, cancellations = 0;
  const url = await server(t, async (req, res) => {
    if (req.method === 'GET') { res.writeHead(405); res.end(); return; }
    const message = await body(req);
    if (message.method === 'initialize') return initialize(res, message);
    if (message.method === 'tools/list') return result(res, message, { tools: [tool('slow')] });
    if (message.method === 'tools/call') { calls += 1; res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write(': waiting\n\n'); return; }
    if (message.method === 'notifications/cancelled') cancellations += 1;
    res.writeHead(202); res.end();
  });
  const m = await manager(t, root, { test: { url } });
  await m.start();
  await assert.rejects(m.serverTool('test', 'slow', {}, { timeoutMs: 60 }), error => error.code === 'TIMEOUT' && error.uncertain === true);
  assert.equal(calls, 1);
  const controller = new AbortController();
  const request = m.serverTool('test', 'slow', {}, { signal: controller.signal });
  setTimeout(() => controller.abort(), 40);
  await assert.rejects(request, error => error.code === 'ABORTED' && error.uncertain === true);
  assert.equal(calls, 2);
  await new Promise(resolve => setTimeout(resolve, 30));
  assert.ok(cancellations >= 1);
  assert.equal(calls, 2);
});

test('RPC error bodies, HTTP bodies, and failed command paths never leak through public errors', async t => {
  const root = await temporary(t);
  let count = 0;
  const url = await server(t, async (req, res) => {
    if (req.method === 'GET') { res.writeHead(405); res.end(); return; }
    const message = await body(req);
    if (message.method === 'initialize') return initialize(res, message);
    if (message.method === 'tools/list') return result(res, message, { tools: [tool('fail')] });
    if (message.method === 'tools/call') {
      count += 1;
      if (count === 1) json(res, { jsonrpc: '2.0', id: message.id, error: { code: -32099, message: 'UPSTREAM_SECRET_SENTINEL', data: { token: 'ANOTHER_SECRET' } } });
      else { res.writeHead(503); res.end('UPSTREAM_HTTP_SECRET_SENTINEL'); }
      return;
    }
    res.writeHead(202); res.end();
  });
  const m = await manager(t, root, {
    remote: { url },
    missing: { command: path.join(root, 'SECRET_COMMAND_SENTINEL-no-such-executable') },
    disabled: { command: 'does-not-run', disabled: true },
  });
  await m.start();
  assert.equal(m.status.find(s => s.name === 'missing').status, 'error');
  assert.equal(m.status.find(s => s.name === 'disabled').status, 'disabled');
  assert.doesNotMatch(JSON.stringify(m.status), /SECRET_COMMAND_SENTINEL/);
  for (let i = 0; i < 2; i += 1) await assert.rejects(m.serverTool('remote', 'fail', {}), error => {
    assert.doesNotMatch(error.message + JSON.stringify(error), /SECRET|ANOTHER/);
    assert.ok(['RPC_ERROR', 'HTTP_STATUS'].includes(error.code));
    return true;
  });
  assert.equal(count, 2);
});

test('redirects and cross-origin legacy endpoints cannot receive configured credentials', async t => {
  const root = await temporary(t);
  let otherRequests = 0;
  const target = await server(t, async (req, res) => { otherRequests += 1; res.writeHead(200); res.end(); });
  const redirect = await server(t, async (req, res) => { res.writeHead(302, { Location: target }); res.end(); });
  const legacy = await server(t, async (req, res) => {
    if (req.method === 'POST') { res.writeHead(405); res.end(); return; }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.end(`event: endpoint\ndata: ${target}/messages\n\n`);
  });
  const m = await manager(t, root, {
    redirect: { url: redirect, headers: { Authorization: 'Bearer PRIVATE_TOKEN' } },
    legacy: { url: legacy, headers: { Authorization: 'Bearer PRIVATE_TOKEN' } },
  });
  await m.start();
  assert.equal(otherRequests, 0);
  assert.ok(m.status.every(s => s.status === 'error'));
  assert.doesNotMatch(JSON.stringify(m.status), /PRIVATE_TOKEN/);
});

test('tool pagination cycles and missing variables fail visibly without retrying', async t => {
  const root = await temporary(t);
  let pages = 0;
  const url = await server(t, async (req, res) => {
    if (req.method === 'GET') { res.writeHead(405); res.end(); return; }
    const message = await body(req);
    if (message.method === 'initialize') return initialize(res, message);
    if (message.method === 'tools/list') { pages += 1; return result(res, message, { tools: [], nextCursor: 'same' }); }
    res.writeHead(202); res.end();
  });
  const m = await manager(t, root, { cycle: { url }, variable: { url, headers: { Authorization: '${UNSET_AGENTDESK_MCP_TEST_VARIABLE}' } } }, { env: {} });
  await m.start();
  assert.equal(pages, 2);
  assert.ok(m.status.every(s => s.status === 'error'));
  assert.equal(m.listTools().length, 0);
  await assert.rejects(m.call('unknown', {}), error => error.code === 'UNKNOWN_TOOL');
});

test('missing config is allowed and invalid config errors omit its contents', async t => {
  const root = await temporary(t);
  const absent = new McpManager({ configPath: path.join(root, 'absent.json'), cwd: root });
  assert.deepEqual(await absent.start(), []);
  await absent.close();
  const bad = path.join(root, 'bad.json');
  await writeFile(bad, '{"SECRET_BAD_CONFIG"');
  const broken = new McpManager({ configPath: bad, cwd: root });
  await assert.rejects(broken.start(), error => error.code === 'INVALID_CONFIG' && !error.message.includes('SECRET_BAD_CONFIG'));
  await broken.close();
});

test('expired sessions disconnect without reinitializing or replaying the tool call', async t => {
  const root = await temporary(t);
  let initializations = 0, calls = 0;
  const url = await server(t, async (req, res) => {
    if (req.method === 'GET' || req.method === 'DELETE') { res.writeHead(405); res.end(); return; }
    const message = await body(req);
    if (message.method === 'initialize') { initializations += 1; return initialize(res, message, { 'mcp-session-id': 'expires' }); }
    if (message.method === 'tools/list') return result(res, message, { tools: [tool('once')] });
    if (message.method === 'tools/call') { calls += 1; res.writeHead(404); res.end(); return; }
    res.writeHead(202); res.end();
  });
  const m = await manager(t, root, { remote: { url } });
  await m.start();
  await assert.rejects(m.serverTool('remote', 'once', {}), error => error.code === 'SESSION_EXPIRED');
  assert.equal(m.status[0].status, 'disconnected');
  assert.equal(m.toolDefinitions.length, 0);
  await assert.rejects(m.serverTool('remote', 'once', {}), error => error.code === 'NOT_CONNECTED');
  assert.equal(initializations, 1);
  assert.equal(calls, 1);
});
