import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

const json = (v) => JSON.stringify(v);
const parse = (v, fallback = null) => { try { return JSON.parse(v); } catch { return fallback; } };
export const now = () => new Date().toISOString();

export class Store {
  constructor(file) {
    mkdirSync(path.dirname(file), { recursive: true });
    this.db = new DatabaseSync(file);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;
      CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS threads (
        id TEXT PRIMARY KEY, title TEXT NOT NULL, workspace TEXT NOT NULL, model TEXT NOT NULL,
        source_id TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        busy INTEGER NOT NULL DEFAULT 0, turn_id TEXT, status TEXT NOT NULL DEFAULT 'idle',
        usage TEXT NOT NULL DEFAULT '{}', import_stats TEXT, source_hash TEXT);
      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES threads(id), role TEXT NOT NULL,
        content TEXT NOT NULL DEFAULT '', type TEXT NOT NULL DEFAULT 'message', status TEXT NOT NULL DEFAULT 'completed',
        created_at TEXT NOT NULL, tool_name TEXT, turn_id TEXT);
      CREATE INDEX IF NOT EXISTS messages_thread ON messages(thread_id,created_at);
      CREATE TABLE IF NOT EXISTS history (
        source_id TEXT NOT NULL, step_index INTEGER NOT NULL, type TEXT NOT NULL, role TEXT NOT NULL,
        created_at TEXT, content TEXT NOT NULL, tool_summary TEXT NOT NULL, truncated INTEGER NOT NULL,
        raw TEXT NOT NULL, record_hash TEXT NOT NULL, PRIMARY KEY(source_id,step_index));
      CREATE TABLE IF NOT EXISTS schedules (
        id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES threads(id), prompt TEXT NOT NULL,
        next_run_at TEXT NOT NULL, interval_minutes INTEGER NOT NULL DEFAULT 0,
        enabled INTEGER NOT NULL DEFAULT 1, status TEXT NOT NULL DEFAULT 'waiting',
        created_at TEXT NOT NULL, last_run_at TEXT, last_turn_id TEXT, error TEXT);
      CREATE TABLE IF NOT EXISTS schedule_runs (
        schedule_id TEXT NOT NULL, due_at TEXT NOT NULL, status TEXT NOT NULL,
        turn_id TEXT, started_at TEXT NOT NULL, completed_at TEXT,
        PRIMARY KEY(schedule_id,due_at));
      CREATE TABLE IF NOT EXISTS events (
        id TEXT PRIMARY KEY, source TEXT NOT NULL, payload TEXT NOT NULL,
        created_at TEXT NOT NULL, handled_at TEXT);
      CREATE TABLE IF NOT EXISTS context_items (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, thread_id TEXT NOT NULL REFERENCES threads(id),
        item TEXT NOT NULL, active INTEGER NOT NULL DEFAULT 1, created_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS context_thread ON context_items(thread_id,active,seq);
      CREATE TABLE IF NOT EXISTS tool_runs (
        thread_id TEXT NOT NULL REFERENCES threads(id), call_id TEXT NOT NULL, name TEXT NOT NULL,
        status TEXT NOT NULL, output TEXT, started_at TEXT NOT NULL, completed_at TEXT,
        PRIMARY KEY(thread_id,call_id));
      CREATE TABLE IF NOT EXISTS tasks (
        id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES threads(id), title TEXT NOT NULL,
        status TEXT NOT NULL, details TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS agent_links (child_id TEXT PRIMARY KEY REFERENCES threads(id),parent_id TEXT NOT NULL REFERENCES threads(id),created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS event_bindings (
        id TEXT PRIMARY KEY, thread_id TEXT NOT NULL REFERENCES threads(id),
        server TEXT NOT NULL, tool TEXT NOT NULL, args TEXT NOT NULL DEFAULT '{}',
        interval_seconds INTEGER NOT NULL DEFAULT 15, enabled INTEGER NOT NULL DEFAULT 0,
        prompt TEXT NOT NULL, last_poll_at TEXT, error TEXT);
    `);
    // A disconnected run may already have performed external effects. Never replay it.
    this.db.exec(`UPDATE threads SET busy=0, status='interrupted', turn_id=NULL WHERE busy=1;
      UPDATE messages SET status='interrupted' WHERE status IN ('running','inProgress');
      UPDATE schedules SET enabled=0,status='interrupted',error='上次运行被中断，已暂停；确认结果后再启用。' WHERE status='running';
      UPDATE schedule_runs SET status='interrupted' WHERE status='running';`);
  }
  close() { this.db.close(); }
  context(threadId) { return this.db.prepare('SELECT item FROM context_items WHERE thread_id=? AND active=1 ORDER BY seq').all(threadId).map(r => parse(r.item)); }
  appendContext(threadId, items) {
    this.transaction(() => { const q = this.db.prepare('INSERT INTO context_items(thread_id,item,created_at) VALUES (?,?,?)');
      for (const item of items) q.run(threadId, json(item), now()); });
  }
  compactContext(threadId, summary, keepCount) {
    this.transaction(() => {
      const rows = this.db.prepare('SELECT seq,item FROM context_items WHERE thread_id=? AND active=1 ORDER BY seq').all(threadId);
      const tail = keepCount ? rows.slice(-keepCount).map(r => parse(r.item)) : [];
      this.db.prepare('UPDATE context_items SET active=0 WHERE thread_id=? AND active=1').run(threadId);
      const q = this.db.prepare('INSERT INTO context_items(thread_id,item,created_at) VALUES (?,?,?)');
      for (const item of [summary, ...tail]) q.run(threadId, json(item), now());
    });
  }
  claimTool(threadId, callId, name) {
    const r = this.db.prepare("INSERT OR IGNORE INTO tool_runs(thread_id,call_id,name,status,started_at) VALUES (?,?,?,'running',?)").run(threadId, callId, name, now());
    return !!r.changes;
  }
  tool(threadId, callId) { return this.db.prepare('SELECT * FROM tool_runs WHERE thread_id=? AND call_id=?').get(threadId, callId); }
  finishTool(threadId, callId, output, status = 'completed') {
    this.db.prepare('UPDATE tool_runs SET status=?,output=?,completed_at=? WHERE thread_id=? AND call_id=?').run(status, output, now(), threadId, callId);
  }
  tasks(threadId) { return this.db.prepare('SELECT id,title,status,details,updated_at AS updatedAt FROM tasks WHERE thread_id=? ORDER BY updated_at').all(threadId); }
  upsertTask(threadId, { id = randomUUID(), title, status = 'pending', details = '' }) {
    const owned = this.db.prepare('SELECT thread_id FROM tasks WHERE id=?').get(id);
    if (owned && owned.thread_id !== threadId) throw new Error('任务不属于当前会话。');
    this.db.prepare('INSERT INTO tasks VALUES (?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,status=excluded.status,details=excluded.details,updated_at=excluded.updated_at')
      .run(id, threadId, title, status, details, now()); return { id, title, status, details };
  }
  transaction(fn) {
    this.db.exec('BEGIN IMMEDIATE');
    try { const r = fn(); this.db.exec('COMMIT'); return r; }
    catch (e) { this.db.exec('ROLLBACK'); throw e; }
  }
  settings(defaults = {}) {
    const s = { ...defaults };
    for (const r of this.db.prepare('SELECT key,value FROM settings').all()) s[r.key] = parse(r.value);
    return s;
  }
  setSettings(values) {
    this.transaction(() => {
      const q = this.db.prepare('INSERT INTO settings VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value');
      for (const [k, v] of Object.entries(values)) q.run(k, json(v));
    });
  }
  threadRow(r) {
    if (!r) return null;
    return { id: r.id, title: r.title, workspace: r.workspace, model: r.model, sourceId: r.source_id,
      createdAt: r.created_at, updatedAt: r.updated_at, busy: !!r.busy, turnId: r.turn_id, status: r.status,
      usage: parse(r.usage, {}), importStats: parse(r.import_stats), sourceHash: r.source_hash };
  }
  threads() { return this.db.prepare('SELECT * FROM threads ORDER BY updated_at DESC').all().map(r => this.threadRow(r)); }
  thread(id) { return this.threadRow(this.db.prepare('SELECT * FROM threads WHERE id=?').get(id)); }
  threadForSource(sourceId) { return this.threadRow(this.db.prepare('SELECT * FROM threads WHERE source_id=? ORDER BY created_at LIMIT 1').get(sourceId)); }
  addThread({ id, title = '新会话', workspace, model, sourceId = null }) {
    const t = now();
    this.db.prepare('INSERT INTO threads(id,title,workspace,model,source_id,created_at,updated_at) VALUES (?,?,?,?,?,?,?)')
      .run(id, title, workspace, model, sourceId, t, t);
    return this.thread(id);
  }
  updateThread(id, changes) {
    const keys = { title: 'title', busy: 'busy', turnId: 'turn_id', status: 'status', model: 'model', workspace: 'workspace', usage: 'usage', importStats: 'import_stats', sourceHash: 'source_hash' };
    const pairs = Object.entries(changes).filter(([k]) => keys[k]);
    if (!pairs.length) return;
    this.db.prepare(`UPDATE threads SET ${pairs.map(([k]) => `${keys[k]}=?`).join(',')},updated_at=? WHERE id=?`)
      .run(...pairs.map(([k, v]) => k === 'busy' ? +!!v : ['usage', 'importStats'].includes(k) ? json(v) : v), now(), id);
  }
  messageRow(r) {
    return { id: r.id, threadId: r.thread_id, role: r.role, content: r.content, type: r.type, status: r.status,
      createdAt: r.created_at, toolName: r.tool_name, turnId: r.turn_id };
  }
  messages(threadId, limit = 600) {
    return this.db.prepare('SELECT * FROM (SELECT rowid AS seq,* FROM messages WHERE thread_id=? ORDER BY rowid DESC LIMIT ?) ORDER BY seq')
      .all(threadId, limit).map(r => this.messageRow(r));
  }
  message(id) { const r = this.db.prepare('SELECT * FROM messages WHERE id=?').get(id); return r ? this.messageRow(r) : null; }
  addMessage({ id = randomUUID(), threadId, role, content = '', type = 'message', status = 'completed', toolName = null, turnId = null, createdAt = now() }) {
    this.db.prepare(`INSERT INTO messages(id,thread_id,role,content,type,status,created_at,tool_name,turn_id)
      VALUES (?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET content=excluded.content,status=excluded.status,tool_name=excluded.tool_name`)
      .run(id, threadId, role, String(content).slice(0, 2_000_000), type, status, createdAt, toolName, turnId);
    return id;
  }
  appendMessage(id, delta) {
    this.db.prepare('UPDATE messages SET content=substr(content || ?,1,2000000) WHERE id=?').run(delta, id);
  }
  finishTurn(threadId, turnId, status) {
    this.updateThread(threadId, { busy: false, turnId: null, status: status === 'completed' ? 'idle' : status });
    this.db.prepare("UPDATE messages SET status=? WHERE thread_id=? AND turn_id=? AND status IN ('running','inProgress')")
      .run(status, threadId, turnId);
  }
  importRecords(data) {
    let changed = 0;
    this.transaction(() => {
      const q = this.db.prepare(`INSERT INTO history VALUES (?,?,?,?,?,?,?,?,?,?)
        ON CONFLICT(source_id,step_index) DO UPDATE SET type=excluded.type,role=excluded.role,created_at=excluded.created_at,
        content=excluded.content,tool_summary=excluded.tool_summary,truncated=excluded.truncated,raw=excluded.raw,record_hash=excluded.record_hash
        WHERE record_hash<>excluded.record_hash`);
      for (const r of data.records) changed += q.run(data.sourceId, r.step_index, r.type, r.role, r.createdAt || '', r.content || '',
        json(r.toolSummary || []), +!!r.truncated, typeof r.raw === 'string' ? r.raw : json(r.raw), r.recordHash || '').changes;
    });
    return changed;
  }
  searchHistory(threadId, query, limit = 12) {
    const thread = this.thread(threadId);
    if (!thread) throw new Error('会话不存在。');
    const q = String(query || '').trim().slice(0, 200);
    if (!q) return { results: [], total: 0 };
    const words = q.split(/\s+/).slice(0, 8);
    const escape = s => s.replace(/[\\%_]/g, '\\$&');
    const terms = words.map(w => `%${escape(w)}%`);
    let result = [];
    let total = 0;
    if (thread.sourceId) {
      const where = `source_id=? AND ${words.map(() => "content LIKE ? ESCAPE '\\'").join(' AND ')}`;
      total = this.db.prepare(`SELECT count(*) AS n FROM history WHERE ${where}`).get(thread.sourceId, ...terms).n;
      result = this.db.prepare(`SELECT step_index,role,content,truncated,created_at FROM history WHERE ${where} ORDER BY step_index DESC LIMIT ?`)
        .all(thread.sourceId, ...terms, limit).map(r => ({ stepIndex: r.step_index, role: r.role, content: snippet(r.content, words[0]), truncated: !!r.truncated, createdAt: r.created_at }));
    }
    const where = `thread_id=? AND ${words.map(() => "content LIKE ? ESCAPE '\\'").join(' AND ')}`;
    total += this.db.prepare(`SELECT count(*) AS n FROM messages WHERE ${where}`).get(threadId, ...terms).n;
    const recent = this.db.prepare(`SELECT id,role,content,created_at FROM messages WHERE ${where} ORDER BY rowid DESC LIMIT ?`)
      .all(threadId, ...terms, limit).map(r => ({ messageId: r.id, role: r.role, content: snippet(r.content, words[0]), truncated: false, createdAt: r.created_at }));
    return { results: [...recent, ...result].slice(0, limit), total };
  }
  readHistory(threadId, start, end) {
    const t = this.thread(threadId);
    if (!t?.sourceId) return { records: [] };
    const rows = this.db.prepare('SELECT step_index,role,type,content,tool_summary,truncated FROM history WHERE source_id=? AND step_index BETWEEN ? AND ? ORDER BY step_index LIMIT 20')
      .all(t.sourceId, start, Math.min(end, start + 50));
    let budget = 24_000;
    const records = rows.map(r => { const content = r.content.slice(0, Math.max(0, budget)); budget -= content.length;
      return { stepIndex: r.step_index, role: r.role, type: r.type, content, tools: parse(r.tool_summary, []), truncated: !!r.truncated || content.length < r.content.length }; });
    return { records };
  }
  scheduleRow(r) { return r && { id: r.id, threadId: r.thread_id, prompt: r.prompt, nextRunAt: r.next_run_at, intervalMinutes: r.interval_minutes,
    enabled: !!r.enabled, status: r.status, lastRunAt: r.last_run_at, lastTurnId: r.last_turn_id, error: r.error }; }
  schedules() { return this.db.prepare('SELECT * FROM schedules ORDER BY next_run_at').all().map(r => this.scheduleRow(r)); }
  schedule(id) { return this.scheduleRow(this.db.prepare('SELECT * FROM schedules WHERE id=?').get(id)); }
  addSchedule({ threadId, prompt, nextRunAt, intervalMinutes = 0 }) {
    const id = randomUUID();
    this.db.prepare('INSERT INTO schedules(id,thread_id,prompt,next_run_at,interval_minutes,created_at) VALUES (?,?,?,?,?,?)')
      .run(id, threadId, prompt, nextRunAt, intervalMinutes, now());
    return this.schedule(id);
  }
  enableSchedule(id, enabled) {
    const s = this.schedule(id);
    if (s && enabled && s.status !== 'running' && this.db.prepare('SELECT 1 FROM schedule_runs WHERE schedule_id=? AND due_at=?').get(id, s.nextRunAt)) {
      const step = s.intervalMinutes * 60_000, base = Date.parse(s.nextRunAt);
      const next = step ? base + Math.max(1, Math.floor((Date.now() - base) / step) + 1) * step : Date.now() + 1000;
      this.db.prepare('UPDATE schedules SET next_run_at=? WHERE id=?').run(new Date(next).toISOString(), id);
    }
    this.db.prepare("UPDATE schedules SET enabled=?,status=CASE WHEN status='running' THEN status ELSE ? END,error=NULL WHERE id=?")
      .run(+enabled, enabled ? 'waiting' : 'paused', id);
  }
  deleteSchedule(id) {
    this.transaction(() => { this.db.prepare('DELETE FROM schedule_runs WHERE schedule_id=?').run(id); this.db.prepare('DELETE FROM schedules WHERE id=?').run(id); });
  }
  claimSchedule(id, dueAt) {
    return this.transaction(() => {
      const r = this.db.prepare('INSERT OR IGNORE INTO schedule_runs VALUES (?,?,\'running\',NULL,?,NULL)').run(id, dueAt, now());
      if (!r.changes) return false;
      this.db.prepare("UPDATE schedules SET status='running',last_run_at=?,error=NULL WHERE id=?").run(now(), id);
      return true;
    });
  }
  setScheduleTurn(id, dueAt, turnId) {
    this.db.prepare('UPDATE schedule_runs SET turn_id=? WHERE schedule_id=? AND due_at=?').run(turnId, id, dueAt);
    this.db.prepare('UPDATE schedules SET last_turn_id=? WHERE id=?').run(turnId, id);
  }
  completeSchedule(id, dueAt, status, error = null) {
    this.transaction(() => {
      const s = this.schedule(id); if (!s) return;
      this.db.prepare('UPDATE schedule_runs SET status=?,completed_at=? WHERE schedule_id=? AND due_at=?').run(status, now(), id, dueAt);
      if (status !== 'completed') {
        this.db.prepare('UPDATE schedules SET enabled=0,status=?,error=? WHERE id=?').run(status, error || '任务未完成，已暂停以免重复执行。', id); return;
      }
      const step = s.intervalMinutes * 60_000;
      if (step) {
        const base = Date.parse(dueAt), next = base + Math.max(1, Math.floor((Date.now() - base) / step) + 1) * step;
        this.db.prepare('UPDATE schedules SET next_run_at=?,status=?,error=NULL WHERE id=?').run(new Date(next).toISOString(), s.enabled ? 'waiting' : 'paused', id);
      } else this.db.prepare("UPDATE schedules SET enabled=0,status='completed',error=NULL WHERE id=?").run(id);
    });
  }
}

function snippet(text, term) {
  const i = text.toLowerCase().indexOf(term.toLowerCase()), start = Math.max(0, i - 180);
  return (start ? '…' : '') + text.slice(start, start + 1800) + (text.length > start + 1800 ? '…' : '');
}
