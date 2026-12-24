# Agent Skills

portable-devshell 的 Skill 功能由 builtin **Skill Extension** 提供。Extension 运行在 Control：负责 native 本机 discovery、model Worker workspace discovery、catalog、内容快照与显式传输；Worker 不实现 Skill 协议，也不会在 provider 生命周期里自动同步 Skill。

各 Extension 可通过静态扩展点 `skill.entries` 声明内置 Skill（例如 `skill` 提供统一的运维/自维护/拓展指南 `devshell-admin`，`instance` 提供 `devshell-remote`，`secret` 提供 `devshell-secret`，`browser` 提供 `devshell-browser`，`computer` 提供 `devshell-computer`，`web` 提供 `devshell-web`）。Control 启动或扩展变更时，会在不激活 lazy Extension 的前提下把内置 Skill 同步到 Control 主机的 `~/.devshell/skills/<name>/`，并在 `~/.devshell/control/skills/builtin-manifest.json` 记录内容哈希与访问策略（用户未修改的内置 Skill 随扩展升级自动更新，用户自定义修改过的 Skill 不会被覆盖）。

Skill 到达目标 Worker 后只是普通文件（位于目标机的 `~/.devshell/skills/<name>/`）。Agent 可直接用 `file_read` / `file_grep` / `bash_run` 读取或调用已到达目标机的 Skill，也可通过 model `devshell skill load/read` 或 Code Mode `devshell.skill.load/read` 按需读取 Control catalog 内容。

## 目录优先级

native `devshell skill` 在 Control 主机按以下顺序查找同名 Skill：

```text
1. project  <workspace>/.agents/skills/<name>/
2. managed  ~/.devshell/skills/<name>/
3. global   $XDG_CONFIG_HOME/agents/skills/<name>/
```

没有 `XDG_CONFIG_HOME` 时 global 根使用：

```text
~/.config/agents/skills
```

同名 Skill 只采用最高优先级来源，低优先级副本会以 warning 报告，而不是合并两个目录。

## Skill 结构

一个 Skill 至少是目录中的：

```text
<name>/
  SKILL.md
  ... optional related files
```

`SKILL.md` 是入口。相关文件可以是脚本、README、配置模板等。frontmatter 支持 `name`、`description`、`disable-model-invocation` 以及可选的 `metadata`（如 `devshell-extension`、`devshell-requires`）。Native/Control catalog 读取会检查 canonical path，拒绝逃逸 Skill root。Model Worker project 读取校验 Skill name 和相对文件路径（拒绝绝对路径及 `..`），实际文件访问经过 Worker tools 的 workspace/security policy。

## Native CLI

```bash
devshell skill list [--workspace <directory>]
devshell skill search <query> [--workspace <directory>]
devshell skill load <name> [--workspace <directory>]
devshell skill inspect <name> [--workspace <directory>]
devshell skill read <name> <path> [--workspace <directory>]
devshell skill push <name|--all> <instance...> [--workspace <local-directory>]
devshell skill push <name|--all> --tag <tag> [--workspace <local-directory>]
devshell skill get <name> <instance> [--workspace <local-directory>]
```

以上 native 命令读取 Control 主机文件，因此只接受 Owner CLI 调用。本机直连时 CLI 会把调用者真实工作目录作为 Extension invocation context 传给 Control（Skill Extension 不使用 Control daemon 自己的 `process.cwd()`）；当通过 `PORTABLE_DEVSHELL_CONTROL_URL` 连接远端 Control 时，CLI 不会发送本机 `workingDirectory`，需显式指定 `--workspace <dir>`。可用 `devshell skill <subcommand> --help` 或 `devshell help skill <subcommand>` 查看单个子命令参数。

在 Web UI（Object Explorer）中也可通过 **`/control/skills`** 浏览当前 Skill 目录、检查各实例投影漂移（比对 `catalogHash` 与 `localHash`、`projectedAt`），并在二次确认后执行单个推送覆盖或批量 `Sync All`。

`inspect` 当前与 `load` 使用同一完整加载语义；`get` 是单 Skill `push` 的兼容别名。

### `list`

只返回轻量 metadata：

```text
name
description
source
```

为了得到 description，会读取 `SKILL.md` 的有限 preview，而不会遍历/返回所有 Skill 内容。

### `search`

在 `name + description` 上做不区分大小写的 substring 过滤。它先执行同样的分层 discovery，因此同名优先级规则保持一致。

### `load` / `inspect`

读取完整 `SKILL.md`，并列出 related files：

```text
bytes
content
description
name
relatedFiles
source
sourcePath
```

