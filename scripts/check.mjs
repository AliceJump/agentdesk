import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import path from 'node:path';
const files = ['src', 'public', 'scripts'].flatMap(dir => readdirSync(dir).filter(f => /\.(mjs|js)$/.test(f)).map(f => path.join(dir, f)));
for (const file of files) { const result = spawnSync(process.execPath, ['--check', file], { stdio: 'inherit' }); if (result.status !== 0) process.exit(result.status || 1); }
console.log(`语法检查通过：${files.length} 个文件。`);
