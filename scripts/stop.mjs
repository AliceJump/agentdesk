const url = `http://127.0.0.1:${Number(process.env.AGENTDESK_PORT || 4317)}`;
try {
  const health = await fetch(`${url}/health`, { signal: AbortSignal.timeout(3000) });
  if ((await health.json()).app !== 'AgentDesk') throw new Error('此端口运行的不是 AgentDesk。');
  const page = await fetch(url, { signal: AbortSignal.timeout(3000) });
  const cookie = page.headers.get('set-cookie')?.split(';')[0]; await page.arrayBuffer();
  if (!cookie) throw new Error('无法取得工作台会话。');
  const response = await fetch(`${url}/api/shutdown`, { method: 'POST', headers: { Cookie: cookie, 'X-AgentDesk': '1', 'Content-Type': 'application/json' }, body: '{}', signal: AbortSignal.timeout(5000) });
  if (!response.ok) throw new Error('停止请求失败。');
  console.log('AgentDesk 已开始保存状态并退出。');
} catch (e) { console.error(e.message === 'fetch failed' ? 'AgentDesk 当前未运行或无法连接。' : e.message); process.exitCode = 1; }