### `read`

按需读取一个 related file：

```bash
devshell skill read my-skill scripts/check.sh --workspace /project
```

`SKILL.md` 本身必须使用 `load`，不能通过 `read` 绕过入口语义。

### `push` / `get`

`push`（及别名 `get`）把当前 discovery 选中的 Skill 主动传输到目标 Worker 的真实目录 `~/.devshell/skills/<name>/`：

```bash
devshell skill push my-skill remote-dev --workspace /local/project
devshell skill push --all remote-dev --workspace /local/project
devshell skill push my-skill build-1 build-2 --workspace /local/project
devshell skill push --all --tag prod --workspace /local/project
```

`push` 支持一次指定多个目标 Instance，或通过 `--tag <tag>` 批量推送到所有已启用且包含该标签的 Instance；多机推送按主机独立容错，单台失败不会阻断其余目标。

流程是：

```text
Control Skill source
    -> Extension asset snapshot (content-addressed)
    -> Worker Resource Host prepares ~/.devshell/skills
    -> Artifact transfer
    -> ~/.devshell/skills/<name>/ on the target Worker
```

Worker Resource Host 校验并准备 `~/.devshell/skills`（拒绝符号链接劫持）；Artifact receive 负责 payload 校验、staging 与目标替换。这条主动传输链路不打开 Worker tool session，也不调用 `bash_run`。SSH/Docker/Podman/Reverse 不参与 Skill 语义，也没有另一套 tar/mv shell installer。

`push` / `get` 是显式操作，不会因为 instance start、RPC reconnect 或 provider install 自动复制整套 catalog。重复传输同名 Skill 会用新快照替换该目标 Skill；其他目标 Skill 不受影响。

## Model command 与 Code Mode

模型通过 MCP `bash_run` 中的 Context-bound `devshell` shim 使用 `devshell skill ...`（由 `capability.objects` 自动投影），或在 `code_eval` 中使用 `devshell.skill.*`：

```bash
devshell skill list
devshell skill search <query>
devshell skill load <name>
devshell skill inspect <name>
devshell skill read <name> <path>
```

这两个模型入口共享同一套会话权限过滤与脱敏规则：
- 不支持 `push` / `get`、`--workspace` 或任意目标 instance；
- 从当前 Context 注入权威 `instance` 与 `workspace`，通过 Worker `file_glob/file_read`（`view: "raw"` + 分页续读）读取当前 workspace 的 `.agents/skills`；
- 与 Control 的 managed/global catalog（`~/.devshell/skills` 与 `$XDG_CONFIG_HOME/agents/skills`）合并，project 同名优先；
- 按入口实例 `security.remote` ACL 与已安装/启用扩展状态自动过滤内置 Skill（例如 `security.remote = []` 时隐藏 `devshell-remote`，已安装且启用 `browser`/`computer`/`web` 时自动暴露对应 Skill），并隐藏 `disable-model-invocation: true` 的 Skill；
- 结果去掉 Control `sourcePath`。

## Pi 插件与外部 Agent

- **Pi 插件**：启动时依次扫描当前 Worker workspace 的 `.agents/skills`、`.pi/skills`、目标 Worker 的 `~/.devshell/skills`，并自动从 Control Skill catalog 补齐目标机尚未同步的内置/托管 Skill（如远端 SSH/容器实例上的 `devshell-remote`），按当前会话的远程路由权限与实例扩展启用状态过滤后注入 `<available_skills>` 与 `/skill:<name>`；目标机上的 Skill 直接通过 `file_read` 读取，仅存在于 Control catalog 的 Skill 通过 `devshell skill load <name>` 或 `devshell.skill.load({ name })` 读取。
- **外部 Agent（`mcp-shim` / `stateless` 等）**：可在 `AGENTS.md` 或对话提示中直接引导模型读取 `~/.devshell/skills/`，需要跨机使用带脚本 Skill 时通过 `devshell skill push` 主动传输到目标机。

## 安全边界

Skill 是**指令与代码资产**，不是天然可信的数据：

- project Skill 由项目仓库控制；
- managed/global Skill 由 Control 主机用户环境控制；
- `skill load/read` 只读取文本，不自动执行相关脚本；
- `skill push/get` 只传输选中的资产，不执行 Skill 内容；
- Resource Host 拒绝符号链接劫持的目标目录；
- Artifact transfer 只能传输 Extension 已安装的 asset generation，不能借此读取任意 Control host path；
- 后续执行 Skill 中建议的 shell/tool 操作仍经过普通 tool policy、Approval、Audit 与 workspace 安全边界。
