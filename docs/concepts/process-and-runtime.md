# 进程托管与交互运行时（Process Host）

Portable Devshell 的核心价值之一，是让命令执行、后台服务和交互式终端**不随一次 HTTP 请求或单个 AI 会话（Context）的结束而崩溃**。从 `v1.1.0` 起，Worker 彻底移除了对外部 `tmux` 进程和内置 `psmux` 的运行时依赖，改为由 Rust Worker 原生托管的 **Process Host** 统一管理所有 Pipe 任务、PTY 交互任务与持久化终端。

工具参数细节见 [进程工具参考](../tools/process.md)，与会话作用域的关系见 [Context 模型](./context.md)。

---

## 为什么把进程生命周期交给 Worker 托管

在传统 MCP 或远程命令执行方案中，命令通常绑在单次 RPC 或临时子 Shell 上，带来三个痛点：

- **断连即杀进程**：网络抖动、SSE/HTTP 断开或模型超时后，正在跑的构建或开发服务器被直接 `SIGHUP`/`SIGTERM`。
- **交互式程序不可控**：`ssh`、`gdb`、REPL、分页器或需要二次确认的 CLI 在纯管道模式下容易卡死，无法查看实时屏幕内容或发送方向键、`Ctrl-C` 等控制序列。
- **跨端接管困难**：AI 跑起来一个服务或调试会话后，人类无法在本地终端（TUI）、Web UI 或移动端无缝接管同一个 PTY。

Process Host 将**进程实体**与**客户端视图**解耦：

```text
CLI / TUI / Web UI / Android / MCP Client
          │  (attach / poll / send-keys / inspect / close)
          ▼
     Control Plane（鉴权、审批、durable Wait、多端同步）
          │  (Protobuf Envelope + Stream)
          ▼
     Rust Worker — Process Host（独占拥有子进程与 PTY 句柄）
          ├── Pipe Tasks（一次性构建、测试、脚本、非交互服务）
          ├── PTY Tasks（交互式 CLI、REPL、调试器，默认 120×36 虚拟终端）
          └── Persistent Terminals（跨会话持久交互终端，支持人机无缝接管）
```

---

## 三类托管实体

| 类型 | 创建方式 | 特性与适用场景 |
| --- | --- | --- |
| **Pipe Task** | `bash_run(pty=false)` | 标准 `stdin`/`stdout`/`stderr` 管道捕获，输出干净无终端控制符；适合构建、测试、日志型后台服务。不能通过 `task_input` 发送交互按键。 |
| **PTY Task** | `bash_run(pty=true)` | 启动时分配伪终端（默认 `120×36`）并维护虚拟终端屏幕状态（VT 解析）；适合 REPL、交互式安装器、TUI 调试程序，支持按键发送与屏幕快照。 |
| **Persistent Terminal** | `task_manage(command="create")` 或 Web/TUI 新建 | 面向长周期交互的持久终端，可在多个工具调用之间持续保留 Shell 环境、工作目录与历史状态，并允许人类随时从 TUI / Web UI / Android 接入接管。 |

> **后台服务规范**：在 Process Host 下启动开发服务器或监听进程时，应直接在前台运行并配合较短的 `waitMs`（例如 `waitMs = 3000`），**不要**使用 Shell 的 `&` 后台化。这样 Worker 才能持续持有该进程组、追踪其标准输出，并在需要时通过 `task_manage(command="close")` 干净终止。

---

## 统一四工具模型

面向模型与自动化脚本，所有进程与终端操作收敛为四个职责正交的工具：

1. **`bash_run`（启动并同步等待）**
   - 在指定绝对路径 `cwd` 下以非登录 Shell 执行命令，支持按需覆盖或移除环境变量（`env` 设为 `null` 可移除继承变量）。
   - `waitMs` 控制同步等待窗口（默认 `10,000 ms`，上限 `3,600,000 ms`）。若命令在窗口内结束，直接返回 `exitCode` 与输出；若仍在运行，**不会中止进程**，而是返回 `task`（任务 ID）与 `cursor` 供后续继续跟踪。
