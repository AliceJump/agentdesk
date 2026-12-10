import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { StringDecoder } from 'node:string_decoder';

export class Jobs {
  constructor() { this.jobs = new Map(); }
  async run({ command, cwd, yieldMs = 1000, timeoutSeconds = 600 }, { threadId, signal } = {}) {
    if (typeof command !== 'string' || !command.trim() || command.length > 100_000) throw new Error('终端命令为空或过长。');
    if ([...this.jobs.values()].filter(j => !j.done).length >= 12) throw new Error('运行中的终端已达 12 个，请先结束已有任务。');
    const windows = process.platform === 'win32';
    const script = windows ? '[Console]::InputEncoding=[Text.UTF8Encoding]::new($false); [Console]::OutputEncoding=[Text.UTF8Encoding]::new($false); $OutputEncoding=[Text.UTF8Encoding]::new($false);\n' + command : command;
    const child = spawn(windows ? 'powershell.exe' : '/bin/bash', windows ? ['-NoProfile', '-NonInteractive', '-Command', script] : ['-c', command],
      { cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    const id = randomUUID(), job = { id, child, threadId, text: '', cursor: 0, dropped: 0, done: false, exitCode: null };
    this.jobs.set(id, job);
    const append = text => { job.text += text; if (job.text.length > 100_000) { const n = job.text.length - 100_000; job.text = job.text.slice(n); job.dropped += n; } };
    const decoderOut = new StringDecoder('utf8'), decoderErr = new StringDecoder('utf8');
    child.stdout.on('data', b => append(decoderOut.write(b))); child.stderr.on('data', b => append(decoderErr.write(b)));
    const end = (code, error) => { if (job.done) return; job.done = true; job.exitCode = code; clearTimeout(timer); signal?.removeEventListener('abort', abort); if (error) append(error); };
    child.once('close', code => end(code)); child.once('error', () => end(-1, '启动终端失败。'));
    const abort = () => this.stop(id);
    const timer = setTimeout(() => { append('\n[达到运行时间上限，已停止进程]\n'); this.stop(id); }, Math.max(1, Math.min(timeoutSeconds, 3600)) * 1000);
    timer.unref(); signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    await this.wait(job, Math.max(0, Math.min(yieldMs, 30_000)));
    return this.read({ id });
  }
  async wait(job, ms) {
    if (job.done || !ms) return;
    await new Promise(resolve => {
      const end = () => { clearTimeout(timer); job.child.off('close', end); resolve(); };
      const timer = setTimeout(end, ms); job.child.once('close', end);
    });
  }
  async poll({ id, cursor = 0, waitMs = 0, input }, { threadId } = {}) {
    const job = this.jobs.get(id); if (!job || (threadId && job.threadId !== threadId)) throw new Error('终端任务不存在或不属于此会话。');
    if (input !== undefined && !job.done) { if (typeof input !== 'string' || input.length > 50_000) throw new Error('终端输入过长。'); job.child.stdin.write(input); }
    await this.wait(job, Math.max(0, Math.min(waitMs, 30_000)));
    return this.read({ id, cursor });
  }
  read({ id, cursor = 0 }) {
    const job = this.jobs.get(id); if (!job) throw new Error('终端任务不存在。');
    const start = Math.max(0, cursor - job.dropped), output = job.text.slice(start);
    return { id, output, cursor: job.dropped + job.text.length, dropped: Math.max(0, job.dropped - cursor), done: job.done, exitCode: job.exitCode };
  }
  stop(id) {
    const job = this.jobs.get(id); if (!job || job.done) return;
    // Stop only the process tree this application created.
    if (process.platform === 'win32' && job.child.pid) {
      const p = spawn('taskkill.exe', ['/PID', String(job.child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); p.on('error', () => job.child.kill());
    } else job.child.kill('SIGTERM');
  }
  stopThread(threadId) { for (const j of this.jobs.values()) if (j.threadId === threadId) this.stop(j.id); }
  close() { for (const j of this.jobs.values()) this.stop(j.id); }
}
