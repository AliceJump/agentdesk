export class ApiError extends Error {
  constructor(code, message, status = 0) { super(message); this.code = code; this.status = status; }
}

function classifiedError(status, code) {
  const suffix = /^[a-zA-Z0-9_.-]{1,80}$/.test(code || '') ? `（${code}）` : '';
  if (status === 401 || status === 403) return new ApiError('AUTH', `API 拒绝访问，请检查模型密钥及账号权限。${suffix}`, status);
  if (status === 429) return new ApiError('QUOTA', `API 额度不足或请求受限。${suffix}`, status);
  if (status >= 500) return new ApiError('UPSTREAM', `上游服务暂不可用（HTTP ${status}）。${suffix}`, status);
  return new ApiError('REQUEST', `API 请求被拒绝（HTTP ${status}）。${suffix}`, status);
}

export async function* sseEvents(body, signal) {
  const reader = body.getReader(), decoder = new TextDecoder();
  let buffer = '', eventName = '', data = [];
  const record = () => {
    if (!data.length) { eventName = ''; return null; }
    const out = { event: eventName || 'message', data: data.join('\n') }; data = []; eventName = ''; return out;
  };
  try {
    while (true) {
      if (signal?.aborted) throw new ApiError('ABORTED', '已停止本轮。');
      const r = await reader.read();
      if (r.done) break;
      buffer += decoder.decode(r.value, { stream: true });
      if (buffer.length > 24_000_000) throw new ApiError('PROTOCOL', 'API 事件超出大小上限。');
      let pos;
      while ((pos = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, pos).replace(/\r$/, ''); buffer = buffer.slice(pos + 1);
        if (!line) { const e = record(); if (e) yield e; }
        else if (line.startsWith('event:')) eventName = line.slice(6).trimStart();
        else if (line.startsWith('data:')) data.push(line.slice(5).replace(/^ /, ''));
      }
    }
    buffer += decoder.decode();
    if (buffer.startsWith('data:')) data.push(buffer.slice(5).replace(/^ /, '').replace(/\r$/, ''));
    const e = record(); if (e) yield e;
  } finally { reader.releaseLock(); }
}

export class ResponsesClient {
  constructor({ baseUrl, keyProvider, fetchImpl = fetch }) {
    const url = new URL(baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) throw new Error('API 地址格式无效。');
    this.baseUrl = url.href.replace(/\/$/, ''); this.keyProvider = keyProvider; this.fetch = fetchImpl;
  }
  async headers(threadId) {
    const key = await this.keyProvider();
    if (!key) throw new ApiError('AUTH', '尚未配置专用模型密钥。请运行本机配置脚本。');
    return {
      Authorization: `Bearer ${key}`, 'Content-Type': 'application/json',
      ...(threadId ? { 'session-id': threadId, 'thread-id': threadId } : {}),
      originator: 'agentdesk', 'User-Agent': 'AgentDesk/1.0.0'
    };
  }
  async models() {
    let response;
    try { response = await this.fetch(`${this.baseUrl}/models`, { headers: await this.headers(), signal: AbortSignal.timeout(45_000) }); }
    catch (e) { if (e instanceof ApiError) throw e; throw new ApiError('NETWORK', '读取模型目录超时或连接失败，请检查 codex-muti。'); }
    if (!response.ok) throw classifiedError(response.status);
    const data = await response.json();
    const models = data.data || data.models || [];
    return models.map(m => ({ id: m.id || m.slug, name: m.name || m.display_name || m.id || m.slug }))
      .filter(m => typeof m.id === 'string').sort((a, b) => a.id.localeCompare(b.id));
  }
  async respond({ threadId, model, instructions, input, tools = [], signal, onEvent = () => {}, effort = 'medium' }) {
    const timeout = AbortSignal.timeout(10 * 60_000);
    const combined = signal ? AbortSignal.any([timeout, signal]) : timeout;
    let response;
    try {
      response = await this.fetch(`${this.baseUrl}/responses`, {
        method: 'POST', headers: { ...await this.headers(threadId), Accept: 'text/event-stream' }, signal: combined,
        // These fields are supported by Codex Pool's dedicated model-key Responses route.
        // Context stays client-side. No previous_response_id or conversation reference.
        body: JSON.stringify({ model, input, instructions, stream: true, store: false,
          tools, tool_choice: 'auto', parallel_tool_calls: false,
          reasoning: { effort }, include: ['reasoning.encrypted_content'] })
      });
    } catch (e) {
      if (e instanceof ApiError) throw e;
      if (signal?.aborted) throw new ApiError('ABORTED', '已停止本轮。');
      if (timeout.aborted) throw new ApiError('TIMEOUT', '模型连接超时；本轮未重发。');
      throw new ApiError('NETWORK', '连接模型 API 失败。请检查 codex-muti 和网络；本轮未重发。');
    }
    if (!response.ok) {
      let code; try { const data = await response.json(); code = data.error?.code; } catch {}
      throw classifiedError(response.status, code);
    }
    let completed = null;
    const finishedItems = new Map();
    try {
      if (!response.headers.get('content-type')?.includes('text/event-stream')) {
        const body = await response.json();
        if (body.status !== 'completed' || !Array.isArray(body.output)) throw new ApiError('PROTOCOL', 'API 未返回完整的 Responses 响应。');
        completed = body; onEvent({ type: 'response.completed', response: body });
      } else {
        for await (const event of sseEvents(response.body, combined)) {
          if (event.data === '[DONE]') continue;
          let parsed; try { parsed = JSON.parse(event.data); } catch { throw new ApiError('PROTOCOL', 'API 返回无法解析的流式事件。'); }
          const type = parsed.type || event.event;
          if (type === 'response.output_item.done' && parsed.item && typeof parsed.item === 'object') {
            const index = Number.isSafeInteger(parsed.output_index) ? parsed.output_index : finishedItems.size;
            finishedItems.set(index, parsed.item);
          }
          if (type === 'error' || type === 'response.failed' || type === 'response.incomplete') {
            const code = parsed.code || parsed.error?.code || parsed.response?.error?.code;
            throw new ApiError(type === 'response.incomplete' ? 'INCOMPLETE' : 'UPSTREAM',
              `模型未完成本轮响应${/^[a-z_]{1,60}$/.test(code || '') ? `（${code}）` : ''}。不会重放本轮工具。`);
          }
          onEvent(parsed);
          if (type === 'response.completed') { completed = parsed.response; break; }
        }
      }
    } catch (e) {
      if (signal?.aborted) throw new ApiError('ABORTED', '已停止本轮。');
      if (e instanceof ApiError) throw e;
      throw new ApiError('STREAM', '模型连接中断，已保留完整响应及执行结果；不会重放工具。');
    } finally { if (response.body && !response.body.locked) await response.body.cancel().catch(() => {}); }
    if (!completed || completed.status !== 'completed' || !Array.isArray(completed.output)) throw new ApiError('INCOMPLETE', '响应流提前结束或未成功完成；本轮未重发。');
    // Native upstreams can finish with output:[] after sending complete items in
    // output_item.done. Retain those items (including encrypted reasoning) only
    // after the successful terminal event; an interrupted stream never releases them.
    if (!completed.output.length && finishedItems.size) completed = { ...completed, output: [...finishedItems].sort(([a], [b]) => a - b).map(([, item]) => item) };
    return completed;
  }
}