2. **`task_input`（增量轮询与 PTY 按键注入）**
   - 仅传 `task` + `cursor`（不传或传空 `input`）：按游标增量拉取新输出，适合持续观察日志。
   - 传入 `input`（仅限 PTY 任务/终端）：支持类似 `tmux send-keys` 的控制键记法（如 `Enter`、`C-c`、`Up`、`Tab`、`Escape`），也可开启 `literal = true` 发送纯字面文本而不解析键名。
   - 支持 `untilExit = true` 等待任务结束，结合长 `waitMs` 可进入持久化等待。
3. **`task_inspect`（只读查看 PTY 屏幕）**
   - 专为 PTY 任务与持久终端设计，直接读取当前虚拟终端的可见屏幕内容与光标状态，**不消费输出游标**。适合检查 TUI 界面、交互菜单或确认提示词是否出现。
4. **`task_manage`（生命周期管理）**
   - 统一负责列举当前执行作用域内的活动任务与终端（`list`）、显式创建持久终端（`create`）以及关闭/终止任务（`close`）。

---

## 游标、输出截断与保留输出文件

为了让长输出既不撑爆模型上下文，又不丢失关键错误日志，Process Host 制定了严格的输出契约：

- **游标绑定任务**：`cursor` 严格绑定到具体的 `taskId`。跨任务复用游标会被拒绝，避免读取到错位字节流。
- **UTF-8 安全截断**：当单次返回的输出超过上下文预算时，Worker 按 UTF-8 字符边界做安全截断，不会产生乱码或截断多字节字符，并明确告知已截断范围。
- **Retained Output Artifacts（保留输出文件）**：超长命令输出不会直接丢弃，而是落盘保留在 Worker 的托管输出路径中，并在返回结果里给出可读路径。调用方可以直接用 `file_read`（按行号范围 `selector`）或 `file_grep` 精确回查任意片段。

---

## 终止语义：`killRequested` 与真实退出

在真实操作系统中，“发出终止信号”与“进程彻底退出并释放端口/文件锁”是两件不同的事。Process Host 明确区分这两种状态：

- **`killRequested`（已请求终止）**：表示 Control/Worker 已经向目标进程组发送了终止信号，但尚未观测到操作系统回收该进程。
- **Observed Exit（已观测退出）**：只有当 Worker 真正收到进程退出状态（`exitCode` 或终止信号）后，任务才进入终态。

如果调用 `task_manage(command="close")` 时进程捕获了信号或正在清理资源，结果会如实反映终止请求与当前退出状态，避免上层逻辑误以为端口已经立即释放而立刻重启冲突。

---

## 长任务 Durable Wait 与自动脱离

构建大型 Rust/C++ 项目、跑完整测试套件或执行数据迁移往往耗时数分钟，远超单次 HTTP/MCP 请求的合理同步等待时间。Process Host 与 Control 协作提供了 **Durable Wait** 机制：

- **触发阈值**：在绑定了有状态 Context 的调用中，当 `bash_run` 的 `waitMs >= 180000`（3 分钟）或 `task_input(untilExit = true)` 的 `waitMs >= 120000`（2 分钟）时，长等待会自动脱离同步 HTTP 请求，转为 Control 侧的持久化等待（Durable Wait）。
- **不断链、不占阻塞连接**：命令继续在 Worker 上安静运行；即使客户端网络断开重连，任务与等待状态依然保留在 Control。
- **完成重入与恢复**：任务结束或触发超时边界时，结果与恢复上下文会被保留，供模型或客户端按 `taskId` / `cursor` 精确接续，无需从头重跑。

---

## 多端实时协同与人机接管

因为 PTY 状态由 Worker 原生维护并通过统一流式通道向外广播，同一个运行中的终端可以被多种客户端同时观察或接管：

- **Web UI**：在 Object & Space Explorer 及终端视图中实时查看 PTY 屏幕、日志流并发送输入。
- **本地 TUI（`devshell tui`）**：直接附着到本机或远端 Worker 的持久终端，获得接近原生 SSH 的低延迟交互体验（详见 [TUI 直连设计](../development/tui-worker-direct-design.md)）。
- **Android 客户端**：在移动端查看长任务进度、审批高风险命令或接入实时终端。

---

## 相关文档

- [Context 模型](./context.md)
- [网络与传输层](./network-and-transport.md)
- [安全模型与权限边界](./security-model.md)
- [进程工具参考](../tools/process.md)
- [TUI 与 Worker 直连设计](../development/tui-worker-direct-design.md)
