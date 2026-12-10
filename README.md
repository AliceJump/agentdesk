# AgentDesk 1.0.0

连接本机 **codex-muti API** 的独立 Agent 工作台。浏览器是界面，任务引擎在本机 Node.js 进程中运行；不依赖 Codex CLI、Codex app-server 或 Antigravity 的执行服务。

## 启动

Windows 双击 `start.cmd`，打开 `http://127.0.0.1:4317`。已配置的电脑直接使用。

程序要求 **Node.js 22.15 或更新版本**、正在运行的 codex-muti，以及 Edge 或 Chrome（浏览器工具使用）。启动器先查找 `runtime/node.exe`，再查找本机已有 Node.js。没有第三方 npm 依赖，不需要 `npm install`。

```powershell
node src/server.mjs --open
```

首次配置模型密钥时运行：

```powershell
node scripts/configure.mjs
```

配置向导打开真实的 Codex Pool 本机控制台，在“应用接入”中为 AgentDesk 创建一个独立模型密钥，并用 Windows DPAPI 存到当前账户下。已有密钥时只验证连接。向导不读取已有账户的登录凭据，不输出密钥，也不复制到剪贴板。

程序默认连接 `http://127.0.0.1:3210/api/v1`。它走 codex-muti 的专用应用密钥兼容入口，模型仍由 codex-muti 提供和调度。

## 使用方式

在侧栏选择会话后直接输入任务。模型自行选择工具，应用不插入额外审核模型或逐次操作确认。上游服务自身的规则、权限与额度由服务方控制。

界面提供实时输出、可展开的工具结果、停止按钮、会话切换、历史检索、任务与监听、运行状态和设置。设置中的工作目录与模型用于新会话；每个已有会话保留自己的工作目录和模型。

会话选择会保留在本机。也可使用 `http://127.0.0.1:4317/?thread=会话ID` 直接打开一个已有会话；有效的链接会更新当前浏览器的会话偏好。后台刷新其他标签页不会覆盖显式保存的默认会话。

关闭网页后后台任务继续运行。双击 `stop.cmd` 可保存状态并退出，也可以关闭启动终端。程序重启时保留已保存的上下文，但不会自动重放被中断且结果未知的工具操作。

### 工具

| 能力 | 实现 |
|---|---|
| 文件与目录 | 读取、写入、唯一文本替换、可选 SHA256 校验、本地图片 |
| 终端 | Windows PowerShell，UTF-8 输出，长任务读取、输入、停止 |
| 网页 | HTTP 网页正文、上游 Responses 网页搜索 |
| 浏览器 | 独立 Edge/Chrome 配置目录，打开、快照、点击、填写、按键、截图、标签页 |
| MCP | 读取 Antigravity 的 `mcp_config.json`，支持 stdio、Streamable HTTP 和旧 SSE，按工具原始 schema 调用 |
| 历史 | 导入的旧记录和新会话全文检索、按 step 读取 |
| 长任务 | 持久待办、一次或周期定时任务、MCP 事件轮询与去重 |
| 并行 | 最多三个同时运行的子代理，进度查询、追加说明、停止 |

MCP 工具通过 `mcp_list_tools` 检索完整定义，再由 `mcp_call_tool` 调用；这样能使用原服务的全部已连接工具，同时保持模型提示前缀稳定。浏览器工具使用 AgentDesk 自己的配置目录，不占用现有浏览器会话。

事件监听可在聊天中描述，例如“每 30 秒读取指定 MCP 服务的新事件，按事件 ID 去重，再在这个会话处理”。模型会配置 `watch_mcp`。在“任务与监听”里可以查看、暂停、恢复或删除。只有显式创建的监听才会运行。

## 旧会话与上下文

“导入 Antigravity”读取原 `brain/<会话UUID>/.system_generated/logs/transcript.jsonl` 的固定快照。程序保存可读历史的原始记录副本、step 索引、来源哈希、截断标记和产物目录，并将最近检查点与最近对话组成最多 36,000 字符的初始上下文。

