import test from 'node:test';
import assert from 'node:assert/strict';
import { ResponsesClient, ApiError } from '../src/api.mjs';

const model = 'test-model';
const message = text => ({ type: 'message', role: 'assistant', status: 'completed', content: [{ type: 'output_text', text }] });
const complete = output => ({ id: 'resp_test', object: 'response', status: 'completed', output, usage: { input_tokens: 100, input_tokens_details: { cached_tokens: 60 }, output_tokens: 4 } });
const frame = event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
const req = extra => ({ threadId: 'thread-stable', model, instructions: 'test instructions', input: [{ role: 'user', content: 'test' }], ...extra });
function client(fetchImpl, keyProvider = async () => 'test-key') { return new ResponsesClient({ baseUrl: 'http://127.0.0.1:3210/v1', keyProvider, fetchImpl }); }
function sse(text) { return new Response(text, { status: 200, headers: { 'content-type': 'text/event-stream' } }); }

test('full context, reasoning state and stable cache-affinity headers accompany every request', async () => {
  const captured = [];
  const history = [
    { role: 'user', content: [{ type: 'input_text', text: 'earlier task' }] },
    { type: 'reasoning', id: 'reason_1', encrypted_content: 'opaque-encrypted-state', summary: [] },
    { type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: '{"path":"a.txt"}', status: 'completed' },
    { type: 'function_call_output', call_id: 'call_1', output: 'saved tool result' },
  ];
  const api = client(async (url, options) => {
    captured.push({ url, headers: options.headers, body: JSON.parse(options.body) });
    return sse(frame({ type: 'response.completed', response: complete([message('done')]) }));
  });
  await api.respond(req({ input: history }));
  await api.respond(req({ input: [...history, { role: 'user', content: 'continue' }] }));
  assert.equal(captured.length, 2);
  for (const request of captured) {
    assert.equal(request.url, 'http://127.0.0.1:3210/v1/responses');
    assert.equal(request.headers['session-id'], 'thread-stable');
    assert.equal(request.headers['thread-id'], 'thread-stable');
    assert.equal(request.body.stream, true);
    assert.equal(request.body.store, false);
    assert.equal(request.body.previous_response_id, undefined);
    assert.equal(request.body.conversation, undefined);
    assert.deepEqual(request.body.input.slice(0, history.length), history);
  }
});

test('SSE EOF and DONE markers without response.completed never authorize returned tool calls', async () => {
  let requests = 0, executed = 0;
  const stream = frame({ type: 'response.output_item.done', item: { type: 'function_call', call_id: 'call_side_effect', name: 'send_message', arguments: '{}' } }) + 'data: [DONE]\n\n';
  const api = client(async () => { requests += 1; return sse(stream); });
  await assert.rejects(async () => {
    const result = await api.respond(req());
    executed += result.output.filter(item => item.type === 'function_call').length;
  }, error => error instanceof ApiError && error.code === 'INCOMPLETE');
  assert.equal(requests, 1);
  assert.equal(executed, 0);
});

test('a transport interruption after visible output fails once without replay', async () => {
  let requests = 0;
  const visible = [];
  const api = client(async () => {
    requests += 1;
    let reads = 0;
    return new Response(new ReadableStream({ pull(controller) {
      if (reads++ === 0) controller.enqueue(new TextEncoder().encode(frame({ type: 'response.output_text.delta', delta: '已执行工具前的说明' })));
      else controller.error(new Error('PRIVATE_TRANSPORT_DETAIL'));
    } }), { headers: { 'content-type': 'text/event-stream' } });
  });
  await assert.rejects(api.respond(req({ onEvent: event => visible.push(event) })), error => {
    assert.equal(error.code, 'STREAM');
    assert.doesNotMatch(error.message, /PRIVATE_TRANSPORT_DETAIL/);
    return true;
  });
  assert.equal(visible[0].delta, '已执行工具前的说明');
  assert.equal(requests, 1);
});

