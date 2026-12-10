import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { BrowserTools, CDPConnection, validateBrowserUrl } from '../src/browser.mjs';

function mockSockets(reply = () => ({})) {
  const instances = [];
  const commands = [];
  class Socket extends EventTarget {
    constructor(url) {
      super(); this.url = url; this.readyState = 0; instances.push(this);
      queueMicrotask(() => { if (this.readyState === 0) { this.readyState = 1; this.dispatchEvent(new Event('open')); } });
    }
    emitMessage(value) { this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(value) })); }
    send(text) {
      const message = JSON.parse(text); commands.push({ ...message, url: this.url });
      const result = reply(message, this);
      if (result !== undefined) queueMicrotask(() => this.emitMessage({ id: message.id, result }));
    }
    close() { if (this.readyState === 3) return; this.readyState = 3; this.dispatchEvent(new Event('close')); }
  }
  return { Socket, instances, commands };
}

async function mockBrowser(t) {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agentdesk-browser-test-'));
  let pageUrl = 'about:blank';
  const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6rwcAAAAASUVORK5CYII=';
  const fake = mockSockets((message, socket) => {
    if (message.method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'frame-main' } } };
    if (message.method === 'Page.createIsolatedWorld') return { executionContextId: 7 };
    if (message.method === 'Runtime.evaluate') {
      const expression = message.params.expression;
      new vm.Script(expression); // Real parser verifies escaping of arbitrary fill text/selector strings.
      if (expression === 'document.readyState') return { result: { value: 'complete' } };
      if (expression.includes('const elements = [];')) {
        const prefix = JSON.parse(expression.match(/const prefix = ("[^"]+");/)[1]);
        return { result: { value: { title: 'Fixture page', url: pageUrl, text: 'Fixture text', textTruncated: false, elements: [{ ref: `${prefix}-e1`, tag: 'input', selector: '#query', text: 'Query' }] } } };
      }
      if (expression.includes('return {x,y}')) return { result: { value: { x: 60, y: 80 } } };
      return { result: { value: { filled: true } } };
    }
    if (message.method === 'Page.navigate') {
      pageUrl = message.params.url;
      queueMicrotask(() => socket.emitMessage({ method: 'Page.frameNavigated', params: { frame: { id: 'frame-main', url: pageUrl } } }));
      return { frameId: 'frame-main', loaderId: 'loader-1' };
    }
    if (message.method === 'Page.captureScreenshot') return { data: png };
    if (message.method === 'Target.closeTarget') return { success: true };
    return {};
  });
  const child = new EventEmitter(); child.exitCode = null; child.killed = false;
  child.kill = () => { if (!child.killed) { child.killed = true; child.exitCode = 0; child.emit('exit', 0); } return true; };
  let launch;
  const browser = new BrowserTools({
    dataDir, executable: process.execPath,
    spawnImpl: (file, args, options) => {
      launch = { file, args, options };
      fs.writeFile(path.join(dataDir, 'browser-profile', 'DevToolsActivePort'), '45678\n/devtools/browser/owned\n').catch(() => {});
      return child;
    },
    fetchImpl: async (url, options) => {
      assert.ok(url.startsWith('http://127.0.0.1:45678/'));
      assert.equal(options.redirect, 'error');
      const route = new URL(url).pathname;
      if (route === '/json/version') return { ok: true, json: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:45678/devtools/browser/owned' }) };
      if (route === '/json/list') return { ok: true, json: async () => [{ id: 'tab-1', type: 'page', title: 'Fixture page', url: pageUrl, webSocketDebuggerUrl: 'ws://127.0.0.1:45678/devtools/page/tab-1' }] };
      throw new Error('Unexpected mocked endpoint');
    },
    WebSocketImpl: fake.Socket,
  });
  t.after(async () => { await browser.close(); await fs.rm(dataDir, { recursive: true, force: true }); });
  return { browser, fake, dataDir, png, get launch() { return launch; } };
}

test('browser navigation accepts normal web URLs and rejects script/file/credential URLs', () => {
  assert.equal(validateBrowserUrl('https://example.test/a?q=1'), 'https://example.test/a?q=1');
  assert.equal(validateBrowserUrl('http://127.0.0.1:3221'), 'http://127.0.0.1:3221/');
  assert.equal(validateBrowserUrl('about:blank'), 'about:blank');
  for (const url of ['javascript:alert(1)', 'file:///C:/secret.txt', 'data:text/html,a', 'about:config', 'https://user:password@example.test', 'not a URL', null]) assert.throws(() => validateBrowserUrl(url));
});

test('CDP correlates replies and never replays commands after timeout', async () => {
  const fake = mockSockets(message => message.method === 'Test.never' ? undefined : { method: message.method });
  const client = new CDPConnection('ws://127.0.0.1:45678/devtools/page/test', { WebSocketImpl: fake.Socket });
  await client.connect();
  const results = await Promise.all([client.send('Test.one'), client.send('Test.two')]);
  assert.deepEqual(results, [{ method: 'Test.one' }, { method: 'Test.two' }]);
  await assert.rejects(client.send('Test.never', {}, { timeoutMs: 15 }), /不会自动重试/);
  assert.equal(fake.commands.filter(c => c.method === 'Test.never').length, 1);
  assert.equal(client.pending.size, 0);
  client.close();
});

test('CDP cancellation clears pending state and disconnect rejects outstanding operations', async () => {
  const fake = mockSockets(() => undefined);
  const client = new CDPConnection('ws://127.0.0.1:45678/devtools/page/test', { WebSocketImpl: fake.Socket });
  await client.connect();
  const controller = new AbortController();
  const pending = client.send('Test.wait', {}, { signal: controller.signal });
  controller.abort();
  await assert.rejects(pending, { name: 'AbortError' });
  assert.equal(client.pending.size, 0);
  const disconnected = client.send('Test.disconnect');
  fake.instances[0].close();
  await assert.rejects(disconnected, /连接已关闭/);
  assert.equal(client.pending.size, 0);
});

test('independent browser uses its own profile and isolates DOM execution', async t => {
  const fixture = await mockBrowser(t);
  const result = await fixture.browser.run({ action: 'navigate', url: 'https://example.test/' });
  assert.equal(result.tabId, 'tab-1');
  assert.equal(result.url, 'https://example.test/');
  assert.equal(result.elements[0].ref, 's1-e1');
  assert.ok(fixture.launch.args.includes('--remote-debugging-port=0'));
  assert.ok(fixture.launch.args.includes('--remote-debugging-address=127.0.0.1'));
  assert.ok(fixture.launch.args.includes(`--user-data-dir=${path.join(fixture.dataDir, 'browser-profile')}`));
  assert.ok(!fixture.launch.args.some(a => a.includes('no-sandbox') || a.includes('disable-web-security')));
  const isolated = fixture.fake.commands.find(c => c.method === 'Page.createIsolatedWorld');
  assert.equal(isolated.params.grantUniveralAccess, false);
  const evaluated = fixture.fake.commands.filter(c => c.method === 'Runtime.evaluate');
  assert.ok(evaluated.every(c => c.params.contextId === 7));
});

test('snapshot refs become invalid on a new snapshot and navigation events', async t => {
  const { browser, fake } = await mockBrowser(t);
  const first = await browser.run({ action: 'snapshot' });
  const second = await browser.run({ action: 'snapshot' });
  assert.notEqual(first.elements[0].ref, second.elements[0].ref);
  await assert.rejects(browser.run({ action: 'click', ref: first.elements[0].ref }), /引用已过期/);
  const page = fake.instances.find(s => s.url.includes('/page/'));
  page.emitMessage({ method: 'Page.frameNavigated', params: { frame: { id: 'new-frame', url: 'https://example.test/other' } } });
  await assert.rejects(browser.run({ action: 'fill', ref: second.elements[0].ref, text: 'text' }), /引用已过期/);
  assert.equal(fake.commands.filter(c => c.method === 'Input.dispatchMouseEvent').length, 0);
});

test('fill quotes user text and selector as data, and press sends paired key events', async t => {
  const { browser, fake } = await mockBrowser(t);
  const text = "'\"`); throw new Error('injected'); //\n中文 ${process.env.TOKEN}";
  await browser.run({ action: 'fill', selector: '#query', text });
  const fill = fake.commands.find(c => c.method === 'Runtime.evaluate' && c.params.expression.includes('const text ='));
  assert.ok(fill.params.expression.includes(`const text = ${JSON.stringify(text)};`));
  assert.ok(fill.params.expression.includes('document.querySelector("#query")'));
  await browser.run({ action: 'press', key: 'Control+A' });
  const keyEvents = fake.commands.filter(c => c.method === 'Input.dispatchKeyEvent');
  assert.deepEqual(keyEvents.map(c => c.params.type), ['rawKeyDown', 'keyUp']);
  assert.equal(keyEvents[0].params.modifiers, 2);
  assert.equal(keyEvents[0].params.code, 'KeyA');
});

test('screenshot stays under artifacts and returns image data separately', async t => {
  const { browser, dataDir, png } = await mockBrowser(t);
  const result = await browser.run({ action: 'screenshot' });
  assert.equal(path.dirname(result.path), path.join(dataDir, 'artifacts'));
  assert.equal(result.mimeType, 'image/png');
  assert.equal(result.dataURL, `data:image/png;base64,${png}`);
  assert.deepEqual(await fs.readFile(result.path), Buffer.from(png, 'base64'));
});

test('unrecognized actions and invalid URLs do not start a browser', async t => {
  const fixture = await mockBrowser(t);
  await assert.rejects(fixture.browser.run({ action: 'evaluate', expression: '1+1' }), /不支持/);
  await assert.rejects(fixture.browser.run({ action: 'navigate', url: 'file:///tmp/secret' }), /仅支持/);
  assert.equal(fixture.launch, undefined);
});
