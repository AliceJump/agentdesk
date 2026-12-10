import fs from 'node:fs/promises';
import { spawn } from 'node:child_process';
import path from 'node:path';

export function secretProvider(dataDir) {
  let cached;
  return async () => {
    if (process.env.AGENTDESK_API_KEY) return process.env.AGENTDESK_API_KEY;
    if (cached) return cached;
    if (process.platform !== 'win32') {
      try { cached = (await fs.readFile(path.join(dataDir, 'api-key'), 'utf8')).trim(); return cached; }
      catch { return null; }
    }
    const file = path.join(dataDir, 'api-key.dpapi');
    try { await fs.access(file); } catch { return null; }
    const script = `[Console]::InputEncoding=[Text.UTF8Encoding]::new($false);[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)\nAdd-Type -AssemblyName System.Security\n$p=[Console]::In.ReadToEnd()\n$b=[IO.File]::ReadAllBytes($p)\n$d=[Security.Cryptography.ProtectedData]::Unprotect($b,$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)\n[Console]::Out.Write([Text.Encoding]::UTF8.GetString($d))`;
    const out = await new Promise((resolve, reject) => {
      const p = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      let value = ''; p.stdout.on('data', b => { value += b; }); p.stderr.resume();
      const timer = setTimeout(() => { p.kill(); reject(new Error('解密模型密钥超时。')); }, 15_000);
      p.on('error', () => { clearTimeout(timer); reject(new Error('无法读取本机加密模型密钥。')); });
      p.on('close', code => { clearTimeout(timer); code === 0 ? resolve(value.trim()) : reject(new Error('模型密钥无法由当前 Windows 用户解密。')); });
      p.stdin.end(file);
    });
    cached = out; return out;
  };
}
