# Code Mode

Code Mode 是 Control 的程序化交互入口，以 QuickJS-NG 执行 JavaScript。它与 CLI、MCP 共享业务实现和授权边界，适合组合多步工具调用、筛选大结果、批量读取、并发查询及跨 Instance / 外部 MCP 编排。

## CLI

```bash
# 查看当前可用对象与方法声明
devshell code --dts
devshell code -i demo-local --dts file
devshell code --dts mcp --filter call

# Control 原生操作
devshell code 'await devshell.instance.list()'

# 显式选择 Instance 与 Workspace
devshell code -i demo-local -w /absolute/path/to/project '
  const [status, files] = await Promise.all([
    devshell.bash.run({command:"git status --short"}),
    devshell.file.glob({patterns:["./src/**/*.rs"]})
  ]);
  ({status:status.stdout, entries:files.entries})
'
```

脚本可通过位置参数、`-f / --file` 或标准输入提供；`--timeout <ms>` 控制单次执行时长。示例：

```bash
devshell code -i demo-local -w /repo -f workflow.js
cat workflow.js | devshell code -i demo-local -w /repo -
```

`--dts [target]` 支持 `--filter <text>` 和 `-i/--instance`，不执行脚本。执行支持顶层 await、最后表达式的 completion value 和显式 return；Promise completion 会被等待。CLI 的 Ctrl-C 取消对应执行。

## MCP 模型入口：code_eval

所有 MCP 路由均提供 `code_eval`：需要 Context 的路由先按 [MCP](../concepts/mcp.md) 所用模式完成环境初始化（explicit 模式附带 `ctxId`，自动会话模式不传）；`stateless` 路由无需初始化 Context，执行 `source` 时显式传入目标 Worker 上的绝对路径 `workspace`（仅查 `describe` 时可省略）。

查询声明：

```json
{"describe":"file"}
```

运行：

```json
{"source":"const r = await devshell.file.read({files:[{path:'./README.md',view:'raw'}]}); r.files.map(f=>({path:f.path,content:f.content?.slice(0,1000)}))"}
```

`describe` 与 `source` 互斥；`describe:""` 查看总览，可配合 `filter` 缩小声明。MCP 还支持可选 `timeoutMs`（默认 120000，最大 600000）。实际输出由 endpoint 投影：结构化结果包括 eval/describe 模式、值、日志和元信息；轻量 endpoint 使用精简文本。不要把模型输出的截断提示当作完整值。

Pi 与通用 MCP Shim 默认启用 Code Mode 并复用同一能力，Pi 上模型可直接提交原始 JS（JSON function calling 降级路径仍使用 `{"source":"..."}`）。针对支持 Lark CFG 约束解码的 Provider，Control 会按当前实例启用的扩展动态生成 `devshell.*` island Lark 语法。`code_eval` 不在工具外层暴露 `instance` 参数，脚本内跨机操作通过 `devshell.instance(...)` 完成并受入口 `[security].remote` ACL 校验：自动管理端点按 Instance 名直连且省略 `workspace` 时自动附着远程 `homeDirectory`，手动管理端点则继续使用 Context opaque handle 隔离。见 [Agent 接入](../getting-started/agent.md)。

跨实例时不会继承入口实例的工作区。手动模式下省略工作区时使用该目标已附着的工作区。Stateless 模式下，`withWorkspace` 和 `instance` 指定的工作区也必须是绝对路径。`name` 和 `handle` 只能指定一个。手动模式访问远端时，`handle` 必须来自当前 Context 的 `devshell.instance.list()`。访问本机直接使用 `devshell`。

## 对象模型