旧工具调用作为历史资料保留，不会被执行；旧进程、浏览器句柄和定时器也不会被误认为仍在运行。原日志已经截断的部分会明确标记，导入不会猜测缺失内容。更新导入按来源和 step 去重，有修改的记录按哈希更新。

新会话把 Responses 输入、完整响应、工具结果、用量和任务状态写入本地 SQLite。后续请求由客户端携带完整的有效上下文；不使用服务端 `previous_response_id`。达到配置的上下文阈值后生成交接摘要，并保留完整工具调用组和原始归档供检索。摘要失败时保留原上下文。

工具执行有持久记录。同一个调用 ID 的完成结果直接复用；如果上次执行被中断、结果未知，则保留未知状态并让模型先检查实际结果。SSE 断流或缺少完成事件不会使部分工具调用开始执行。

## 缓存与用量

同一会话使用稳定的 `session-id` / `thread-id` 请求头，并按稳定顺序发送工具定义。应用保留上游返回的加密 reasoning 项以便后续接续，不把它转换为明文。

“运行状态”里的缓存 token 来自实际响应的 `usage.input_tokens_details.cached_tokens`。这是真实的模型服务报告；没有报告的缓存量不会被推算成命中。Antigravity 原服务的计算缓存不能直接复制到新服务；新服务在后续请求中建立自己的缓存。模型服务缓存与本机保存的聊天历史是两种不同数据。

## 本机数据

默认目录：`%LOCALAPPDATA%\AgentDesk`。

| 文件或目录 | 内容 |
|---|---|
| `agentdesk.sqlite` 及 WAL 文件 | 会话、上下文、历史索引、工具执行记录、任务和事件 |
| `api-key.dpapi` | 仅当前 Windows 用户可解密的模型密钥 |
| `model-key-info.json` | 密钥名称和 ID，不含密钥值 |
| `workspace` | 默认工作目录 |
| `browser-profile` | 独立浏览器资料 |
| `artifacts` | 浏览器截图等本地产物 |

备份时先退出 AgentDesk，再复制整个数据目录。Windows DPAPI 密钥绑定当前用户；迁移到另一台电脑时重新创建专用模型密钥。

可通过环境变量覆盖 `AGENTDESK_DATA_DIR`、`AGENTDESK_PORT`。非 Windows 环境可以通过 `AGENTDESK_API_KEY` 提供密钥。密钥不进入代码仓库、交付 ZIP、操作日志或状态接口。

## 验证与开发

```powershell
node scripts/check.mjs
node --test test/*.test.mjs
```

`scripts/acceptance.mjs` 是显式运行的真实环境验收，使用当前模型 API，会产生真实请求，并在程序工作目录创建验收文件。四个阶段分开启动用于验证跨进程续聊：

```powershell
node scripts/acceptance.mjs 1
node scripts/acceptance.mjs 2
node scripts/acceptance.mjs 3
node scripts/acceptance.mjs 4
```

第 1 阶段验证模型、MCP、导入和文件/终端工具；第 2 阶段验证重启记忆、缓存报告、独立浏览器、定时任务与子代理；第 3 阶段验证网页检索和模型使用导入历史；第 4 阶段使用真实模型压缩验收会话并验证记忆接续。它们使用同一个数据目录及端口，运行时应先退出已有工作台。结果保存在忽略目录 `.research`，不会包含模型密钥。

源码分工：`api.mjs` 处理 Responses/SSE，`engine.mjs` 编排独立 Agent，`store.mjs` 持久化，`tools.mjs` 提供本机工具，`mcp.mjs` 连接原工具服务，`browser.mjs` 操作独立浏览器，`importer.mjs` 导入旧记录，`server.mjs` 提供本机 HTTP/SSE 界面。

交付版本的实际测试环境、验收结果与已知边界见 [docs/VALIDATION.md](docs/VALIDATION.md)。
