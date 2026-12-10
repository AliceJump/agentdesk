'use strict';

(() => {
  const $ = (id) => document.getElementById(id);
  const state = {
    data: null, detail: null, activeId: null, connected: false, source: null,
    refreshing: null, refreshTimer: null, detailRequest: 0, submitting: false,
    importing: false, sources: [], eventSource: null, loadingSources: false,
    streams: new Map(), syncing: true, refreshAgain: false, sessionExpired: false,
    pendingWatchers: new Set(),
    selectionRequest: 0, selectionQueue: Promise.resolve(), selectingId: null,
    initialRestore: true,
  };
  const dateFormat = new Intl.DateTimeFormat('zh-CN', { month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false });
  const timeFormat = new Intl.DateTimeFormat('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  const numberFormat = new Intl.NumberFormat('zh-CN');
  const statusNames = { ready: '就绪', running: '运行中', connected: '已连接', connecting: '正在连接', idle: '就绪', initializing: '正在启动', starting: '正在启动', stopped: '已停止', closed: '已关闭', disconnected: '未连接', error: '异常', failed: '失败', disabled: '已停用', enabled: '已启用', completed: '已完成', pending: '等待中', waiting: '等待中', inProgress: '执行中', in_progress: '执行中', cancelled: '已取消', canceled: '已取消', interrupted: '已中断', paused: '已暂停' };

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }
  function replace(node, children) { node.replaceChildren(...children.filter(Boolean)); }
  function asText(value) {
    if (value == null) return '';
    if (typeof value === 'string') return value;
    try { return JSON.stringify(value, null, 2); } catch { return String(value); }
  }
  function fmtDate(value, short = false) {
    if (!value) return '—';
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? '—' : (short ? timeFormat : dateFormat).format(date);
  }
  function count(value) { return numberFormat.format(Number.isFinite(Number(value)) ? Number(value) : 0); }
  function humanStatus(value) { return statusNames[value] || String(value || '未知'); }
  function messageRunning(message) { return ['running', 'inProgress', 'in_progress', 'streaming'].includes(message?.status); }
  function streamKey(threadId, itemId) { return `${threadId}:${itemId}`; }
  function busy() { return Boolean(state.detail?.thread?.busy || state.data?.threads?.find(t => t.id === state.activeId)?.busy); }
  function nearBottom() { const c = $('conversation'); return c.scrollHeight - c.scrollTop - c.clientHeight < 130; }
  function bottom() { requestAnimationFrame(() => { $('conversation').scrollTop = $('conversation').scrollHeight; }); }
  function toast(message, error = false) {
    const node = el('div', `toast${error ? ' error' : ''}`, message);
    node.setAttribute('role', error ? 'alert' : 'status');
    $('toasts').append(node);
    setTimeout(() => node.remove(), error ? 8000 : 4000);
  }
  function safeError(error) {
    return error?.name === 'AbortError' ? '请求已取消。' : error?.message || '操作未完成，请稍后重试。';
  }
  async function api(path, options = {}) {
    let response;
    try {
      response = await fetch(path, { ...options, credentials: 'same-origin', headers: { 'X-AgentDesk': '1', ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...options.headers } });
    } catch (error) {
      if (error.name === 'AbortError') throw error;
      throw new Error('无法连接本地工作台。请确认 AgentDesk 正在运行。');
    }
    let result;
    try { result = await response.json(); } catch { result = null; }
    if (!response.ok) {
      const detail = typeof result?.error === 'string' ? result.error : typeof result?.message === 'string' ? result.message : typeof result?.error?.message === 'string' ? result.error.message : null;
      const error = new Error(detail || `操作未完成（HTTP ${response.status}）。`);
      error.status = response.status; error.code = result?.code;
      if (response.status === 401) { state.sessionExpired = true; renderConnection(); }
      throw error;
    }
    return result || {};
  }
  const post = (path, body) => api(path, { method: 'POST', body: JSON.stringify(body || {}) });
  function openDialog(id) { const dialog = $(id); if (!dialog.open) dialog.showModal(); }
  function closeDialog(id) { if ($(id).open) $(id).close(); }
  function setSidebar(open) { $('sidebar').classList.toggle('open', open); $('sidebarShade').hidden = !open; }
  function endpoint(id, suffix = '') { return `/api/threads/${encodeURIComponent(id)}${suffix}`; }

  function renderState() {
    const data = state.data || {};
    const settings = data.settings || {};
    const threads = data.threads || [];
    $('threadCount').textContent = count(threads.length);
    $('scheduleCount').textContent = count((data.schedules || []).filter(s => s.enabled).length + (data.watchers || []).filter(w => w.enabled).length);
    if (!threads.length) replace($('threadList'), [el('div', 'sidebar-empty', '还没有会话。\n新建一个任务，或导入已有历史。')]);
    else replace($('threadList'), threads.map(thread => {
      const button = el('button', `thread-button${thread.id === state.activeId ? ' active' : ''}`);
      if (thread.id === state.activeId) button.setAttribute('aria-current', 'page');
      button.title = thread.title || '新会话';
      const title = el('span', 'thread-button-title');
      title.append(el('span', '', thread.title || '新会话'));
      if (thread.busy) { const dot = el('span', 'busy-dot'); dot.title = '任务运行中'; title.append(dot); }
      const meta = el('span', 'thread-button-meta');
      meta.append(el('span', '', fmtDate(thread.updatedAt)));
      if (thread.sourceId) meta.append(el('span', 'thread-source', '已导入'));
      button.append(title, meta);
      button.addEventListener('click', () => selectThread(thread.id));
      return button;
    }));
    const runtime = data.runtime || {};
    const ok = ['ready', 'running', 'connected', 'idle'].includes(runtime.status);
    $('connectionDot').className = `status-dot${!state.connected ? ' pending' : ok ? '' : ['failed', 'error', 'disconnected', 'stopped'].includes(runtime.status) ? ' error' : ' pending'}`;
    $('runtimeLabel').textContent = state.connected ? (ok ? '独立 Agent 引擎已连接' : `引擎${humanStatus(runtime.status)}`) : '正在重新连接';
    $('runtimeMeta').textContent = runtime.version ? String(runtime.version) : '独立本地工作台';
    renderConnection();
    $('modelLabel').textContent = state.detail?.thread?.model || settings.model || '等待模型配置';
    const workspace = state.detail?.thread?.workspace || state.detail?.thread?.cwd || settings.workspace;
    $('workspaceLabel').textContent = workspace || '本地工作目录';
    $('workspaceLabel').title = workspace || '';
    $('openHistory').disabled = !state.activeId;
    renderComposer();
    if ($('schedulesDialog').open) renderSchedules();
    if ($('statusDialog').open) renderStatus();
  }

  function renderConnection() {
    const runtime = state.data?.runtime || {};
    const banner = $('connectionBanner');
    if (state.sessionExpired) {
      banner.hidden = false;
      $('connectionMessage').textContent = '工作台会话已更新，请刷新页面重新连接。输入框中的草稿可以先复制保存。';
      $('retryConnection').textContent = '刷新工作台';
    } else if (!state.connected) {
      banner.hidden = false;
      $('connectionMessage').textContent = '连接中断，正在重新连接。已保存的会话记录不会丢失。';
      $('retryConnection').textContent = '重新连接';
    } else if (runtime.apiStatus === 'error' || runtime.error) {
      banner.hidden = false;
      $('connectionMessage').textContent = `模型 API：${runtime.error || '暂时无法连接。'}`;
      $('retryConnection').textContent = '重试 API';
    } else {
      banner.hidden = true;
      $('retryConnection').textContent = '重试';
    }
  }

  function renderComposer() {
    const running = busy();
    $('sendMessage').disabled = !state.connected || state.submitting || running || !$('messageInput').value.trim();
    $('stopTurn').hidden = !running;
    $('turnActivity').hidden = !running;
    $('turnActivityText').textContent = '正在处理…';
    $('saveStatus').textContent = state.submitting ? '正在提交…' : running ? '运行记录持续保存' : '会话保存于本机';
    $('messageInput').setAttribute('aria-busy', running ? 'true' : 'false');
  }
  function appendInline(node, text) {
    const pieces = String(text).split(/(`[^`\n]+`)/g);
    for (const piece of pieces) {
      if (piece.startsWith('`') && piece.endsWith('`') && piece.length > 2) node.append(el('code', 'inline-code', piece.slice(1, -1)));
      else node.append(document.createTextNode(piece));
    }
  }
  function renderMessageText(node, text) {
    const value = asText(text);
    node.replaceChildren();
    const blocks = value.split(/(^```[^\n]*\n[\s\S]*?^```\s*$)/gm);
    for (const block of blocks) {
      if (block.startsWith('```') && /\n```\s*$/.test(block)) {
        const firstNewline = block.indexOf('\n');
        const language = block.slice(3, firstNewline).trim().slice(0, 60) || 'code';
        const code = block.slice(firstNewline + 1).replace(/\n```\s*$/, '');
        const wrap = el('div', 'message-code');
        const header = el('div', 'message-code-header');
        const button = el('button', '', '复制');
        button.type = 'button';
        button.addEventListener('click', () => copyText(code));
        header.append(el('span', '', language), button);
        const pre = el('pre'); pre.append(el('code', '', code));
        wrap.append(header, pre); node.append(wrap);
      } else appendInline(node, block);
    }
  }
  async function copyText(text) {
    try { await navigator.clipboard.writeText(text); toast('已复制'); }
    catch { toast('复制失败。可以选中文字后手动复制。', true); }
  }
  function messageNode(message) {
    const type = String(message.type || '');
    const isTool = message.role === 'tool' || message.toolName || /^(commandExecution|fileChange|mcpToolCall|dynamicToolCall|webSearch|tool|tool_call|collabAgentToolCall)$/.test(type);
    if (isTool) {
      const details = el('details', 'tool-message');
      details.dataset.messageId = String(message.id);
      const summary = el('summary');
      const status = message.status || 'completed';
      const success = ['completed', 'success', 'succeeded'].includes(status);
      const error = ['failed', 'error'].includes(status);
      summary.append(el('span', 'tool-symbol', '⌘'), el('span', 'tool-name', message.toolName || toolTypeName(type)), el('span', `tool-state${success ? ' success' : error ? ' error' : ''}`, humanStatus(status)));
      const output = el('pre', 'tool-output', message.content || '工具执行记录');
      details.append(summary, output);
      return details;
    }
    const role = type === 'error' ? 'error' : ['user', 'assistant', 'system', 'error'].includes(message.role) ? message.role : 'assistant';
    const article = el('article', `message ${role}${messageRunning(message) ? ' streaming' : ''}`);
    article.dataset.messageId = String(message.id);
    const header = el('div', 'message-header');
    const label = role === 'user' ? '你' : role === 'system' ? '会话记录' : role === 'error' ? '执行异常' : 'Agent';
    header.append(el('span', 'message-avatar', role === 'user' ? '你' : role === 'system' ? '↳' : role === 'error' ? '!' : 'A'), el('span', 'message-name', label));
    if (message.createdAt) header.append(el('span', 'message-time', fmtDate(message.createdAt, true)));
    const copy = el('button', 'message-copy', '复制');
    copy.type = 'button';
    copy.setAttribute('aria-label', `复制${label}的消息`);
    copy.addEventListener('click', () => copyText(asText(message.content)));
    header.append(copy);
    const body = el('div', 'message-body');
    renderMessageText(body, message.content);
    article.append(header, body);
    return article;
  }
  function toolTypeName(type) {
    return ({ commandExecution: '终端命令', fileChange: '文件变更', mcpToolCall: 'MCP 工具', dynamicToolCall: '工作台工具', webSearch: '网页检索', collabAgentToolCall: '子代理任务' })[type] || '工具调用';
  }
  function renderDetail(forceBottom = false) {
    const detail = state.detail;
    const scrollToEnd = forceBottom || nearBottom();
    $('welcome').hidden = Boolean(state.activeId);
    $('messages').hidden = !state.activeId;
    if (!detail) {
      $('messages').replaceChildren();
      $('threadTitle').textContent = state.activeId ? '正在载入会话…' : '开始新的工作';
      $('threadMeta').lastElementChild.textContent = state.activeId ? '读取本地会话记录' : '连接你自己的 API，继续你的工作';
      $('usageInline').textContent = '';
      renderState();
      return;
    }
    const thread = detail.thread || {};
    $('threadTitle').textContent = thread.title || '新会话';
    $('threadMeta').lastElementChild.textContent = thread.sourceId ? '已导入 Antigravity 上下文 · 历史可检索' : '独立会话 · 上下文自动保存';
    const expanded = new Set(Array.from($('messages').querySelectorAll('details[open]')).map(n => n.dataset.messageId));
    replace($('messages'), (detail.messages || []).map(messageNode));
    for (const details of $('messages').querySelectorAll('details')) if (expanded.has(details.dataset.messageId)) details.open = true;
    if (!(detail.messages || []).length) {
      const empty = el('div', 'empty-panel', '会话已准备就绪。写下任务，开始工作。');
      $('messages').append(empty);
    }
    const usage = detail.usage || {};
    $('usageInline').textContent = (usage.inputTokens || usage.outputTokens) ? `输入 ${count(usage.inputTokens)} · 缓存 ${count(usage.cachedInputTokens)} · 输出 ${count(usage.outputTokens)}` : '';
    renderState();
    if (scrollToEnd) bottom();
  }

  async function selectThread(id) {
    if (!id) return;
    const request = ++state.selectionRequest;
    state.initialRestore = false;
    state.selectingId = id;
    ++state.detailRequest;
    const changed = state.activeId !== id;
    state.activeId = id;
    if (changed) { state.detail = null; state.streams.clear(); }
    try { localStorage.setItem('agentdesk.activeThread', id); } catch {}
    setSidebar(false);
    renderState();
    if (changed) renderDetail();
    // Serialize explicit choices so an earlier POST cannot arrive after the
    // user's latest click. Superseded choices not yet sent can be omitted.
    const selection = state.selectionQueue.then(async () => {
      if (request !== state.selectionRequest) return;
      await post(endpoint(id, '/select'));
    });
    state.selectionQueue = selection.catch(() => {});
    try {
      await selection;
      if (request !== state.selectionRequest || state.activeId !== id) return;
      if (state.data) state.data.activeThreadId = id;
    } catch (error) {
      if (request === state.selectionRequest) toast(safeError(error), true);
    } finally {
      if (request === state.selectionRequest && state.activeId === id) {
        state.selectingId = null;
        await loadDetail(changed);
        if (request === state.selectionRequest && state.activeId === id) $('messageInput').focus();
      }
    }
  }
  async function loadDetail(forceBottom = false) {
    if (!state.activeId) return;
    const request = ++state.detailRequest;
    const id = state.activeId;
    try {
      const result = await api(endpoint(id));
      if (request !== state.detailRequest || state.activeId !== id) return;
      state.detail = reconcileSnapshot(result, id);
      renderDetail(forceBottom);
    } catch (error) {
      if (request === state.detailRequest) toast(safeError(error), true);
    }
  }
  function reconcileSnapshot(result, threadId) {
    // HTTP snapshots can arrive ahead of, or behind, the independent SSE stream.
    // Keep a cumulative stream only when we observed its first event. Do not append
    // unknown-position deltas to an existing message loaded from storage.
    const messages = new Map((result.messages || []).map(message => [String(message.id), message]));
    for (const [key, stream] of state.streams) {
      if (stream.threadId !== threadId) continue;
      const message = messages.get(stream.id);
      if (message && !messageRunning(message)) { state.streams.delete(key); continue; }
      if (!message) {
        messages.set(stream.id, { id: stream.id, role: 'assistant', content: stream.text, status: 'streaming', createdAt: stream.createdAt });
        if (result.thread) result.thread.busy = true;
        continue;
      }
      const saved = asText(message.content);
      if (stream.text.startsWith(saved)) message.content = stream.text;
      else if (!saved.startsWith(stream.text)) {
        // A reconnect or a final provider rewrite changed the baseline. Storage
        // remains authoritative; subsequent SSE events trigger fresh snapshots.
        state.streams.delete(key);
        state.refreshAgain = true;
      }
    }
    result.messages = [...messages.values()];
    return result;
  }
  async function refresh() {
    if (state.refreshing) { state.refreshAgain = true; return state.refreshing; }
    state.refreshing = (async () => {
      const selectionAtStart = state.selectionRequest;
      const selectionPendingAtStart = Boolean(state.selectingId);
      try {
        state.data = await api('/api/state');
        const threads = state.data.threads || [];
        if ((!state.activeId || !threads.some(t => t.id === state.activeId)) && !state.selectingId && !selectionPendingAtStart && selectionAtStart === state.selectionRequest) {
          let saved, requested;
          try { saved = localStorage.getItem('agentdesk.activeThread'); } catch {}
          if (state.initialRestore) {
            try { requested = new URL(location.href).searchParams.get('thread'); } catch {}
          }
          state.initialRestore = false;
          const validRequested = threads.some(t => t.id === requested);
          state.activeId = validRequested ? requested : threads.some(t => t.id === saved) ? saved : state.data.activeThreadId || threads[0]?.id || null;
          if (validRequested) { try { localStorage.setItem('agentdesk.activeThread', requested); } catch {} }
          state.detail = null;
        }
        renderState();
        if (state.activeId) await loadDetail(); else renderDetail();
      } catch (error) {
        $('connectionBanner').hidden = false;
        $('connectionMessage').textContent = safeError(error);
      } finally {
        state.refreshing = null;
        if (state.refreshAgain) { state.refreshAgain = false; debounceRefresh(); }
      }
    })();
    return state.refreshing;
  }
  function debounceRefresh() {
    // Throttle instead of postponing forever during a long stream.
    if (state.refreshTimer) return;
    state.refreshTimer = setTimeout(() => { state.refreshTimer = null; refresh(); }, 180);
  }
  function applyDelta(event) {
    if (event.threadId && event.threadId !== state.activeId) return;
    if (!state.detail || state.syncing) { debounceRefresh(); return; }
    const itemId = String(event.itemId || event.messageId || 'streaming-message');
    const text = typeof event.text === 'string' ? event.text : typeof event.delta === 'string' ? event.delta : '';
    if (!text) return;
    let message = state.detail.messages?.find(m => String(m.id) === itemId);
    if (!state.detail.messages) state.detail.messages = [];
    const key = streamKey(state.activeId, itemId);
    let stream = state.streams.get(key);
    if (!stream && message) {
      if (messageRunning(message)) debounceRefresh();
      return;
    }
    const scrollToEnd = nearBottom();
    if (!message) {
      message = { id: itemId, role: 'assistant', content: '', status: 'streaming', createdAt: new Date().toISOString() };
      state.detail.messages.push(message);
      const empty = $('messages').querySelector('.empty-panel');
      if (empty) empty.remove();
      $('messages').append(messageNode(message));
    }
    if (!stream) {
      stream = { id: itemId, threadId: state.activeId, text: '', createdAt: message.createdAt };
      state.streams.set(key, stream);
    }
    stream.text = (stream.text + text).slice(0, 2000000);
    const displayed = asText(message.content);
    if (stream.text.startsWith(displayed)) message.content = stream.text;
    else if (!displayed.startsWith(stream.text)) {
      state.streams.delete(key); debounceRefresh(); return;
    }
    message.status = 'streaming';
    const node = Array.from($('messages').children).find(n => n.dataset.messageId === itemId);
    if (node) {
      const body = node.querySelector('.message-body');
      if (body) { node.classList.add('streaming'); body.textContent = message.content; }
      else { const output = node.querySelector('.tool-output'); if (output) output.textContent = message.content; }
    }
    if (scrollToEnd) bottom();
  }
  function connectEvents() {
    if (state.eventSource) state.eventSource.close();
    state.syncing = true;
    state.streams.clear();
    const source = new EventSource('/api/events');
    state.eventSource = source;
    source.onopen = async () => {
      state.connected = true;
      state.syncing = true;
      state.streams.clear();
      renderState();
      await refresh();
      if (state.eventSource !== source) return;
      state.syncing = false;
      debounceRefresh();
    };
    source.onerror = () => {
      state.connected = false;
      state.syncing = true;
      state.streams.clear();
      renderState();
    };
    source.onmessage = e => {
      let event;
      try { event = JSON.parse(e.data); } catch { return; }
      if (event.type === 'ping' || event.type === 'heartbeat') return;
      if (event.type === 'delta') { applyDelta(event); return; }
      if (event.type === 'error' && (!event.threadId || event.threadId === state.activeId)) toast(event.message || '任务运行出现异常，请查看会话记录。', true);
      if (event.type === 'state' && (event.state || event.data)?.threads) { state.data = event.state || event.data; renderState(); }
      if (event.type === 'thread' && event.detail && (!event.threadId || event.threadId === state.activeId)) { state.detail = reconcileSnapshot(event.detail, state.activeId); renderDetail(); }
      else debounceRefresh();
    };
  }

  function showNewThread() {
    $('newWorkspace').textContent = state.data?.settings?.workspace || '尚未设置';
    $('newModel').textContent = state.data?.settings?.model || '尚未设置';
    $('newTitle').value = '';
    setSidebar(false);
    openDialog('newDialog');
    $('newTitle').focus();
  }
  async function createThread(title = '') {
    const result = await post('/api/threads', { title });
    const id = result.thread?.id || result.threadId || result.id;
    if (!id) throw new Error('会话已请求创建，但没有返回会话 ID。请刷新列表。');
    await refresh();
    await selectThread(id);
    return id;
  }
  $('newThreadForm').addEventListener('submit', async e => {
    e.preventDefault();
    $('createThreadButton').disabled = true;
    $('createThreadButton').textContent = '正在创建…';
    try { await createThread($('newTitle').value.trim()); closeDialog('newDialog'); }
    catch (error) { toast(safeError(error), true); }
    finally { $('createThreadButton').disabled = false; $('createThreadButton').textContent = '创建会话'; }
  });
  $('messageForm').addEventListener('submit', async e => {
    e.preventDefault();
    const text = $('messageInput').value.trim();
    if (!text || state.submitting || busy() || !state.connected) return;
    state.submitting = true; renderComposer();
    try {
      if (!state.activeId) await createThread();
      const threadId = state.activeId;
      await post(endpoint(threadId, '/message'), { text });
      if (state.activeId === threadId && $('messageInput').value.trim() === text) $('messageInput').value = '';
      resizeInput();
      await refresh(); bottom();
    } catch (error) { toast(safeError(error), true); }
    finally { state.submitting = false; renderComposer(); $('messageInput').focus(); }
  });
  $('stopTurn').addEventListener('click', async () => {
    if (!state.activeId) return;
    $('stopTurn').disabled = true;
    try { await post(endpoint(state.activeId, '/stop')); toast('已请求停止当前任务'); await refresh(); }
    catch (error) { toast(safeError(error), true); }
    finally { $('stopTurn').disabled = false; }
  });
  function resizeInput() { const input = $('messageInput'); input.style.height = 'auto'; input.style.height = Math.min(input.scrollHeight, 200) + 'px'; renderComposer(); }
  $('messageInput').addEventListener('input', resizeInput);
  $('messageInput').addEventListener('keydown', event => {
    if (event.key === 'Enter' && !event.shiftKey && !event.isComposing && event.keyCode !== 229) {
      event.preventDefault();
      if (!$('sendMessage').disabled) $('messageForm').requestSubmit();
    }
  });

  async function showImport() {
    setSidebar(false); openDialog('importDialog');
    if (!state.sources.length && !state.importing) await loadSources();
  }
  async function loadSources() {
    if (state.loadingSources || state.importing) return;
    state.loadingSources = true;
    $('reloadSources').disabled = true; $('importButton').disabled = true;
    replace($('importSource'), [new Option('正在读取来源…', '')]);
    $('sourceInfo').textContent = '';
    try {
      const result = await api('/api/import/sources');
      state.sources = result.sources || [];
      const options = state.sources.map(source => new Option(`${source.title || source.id || source.sourceId}${source.steps ? ` · ${count(source.steps)} 条记录` : ''}`, source.id || source.sourceId));
      replace($('importSource'), options.length ? options : [new Option('没有找到可导入的 Antigravity 会话', '')]);
      updateSourceInfo();
    } catch (error) {
      replace($('importSource'), [new Option('读取来源失败', '')]);
      $('sourceInfo').textContent = safeError(error);
    } finally { state.loadingSources = false; $('reloadSources').disabled = false; }
  }
  function updateSourceInfo() {
    const source = state.sources.find(s => (s.id || s.sourceId) === $('importSource').value);
    $('sourceInfo').textContent = source ? `最近更新 ${fmtDate(source.updatedAt || source.modifiedAt)}${source.steps ? ` · ${count(source.steps)} 条记录` : ''}` : '请确认本机 Antigravity 已生成会话日志。';
    $('importButton').disabled = !source || state.importing;
  }
  $('importButton').addEventListener('click', async () => {
    const sourceId = $('importSource').value;
    if (!sourceId || state.importing) return;
    state.importing = true;
    $('importButton').disabled = true; $('importSource').disabled = true; $('reloadSources').disabled = true;
    $('importButton').textContent = '正在导入…';
    $('importProgress').hidden = false; $('importProgress').className = 'inline-notice';
    $('importProgress').textContent = '正在读取历史、建立本地索引并准备上下文。大体积会话可能需要一些时间，请保持工作台运行。';
    $('importResult').hidden = true;
    try {
      const result = await post('/api/import', { sourceId });
      const stats = result.stats || {};
      const imported = stats.uniqueRecords ?? stats.records ?? stats.totalRecords ?? stats.total ?? stats.recordCount ?? 0;
      const truncated = stats.truncatedRecords ?? stats.truncated ?? 0;
      const context = stats.bootstrapItems ?? stats.contextItems ?? stats.injectedItems ?? stats.bootstrapStepIndices?.length ?? 0;
      const box = $('importResult');
      box.replaceChildren(el('h3', '', '会话导入完成'));
      const grid = el('div', 'stat-grid');
      for (const [label, value] of [['历史记录', imported], ['已标记截断', truncated], ['上下文条目', context]]) {
        const cell = el('div'); cell.append(el('span', 'stat-value', count(value)), el('span', 'stat-label', label)); grid.append(cell);
      }
      box.append(grid);
      const notes = [];
      if (stats.invalidLines) notes.push(`${count(stats.invalidLines)} 条无效记录已标记`);
      if (stats.partialLastLine || stats.incompleteTailLines) notes.push('写入中的最后一条记录已跳过');
      notes.push('完整的可读历史可在“历史检索”中查询');
      box.append(el('p', '', notes.join('；') + '。'));
      box.hidden = false;
      $('importProgress').hidden = true;
      await refresh();
      const threadId = result.threadId || result.thread?.id;
      if (threadId) await selectThread(threadId);
      toast('已导入并打开新会话');
    } catch (error) {
      $('importProgress').className = 'inline-notice error';
      $('importProgress').textContent = safeError(error);
    } finally {
      state.importing = false; $('importSource').disabled = false; $('reloadSources').disabled = false;
      $('importButton').textContent = '导入并打开会话'; updateSourceInfo();
    }
  });
  $('importSource').addEventListener('change', updateSourceInfo);
  $('reloadSources').addEventListener('click', loadSources);

  function showHistory() {
    if (!state.activeId) return;
    $('historyContext').textContent = `当前会话：${state.detail?.thread?.title || '新会话'}。搜索已导入的本地历史；只会读取记录，不会重放旧操作。`;
    $('historyQuery').value = '';
    $('historySummary').textContent = '';
    replace($('historyResults'), [el('div', 'empty-panel', '输入关键字，查找这段会话的历史上下文。')]);
    openDialog('historyDialog'); $('historyQuery').focus();
  }
  function highlighted(node, content, query) {
    const text = asText(content);
    const needle = query.toLocaleLowerCase();
    const lower = text.toLocaleLowerCase();
    let cursor = 0;
    for (let i = 0; i < 60; i++) {
      const match = lower.indexOf(needle, cursor);
      if (!needle || match < 0) break;
      node.append(document.createTextNode(text.slice(cursor, match)), el('mark', '', text.slice(match, match + query.length)));
      cursor = match + query.length;
    }
    node.append(document.createTextNode(text.slice(cursor)));
  }
  $('historyForm').addEventListener('submit', async event => {
    event.preventDefault();
    const query = $('historyQuery').value.trim();
    const threadId = state.activeId;
    if (!query || !threadId) return;
    $('historySearchButton').disabled = true; $('historySummary').textContent = '正在检索…';
    try {
      const result = await api(`/api/history/search?threadId=${encodeURIComponent(threadId)}&q=${encodeURIComponent(query)}`);
      if (threadId !== state.activeId) return;
      const results = result.results || [];
      $('historySummary').textContent = `找到 ${count(result.total ?? results.length)} 条记录${result.total > results.length ? `，显示前 ${count(results.length)} 条` : ''}`;
      replace($('historyResults'), results.length ? results.map(item => {
        const card = el('article', 'history-result');
        const header = el('div', 'history-result-header');
        header.append(el('span', '', `#${item.stepIndex ?? item.step_index ?? '—'}`), el('span', '', ({ user: '用户', assistant: 'Agent', tool: '工具', system: '系统' })[item.role] || item.role || item.type || '历史'));
        if (item.truncated) header.append(el('span', 'truncated', '原记录已截断'));
        const body = el('div', 'history-result-content'); highlighted(body, item.content, query);
        const actions = el('div', 'history-result-actions'); const copy = el('button', 'text-button', '复制片段');
        copy.addEventListener('click', () => copyText(asText(item.content))); actions.append(copy);
        card.append(header, body, actions); return card;
      }) : [el('div', 'empty-panel', '没有找到相关记录。试试更短的关键字，或确认当前会话已导入历史。')]);
    } catch (error) { $('historySummary').textContent = safeError(error); }
    finally { $('historySearchButton').disabled = false; }
  });

  function localDatetime(date) {
    const adjusted = new Date(date.getTime() - date.getTimezoneOffset() * 60000);
    return adjusted.toISOString().slice(0, 16);
  }
  function showSchedules() {
    setSidebar(false); renderSchedules();
    $('scheduleTime').value = localDatetime(new Date(Date.now() + 3600000));
    $('scheduleTimezone').textContent = `使用电脑本地时区：${Intl.DateTimeFormat().resolvedOptions().timeZone}`;
    openDialog('schedulesDialog');
  }
  function renderSchedules() {
    const threads = state.data?.threads || [];
    const schedules = state.data?.schedules || [];
    const selected = $('scheduleThread').value;
    replace($('scheduleThread'), threads.length ? threads.map(t => new Option(t.title || '新会话', t.id)) : [new Option('请先创建会话', '')]);
    $('scheduleThread').value = threads.some(t => t.id === selected) ? selected : state.activeId || threads[0]?.id || '';
    $('scheduleSubmit').disabled = !threads.length;
    replace($('scheduleList'), schedules.length ? schedules.map(schedule => {
      const item = el('article', 'schedule-item');
      const header = el('div', 'schedule-item-header');
      const prompt = String(schedule.prompt || '定时任务');
      header.append(el('p', 'schedule-item-title', prompt.length > 260 ? prompt.slice(0, 260) + '…' : prompt), el('span', `schedule-item-state${!schedule.enabled ? ' paused' : ''}`, !schedule.enabled ? humanStatus(schedule.status || 'paused') : schedule.status === 'running' ? '执行中' : '已启用'));
      const meta = el('div', 'schedule-meta');
      const thread = threads.find(t => t.id === schedule.threadId);
      meta.append(el('span', '', thread?.title || '关联会话'), el('span', '', `下次 ${fmtDate(schedule.nextRunAt)}`), el('span', '', schedule.intervalMinutes ? `每 ${count(schedule.intervalMinutes)} 分钟` : '仅一次'));
      if (schedule.error) meta.append(el('span', 'task-error', schedule.error));
      const actions = el('div', 'schedule-actions');
      const toggle = el('button', 'text-button', schedule.enabled ? '暂停' : '启用');
      toggle.addEventListener('click', async () => {
        toggle.disabled = true;
        try { await post(`/api/schedules/${encodeURIComponent(schedule.id)}`, { enabled: !schedule.enabled }); await refresh(); }
        catch (error) { toast(safeError(error), true); toggle.disabled = false; }
      });
      const remove = el('button', 'text-button danger-text', '删除');
      let confirming = false;
      remove.addEventListener('click', async () => {
        if (!confirming) { confirming = true; remove.textContent = '确认删除'; setTimeout(() => { confirming = false; remove.textContent = '删除'; }, 5000); return; }
        remove.disabled = true;
        try { await api(`/api/schedules/${encodeURIComponent(schedule.id)}`, { method: 'DELETE' }); await refresh(); }
        catch (error) { toast(safeError(error), true); remove.disabled = false; }
      });
      const view = el('button', 'text-button', '打开会话');
      view.addEventListener('click', () => { closeDialog('schedulesDialog'); selectThread(schedule.threadId); });
      actions.append(view, toggle, remove); item.append(header, meta, actions); return item;
    }) : [el('div', 'empty-panel', '还没有定时任务。设置时间，让工作在需要时继续。')]);
    renderWatchers();
  }
  function renderWatchers() {
    const watchers = state.data?.watchers || [];
    const threads = state.data?.threads || [];
    replace($('watcherList'), watchers.length ? watchers.map(watcher => {
      const item = el('article', 'watcher-item');
      const header = el('div', 'schedule-item-header');
      header.append(el('p', 'schedule-item-title', watcher.name || `事件监听 · ${String(watcher.id).slice(0, 8)}`), el('span', `schedule-item-state${!watcher.enabled ? ' paused' : ''}`, watcher.error ? '异常 · 已暂停' : watcher.enabled ? '已启用' : '已暂停'));
      const tools = el('div', 'watcher-tools');
      tools.append(el('span', '', '服务'), el('code', '', watcher.server || '—'), el('span', '', '工具'), el('code', '', watcher.tool || '—'));
      const meta = el('div', 'schedule-meta');
      meta.append(el('span', '', threads.find(t => t.id === watcher.threadId)?.title || '关联会话'), el('span', '', `最近检查 ${fmtDate(watcher.lastPollAt)}`));
      if (watcher.intervalSeconds) meta.append(el('span', '', `每 ${count(watcher.intervalSeconds)} 秒检查`));
      const actions = el('div', 'schedule-actions');
      const view = el('button', 'text-button', '打开会话');
      view.addEventListener('click', () => { closeDialog('schedulesDialog'); selectThread(watcher.threadId); });
      const toggle = el('button', 'text-button', watcher.enabled ? '暂停' : '恢复');
      const remove = el('button', 'text-button danger-text', '删除');
      const pending = state.pendingWatchers.has(watcher.id);
      toggle.disabled = pending; remove.disabled = pending;
      async function change(action) {
        if (state.pendingWatchers.has(watcher.id)) return;
        state.pendingWatchers.add(watcher.id); toggle.disabled = true; remove.disabled = true;
        try { await post('/api/watchers', { threadId: watcher.threadId, action, id: watcher.id }); await refresh(); }
        catch (error) { toast(safeError(error), true); }
        finally { state.pendingWatchers.delete(watcher.id); renderWatchers(); }
      }
      toggle.addEventListener('click', () => change(watcher.enabled ? 'pause' : 'resume'));
      let confirming = false;
      remove.addEventListener('click', () => {
        if (!confirming) { confirming = true; remove.textContent = '确认删除'; setTimeout(() => { confirming = false; remove.textContent = '删除'; }, 5000); return; }
        change('delete');
      });
      actions.append(view, toggle, remove);
      item.append(header, tools, meta);
      if (watcher.error) item.append(el('div', 'task-error watcher-error', watcher.error));
      item.append(actions);
      return item;
    }) : [el('div', 'empty-panel', '还没有事件监听。可以在会话中告诉 Agent 需要监听哪些消息或事件。')]);
  }
  $('refreshWatchers').addEventListener('click', async () => {
    $('refreshWatchers').disabled = true;
    try {
      const result = await api('/api/watchers');
      if (state.data) state.data.watchers = result.watchers || [];
      renderState();
    } catch (error) { toast(safeError(error), true); }
    finally { $('refreshWatchers').disabled = false; }
  });
  $('scheduleRepeat').addEventListener('change', () => { $('customIntervalField').hidden = $('scheduleRepeat').value !== 'custom'; });
  $('scheduleForm').addEventListener('submit', async event => {
    event.preventDefault();
    const prompt = $('schedulePrompt').value.trim();
    const threadId = $('scheduleThread').value;
    const date = new Date($('scheduleTime').value);
    const intervalMinutes = Number($('scheduleRepeat').value === 'custom' ? $('scheduleInterval').value : $('scheduleRepeat').value);
    if (!prompt || !threadId) { toast('请选择会话并填写任务内容。', true); return; }
    if (!Number.isFinite(date.getTime()) || date.getTime() <= Date.now()) { toast('首次运行时间需要晚于现在。', true); return; }
    if (!Number.isInteger(intervalMinutes) || intervalMinutes < 0 || ($('scheduleRepeat').value === 'custom' && intervalMinutes < 1)) { toast('重复间隔至少为 1 分钟。', true); return; }
    $('scheduleSubmit').disabled = true;
    try { await post('/api/schedules', { threadId, prompt, nextRunAt: date.toISOString(), intervalMinutes }); $('schedulePrompt').value = ''; toast('定时任务已保存'); await refresh(); }
    catch (error) { toast(safeError(error), true); }
    finally { $('scheduleSubmit').disabled = false; }
  });

  function showSettings() {
    const settings = state.data?.settings || {};
    $('settingsWorkspace').value = settings.workspace || '';
    $('settingsModel').value = settings.model || '';
    $('settingsApi').value = settings.apiBase || 'http://127.0.0.1:3210/api/v1';
    replace($('availableModels'), (state.data?.models || []).map(model => { const option = el('option'); option.value = model.id || model; return option; }));
    setSidebar(false); openDialog('settingsDialog');
  }
  $('settingsForm').addEventListener('submit', async event => {
    event.preventDefault();
    const workspace = $('settingsWorkspace').value.trim();
    const model = $('settingsModel').value.trim();
    if (!workspace || !model) { toast('请填写工作目录和模型。', true); return; }
    $('settingsSave').disabled = true;
    try { await post('/api/settings', { workspace, model }); await refresh(); closeDialog('settingsDialog'); toast('设置已保存，将用于新会话'); }
    catch (error) { toast(safeError(error), true); }
    finally { $('settingsSave').disabled = false; }
  });
  function renderStatus() {
    const runtime = state.data?.runtime || {};
    const settings = state.data?.settings || {};
    const rows = [['工作台连接', state.connected ? '已连接' : '重连中'], ['独立 Agent 引擎', humanStatus(runtime.status)], ['版本', runtime.version || '—'], ['模型接口', settings.apiBase || '—'], ['当前模型', state.detail?.thread?.model || settings.model || '—']];
    replace($('runtimeSummary'), rows.map(([name, value]) => { const row = el('div', 'runtime-row'); row.append(el('span', '', name), el('span', '', value)); return row; }));
    $('runtimeError').hidden = !runtime.error;
    $('runtimeError').textContent = runtime.error || '';
    const usage = state.detail?.usage || {};
    replace($('usageCards'), [['输入 token', usage.inputTokens], ['缓存读取 token', usage.cachedInputTokens], ['输出 token', usage.outputTokens]].map(([name, value]) => { const card = el('div', 'usage-card'); card.append(el('strong', '', count(value)), el('span', 'stat-label', name)); return card; }));
    const mcp = state.data?.mcp || [];
    replace($('mcpList'), mcp.length ? mcp.map(server => {
      const ok = ['ready', 'connected', 'running', 'enabled', 'authenticated'].includes(server.status);
      const item = el('div', 'mcp-item');
      item.append(el('span', `status-dot${ok ? '' : ' pending'}`));
      const info = el('div', 'mcp-info'); info.append(el('strong', '', server.name), el('small', '', `${count(server.toolsCount ?? server.toolCount ?? 0)} 个工具`));
      if (server.error) info.append(el('small', 'task-error', server.error));
      item.append(info, el('span', 'mcp-badge', humanStatus(server.status))); return item;
    }) : [el('div', 'empty-panel', '尚无可用的 MCP 服务状态。连接就绪后可刷新查看。')]);
  }
  function showStatus() { renderStatus(); setSidebar(false); openDialog('statusDialog'); }
  $('refreshStatus').addEventListener('click', async () => {
    $('refreshStatus').disabled = true;
    try { await refresh(); renderStatus(); } finally { $('refreshStatus').disabled = false; }
  });

  $('newThread').addEventListener('click', showNewThread);
  $('welcomeNew').addEventListener('click', showNewThread);
  $('openImport').addEventListener('click', showImport);
  $('welcomeImport').addEventListener('click', showImport);
  $('openHistory').addEventListener('click', showHistory);
  $('openSchedules').addEventListener('click', showSchedules);
  $('openSettings').addEventListener('click', showSettings);
  $('openStatus').addEventListener('click', showStatus);
  $('threadStatus').addEventListener('click', showStatus);
  $('toggleSidebar').addEventListener('click', () => setSidebar(!$('sidebar').classList.contains('open')));
  $('sidebarShade').addEventListener('click', () => setSidebar(false));
  $('retryConnection').addEventListener('click', async () => {
    if (state.sessionExpired) { location.reload(); return; }
    if (state.connected && (state.data?.runtime?.apiStatus === 'error' || state.data?.runtime?.error)) {
      $('retryConnection').disabled = true;
      try { state.data = await post('/api/connection/refresh'); renderState(); }
      catch (error) { toast(safeError(error), true); }
      finally { $('retryConnection').disabled = false; }
    } else { connectEvents(); refresh(); }
  });
  for (const button of document.querySelectorAll('[data-close]')) button.addEventListener('click', () => closeDialog(button.dataset.close));
  for (const dialog of document.querySelectorAll('dialog')) dialog.addEventListener('click', event => { if (event.target === dialog) { const rect = dialog.getBoundingClientRect(); if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) dialog.close(); } });
  document.addEventListener('keydown', event => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'n' && !document.querySelector('dialog[open]')) { event.preventDefault(); showNewThread(); }
    if (event.key === 'Escape') setSidebar(false);
  });
  document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
  window.addEventListener('beforeunload', () => { if (state.eventSource) state.eventSource.close(); });
  refresh(); connectEvents();
})();