test('failed/incomplete events never return their partial output as successful', async () => {
  for (const type of ['response.failed', 'response.incomplete', 'error']) {
    const api = client(async () => sse(frame({ type, response: { status: 'incomplete', output: [message('partial')], error: { code: 'quota_exceeded', message: 'SENSITIVE_BODY' } } })));
    await assert.rejects(api.respond(req()), error => ['INCOMPLETE', 'UPSTREAM'].includes(error.code) && !error.message.includes('SENSITIVE_BODY'));
  }
});

test('a misleading completed event with failed status cannot release side-effectful tool calls', async () => {
  for (const status of ['failed', 'incomplete', 'in_progress']) {
    const api = client(async () => sse(frame({ type: 'response.completed', response: { ...complete([{ type: 'function_call', call_id: 'call_write', name: 'write_file', arguments: '{}' }]), status } })));
    await assert.rejects(api.respond(req()), error => ['PROTOCOL', 'INCOMPLETE', 'UPSTREAM'].includes(error.code));
  }
});

test('successful completion closes a continuing response stream and preserves usage', async () => {
  let cancelled = false;
  const output = complete([message('你好，完成。')]);
  const data = new TextEncoder().encode(frame({ type: 'response.completed', response: output }));
  const api = client(async () => new Response(new ReadableStream({ start(controller) {
    const cut = data.indexOf(0xe4) + 1;
    controller.enqueue(data.slice(0, cut)); controller.enqueue(data.slice(cut));
  }, cancel() { cancelled = true; } }), { headers: { 'content-type': 'text/event-stream' } }));
  const result = await api.respond(req());
  assert.equal(result.output[0].content[0].text, '你好，完成。');
  assert.equal(result.usage.input_tokens_details.cached_tokens, 60);
  assert.equal(cancelled, true);
});

test('quota and upstream HTTP errors are classified without retries or raw bodies', async () => {
  for (const [status, code] of [[429, 'QUOTA'], [401, 'AUTH'], [503, 'UPSTREAM']]) {
    let requests = 0;
    const api = client(async () => {
      requests += 1;
      return new Response(JSON.stringify({ error: { code: 'safe_error_code', message: 'PRIVATE_UPSTREAM_BODY', authorization: 'Bearer PRIVATE_TOKEN' } }), { status, headers: { 'content-type': 'application/json' } });
    });
    await assert.rejects(api.respond(req()), error => error.code === code && !/PRIVATE_/.test(error.message));
    assert.equal(requests, 1);
  }
});

test('missing authentication remains AUTH and does not attempt a network request', async () => {
  let requests = 0;
  const api = client(async () => { requests += 1; throw new Error('not expected'); }, async () => null);
  await assert.rejects(api.respond(req()), error => error.code === 'AUTH');
  assert.equal(requests, 0);
});

test('explicit cancellation aborts a pending fetch and never retries', async () => {
  let requests = 0;
  const controller = new AbortController();
  const api = client(async (_url, options) => {
    requests += 1;
    return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
  });
  const response = api.respond(req({ signal: controller.signal }));
  await new Promise(resolve => setImmediate(resolve));
  controller.abort();
  await assert.rejects(response, error => error.code === 'ABORTED');
  assert.equal(requests, 1);
});

test('compatible nonstream JSON responses still require completed status', async () => {
  const api = client(async () => new Response(JSON.stringify(complete([message('JSON completed')])), { headers: { 'content-type': 'application/json' } }));
  assert.equal((await api.respond(req())).output[0].content[0].text, 'JSON completed');
  const partial = client(async () => new Response(JSON.stringify({ status: 'incomplete', output: [message('partial')] }), { headers: { 'content-type': 'application/json' } }));
  await assert.rejects(partial.respond(req()), error => error.code === 'PROTOCOL');
});

test('native empty final output is reconstructed from completed stream items after terminal success', async () => {
  const item = { ...message('https://nodejs.org/api/fs.html'), id: 'msg_search' };
  const stream = frame({ type: 'response.output_item.done', output_index: 0, item }) + frame({ type: 'response.completed', response: complete([]) });
  const result = await client(async () => sse(stream)).respond(req());
  assert.deepEqual(result.output, [item]);
  const interrupted = client(async () => sse(frame({ type: 'response.output_item.done', output_index: 0, item })));
  await assert.rejects(interrupted.respond(req()), e => e.code === 'INCOMPLETE');
});