| 对象 | 作用 |
| --- | --- |
| `devshell.help()` / `devshell.help("file")` | 查询可见命名空间或方法的紧凑 TypeScript 声明 |
| `devshell.bash.run` | 执行普通 Pipe / PTY 命令 |
| `devshell.file.read / glob / grep / edit` | 文件读取、查找、搜索与有序编辑 |
| `devshell.task` | 当前作用域内的任务操作 |
| `devshell.instance` | 在权限允许时发现和访问 Instance |
| `devshell.mcp(profile).<tool>(args)` | 已配置外部 MCP profile 的原生工具调用 |
| `devshell.browser` / `devshell.computer` | 已安装并授权的 Browser / Computer Extension 原生对象，支持 callable 作用域 handle（如 `devshell.browser("work")`、`devshell.computer({ windowId })`） |
| 其他 Extension 对象 | 由安装的 Extension 通过 `code.objects` 声明，实际名称和方法使用自省获取 |

方法参数与底层工具契约相对应，例如 `file.glob` 返回 `entries`，`file.read` 返回 `files`，而 `bash.run` 返回执行结果。外部 MCP 方法可返回 content、structuredContent 等 MCP 数据。命名空间是否可用取决于当前 audience、Instance、Context 与 Extension；不能假设管理端全部对象对模型开放。

省略 Browser 或 Computer 目标可以使用默认配置。显式指定 `profile`、`windowId`、`display` 时须传入非空字符串。字段拼写错误或类型不符会终止调用，以免误操作默认浏览器或当前窗口。

外部 MCP 工具名与 `help`、`describe`、`tools`、`listTools`、`then` 冲突时，使用 `await devshell.mcp.call({ name: "ops", tool: "describe", arguments: {} })`。`remote.help()` 会标明这些保留名称。

Worker 方法按目标 Instance 已注册的工具提供。未绑定 Instance 或目标尚未注册工具时，目录不会补入其他实例的方法。跨实例脚本可用 `peer.file.help()` 查看目标端声明。

独立的只读查询适合 `Promise.all`；有数据依赖或共享文件/终端输入的操作应按依赖顺序执行。例如先读取，再根据真实内容编辑，避免并发改写同一资源。

## 执行边界

- QuickJS runtime 提供受限的 JavaScript 与 DevShell 对象，不是 Node.js 进程；不能用 `require`、Node 文件系统或任意宿主 API 绕过工具权限。
- 模型执行绑定原 Context，原生对象方法仍受对应的 ToolCall、ACL、Review/Rewrite、执行与审计约束；CLI 管理端的权限范围不能等同于模型。
- 调用有执行时间、内存、结果大小与队列等护栏。Promise 并发不构成跨工具事务，脚本失败不会自动回滚已经完成的操作。
- 超时和取消覆盖等待句柄关闭的阶段。执行结束后才打开的句柄也会被回收。
- 方法入参和 Handle 目标必须可无损表示为 JSON。省略参数时传入 `{}`，显式 `null` 由方法 Schema 校验。Handle 目标在创建时固定。不要传入 `Date`、自定义 `toJSON` 或包含 Symbol 键的对象。Schema 声明为 `integer` 的入参必须在 JavaScript 安全整数范围内。
- 顶层 `undefined` 表示无返回值。返回对象中含 `undefined`、`BigInt` 或循环引用时执行报错，请在脚本中显式转换为 JSON 值。
- 返回值与日志数组各有默认 256 KiB 的 UTF-8 JSON 预算，包含预览元数据、转义字符和日志条目结构。CLI 文本模式会在标准错误流提示截断。结构化输出可检查 `meta.truncatedValue` 和 `meta.truncatedLogs` 判断截断。脚本异常和超时的 `details.logs` 最多保留最后 20 条已接收的日志。
- Extension `code.objects` 使用统一的 generation-scoped 对象及 handle ABI；已打开的类型化句柄在扩展热更新后继续使用打开时的调用契约，`handle.help()` 也显示该版本的声明。关于 ABI、对象注册和原生方法投影，见 [Code Mode 设计文档](../development/code-mode-design.md) 与 [Extension Code Mode 统一 ABI 设计](../development/extension-code-mode-unified-design.md)。

运行时的 `.d.ts` 为对象 API 的权威参考；本文不复制完整动态目录。
