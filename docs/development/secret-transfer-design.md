# Secret 传输与 Context 作用域管理设计方案

本文档定义 `portable-devshell` `1.2.x` 中基于 **`ctxId` 内存账本** 的 Secret 传输与消费设计，统一覆盖受管 Instance、交互式 PTY 以及无 Worker 的内网 SSH 机器，并收口既有的 Audit 明文偏差。

---

## 1. 设计目标与核心不变量

### 1.1 目标

1. **一套 `ctxId` 内存账本，两种明确消费路径**：
   - **底座**：Control 侧 `extensions/secret` 按 `ctxId` 在纯内存中维护临时 Secret，随 `Context` 销毁自动清零；
   - **路径 1（字面量展开）**：扩展现有 `SecretRewrite` / `SecretExpand`，支持 `${SECRET:KEY}` 与 `${SECRET_B64:KEY}`，覆盖短文本 Token、交互式 PTY 密码（`task_input`）与临时 SSH 命令；
   - **路径 2（文件传输）**：提供 `devshell secret set/put` 文件路径能力，覆盖私钥、证书、`.env` 与二进制文件，同时支持受管 Instance 与无 `devshell` 的内网 SSH 机器。
2. **模型盲传（Model-Blind）**：
   - 模型可以录入（从文件/远端抓取）、列举元数据、通过占位符引用或下发为文件，但**明文不进入 MCP tool result、大模型上下文或本地 Audit SQLite**；
   - 任意在当前 `ctxId` 中写入的 Secret（含其 Base64 形式）均自动纳入该 `ctxId` 的 outbound masking 兜底集合。
3. **零远端侵入**：
   - 面向无 Worker 的内网 SSH 机器，底层直接调用发起侧系统原生 `sftp` / `ssh`，完整继承 `~/.ssh/config`、`ProxyJump`、`ControlMaster` 与 `SSH_AUTH_SOCK`，不在目标机器部署任何 `devshell` 二进制或脚本。
4. **兼容既有配置与边界**：
   - 字面量展开优先查询当前 `ctxId` 内存表，未命中时回退到既有 `instance` 静态 env，保持 1.1.x 向后兼容；
   - 继续遵守 `security.remote` 跨 Instance ACL、`security.mode` 路径边界以及 `secret` 扩展不得枚举全量 config/env 的最小权限不变量。

### 1.2 非目标

- **不做环境变量（env）注入**：不通过 `execution.environment` 或 `BASH_ENV` shell 函数把 `ctxId` Secret 注入子进程环境变量（避免子进程隔离、跨 `bash_run` 轮次生效时机、SSH `SendEnv` 被静默丢弃以及 `env` 误泄露等高误用风险）；
- **不持久化 Secret 明文**：Control 不将 `ctxId` Secret 写入 SQLite、TOML 或磁盘缓存；Control 重启即彻底清空；
- **不暴露返回明文的 MCP Tool**：不新增 `secret_get` 类 MCP 工具，也不允许 `code_eval` 直接返回 Secret 明文；
- **不复用 `artifactDirectTransfer`**：受管 Instance 间的 Secret 文件传输强制走 Control 加密 Transport Relay，禁止走 Artifact 的明文 HTTP direct fast path，也不在 Control/Worker 侧生成可复用 Artifact 快照。

---

## 2. 统一底座：`ctxId` 内存 Secret Store

### 2.1 数据模型与生命周期

Control 进程内存维护按 `ctxId` 隔离的 `ContextSecretStore`：

```ts
export interface ContextSecretEntry {
    readonly key: string;
    /** 原始字节，销毁/覆盖时显式 fill(0) 清零 */
    readonly bytes: Uint8Array;
    readonly createdAtMs: number;
    readonly expiresAtMs?: number;
    readonly once: boolean;
    readonly source: "cli" | "webui" | "tui" | "worker-file" | "ssh-file" | "stdin";
}
```

核心规则：

| 维度 | 约束 |
| --- | --- |
| 作用域 | 严格按 `ctxId` 隔离；跨 `ctxId` 不可见、不可展开、不可下发 |
| `/stateless` 模式 | 无 `ctxId`，所有 `ctxId` Secret 操作直接返回 `secret.contextRequired` |
| 生命周期 | 随 `Context` 关闭、超时淘汰或 Control 进程退出自动 `bytes.fill(0)` 销毁 |
| 键名格式 | `^[A-Za-z0-9_.-]{1,64}$`（避免与占位符语法 `${SECRET:...}` 冲突，禁止 `{`、`}`、空白字符） |
| 容量护栏 | 默认单条上限 `256 KiB`（可配置最高 `1 MiB`）、单 `ctxId` 最多 `32` 条、Control 总内存上限 `16 MiB` |
| 覆盖语义 | 同一 `ctxId` 内同名 `set` 需先将旧 `Uint8Array` 清零再替换，并刷新 masking 缓存 |

### 2.2 跨 Instance 与 ACL 边界

- 同一个 `ctxId` 可附着多个受管 Instance（受入口 `security.remote` ACL 约束）；
- 写入 `ctxId` 的 Secret 默认对该 `ctxId` 内所有已合法附着的 Instance 可用；
- 如需收窄范围，支持可选 `--instance <name>`（或后续按需扩展 allowlist），限定仅指定 Instance 可展开或下发该条目；
- 从某个受管 Instance 读取文件进入 `ctxId`（`set --file`）或下发到某个受管 Instance（`put`）时，均须先通过入口 `security.remote` 裁决及目标 Instance 的 `security.mode` / `approvalPolicy`。

---

## 3. 路径 1：字面量展开（`${SECRET:KEY}` 与 `${SECRET_B64:KEY}`）

### 3.1 占位符语法与查表顺序

扩展 `extensions/secret/src/builtin/rewrite/SecretExpand.ts`，同时识别两种引用：

```text
${SECRET:<KEY>}      原文 UTF-8 展开
${SECRET_B64:<KEY>}  标准 Base64（RFC 4648，不含换行）展开
```

查表优先级：
1. 当前调用关联的 `ctxId` 内存表（若未过期）；
2. 回退至既有 `instance` 静态 env（仅对 `${SECRET:KEY}` 及 UTF-8 字符串生效，保持 1.1.x 兼容）。

校验与转义规则：
- 若 `${SECRET:KEY}` 命中的 `ctxId` 条目包含 NUL 字节（`0x00`）或非法 UTF-8 序列，拒绝原文展开并返回明确错误 `secret.binaryRequiresBase64OrFile`，提示改用 `${SECRET_B64:KEY}` 或 `devshell secret put`；
- 若 `${SECRET_B64:KEY}` 命中任意字节序列（含多行私钥、特殊字符密码、二进制内容），展开为纯 `[A-Za-z0-9+/=]` 字符串，从根源避免 SSH 双层引号转义与换行破坏命令语法；
- 未命中时抛出明确错误，不泄露当前 `ctxId` 或 Instance 中已存在的其他 key 列表；
- **字面量转义（防误触发）**：支持 `\${SECRET:KEY}` / `\${SECRET_B64:KEY}`（或 `$$` 转义）在文档编辑、正则编写等场景原样输出字面文本，避免在 `file_edit` 写文档/代码提及占位符语法时被 `SecretRewrite` 误拦截报错。

### 3.2 典型用法与覆盖范围

因为展开发生在 ToolCall inbound Rewrite 层，天然覆盖所有工具而无需为单个工具写特判：

- **交互式 PTY 密码输入（`task_input`）**：直接发送 `["${SECRET:SUDO_PASS}", "Enter"]` 完成堡垒机、`sudo` 或交互式 SSH 登录；
- **短 Token / API 调用（`bash_run`）**：`curl -H "Authorization: Bearer ${SECRET:API_KEY}" https://...`；
- **临时 SSH 机器单行注入或解码落盘（`bash_run`）**：
  ```bash
  ssh temp-box 'umask 077 && base64 -d > ~/.ssh/deploy.key' <<< '${SECRET_B64:DEPLOY_KEY}'
  ```
- **Code Mode / 文件编辑（`code_eval`、`file_edit`）**：按同一 Rewrite 边界统一处理。

### 3.3 `--once` 消费语义

- 标记 `once: true` 的条目在单次 tool call 的 inbound 展开阶段可被同一 payload 多次引用（例如同一命令引用两处 `${SECRET:TOKEN}`）；
- 在 inbound 展开完成、即将交付执行时，从 `ContextSecretStore` 中标记为已消费并移除（不再允许后续 tool call 引用），但**该次调用的 outbound masking 仍保留其值直至本次响应返回完成**，避免因先删后返导致漏遮蔽。

### 3.4 Outbound Masking 联动

扩展 `extensions/secret/src/builtin/rewrite/SecretMask.ts`：

- 遮蔽集合合并：**本次 inbound 解析过的 Secret** + **当前 `ctxId` 中所有活跃 Secret**（避免模型通过其他方式把 `ctxId` 内已下发的 Secret 打印回 `stdout`）；
- 对每条进入遮蔽集合的 Secret：
  - 若为合法 UTF-8 且长度 `>= 6` 字节，将其原文映射回 `${SECRET:KEY}`；
  - 同时将其标准 Base64 编码（长度 `>= 8` 字符）映射回 `${SECRET_B64:KEY}`；
  - 保留既有规则：按长度降序优先匹配、相同值取字典序稳定的 canonical key、已知 `${SECRET:...}` / `${SECRET_B64:...}` 占位符不重复替换。
- 短于 6 字节的极短值（如纯数字短 PIN）仍对**本次 inbound 显式解析过的条目**生效，但不默认加入全局主动扫描集合，避免把正常终端输出中的常见短字符串误替换为占位符。

---

## 4. 路径 2：文件传输（受管 Instance 与无 Worker 内网 SSH）

文件传输专门承接证书、SSH 私钥、`.env`、keystore 等文件型 Secret，全程保证原子权限 `0600`、零 Artifact 持久化残留、明文不经模型 `stdout`。

### 4.1 受管 Instance 文件传输（Worker `secret` Port）

在 Worker 现有 `envelope` Service 上新增独立 `secret` port（与 `artifact` port 隔离），提供两个轻量 RPC：

| RPC Method | 请求参数 | 行为与安全约束 |
| --- | --- | --- |
| `secret.file.read` | `{ path, workspace?, maxBytes }` | 遵循目标 `security.mode` 路径校验，拒绝符号链接逃逸/目录/FIFO/设备文件，校验文件大小 `<= maxBytes` 后经加密 Transport 返回原始字节 |
| `secret.file.write` | `{ path, workspace?, bytes, mode, overwrite }` | 遵循目标 `security.mode` 路径校验；在目标父目录以 `O_CREAT \| O_EXCL`（模式 `0600` 或指定且不宽于 `0600`）创建临时文件，写入、`fsync` 后原子 `rename` 到目标路径（Windows 下设置仅当前用户可读写 ACL）；默认 `overwrite = false` |

关键约束：
- 强制经由 Control 加密 Transport Relay 传输，**不参与** `artifactDirectTransfer` 明文 HTTP fast path；
- 不落盘到 Worker `ArtifactStore` 或 Control `artifacts/` 目录；
- 当来源与目标都是受管 Instance 时，支持一步跨机中转（Worker A `secret.file.read` → Control 内存 `ctxId` → Worker B `secret.file.write`）。

### 4.2 无 Worker 的内网 SSH 机器（`--ssh`）

面向不能部署 `devshell` 的内网机器，由发起侧 Worker（默认当前 Instance，支持本地或跳板机 Worker）调用本机系统原生 `sftp` / `ssh`，远端零 `devshell` 依赖：

1. **继承本机 SSH 生态**：
   - 直接调用系统 `sftp` / `ssh`，自动生效 `~/.ssh/config`、`ProxyJump`、`ControlMaster`、`IdentityAgent` / `SSH_AUTH_SOCK`；
   - 固定关闭交互式提示（`-o BatchMode=yes`），禁止分配 PTY（`ssh -T`），避免卡死在密码提示或被 TTY 录屏记录回显。
2. **拉取（`set --ssh <host>:<remote_path>`）**：
   - **优先 SFTP**：通过 `sftp -b -` 读取远端文件到内存管道（不起远端 shell、不进 `.bash_history`）；
   - **降级 `ssh -T`**：若远端禁用 SFTP 子系统（或显式指定 `--transport ssh-pipe`），降级为 `ssh -T -o BatchMode=yes -- <host> "cat -- <shell_quoted_path>"`；
   - 严格校验退出码为 `0` 且大小未超 `maxBytes` 后才写入 `ContextSecretStore`；任何非零退出码直接失败并抛弃已读缓冲，防止将报错信息误存为 Secret。
3. **下发（`put --ssh <host>:<remote_path>`）**：
   - **优先 SFTP**：上传到同目录随机临时名，执行 `chmod 600` 后 `rename` 到目标路径（若 `overwrite = false` 先校验目标不存在）；
   - **降级 `ssh -T`**：执行无 PTY 的 `ssh -T -o BatchMode=yes -- <host> "sh -c 'umask 077 && ...'"`，Secret 字节通过加密 `stdin` 写入，远端 `argv`/`ps` 不含明文，写入失败自动清理临时文件。
4. **远端路径与参数安全**：
   - `<host>` 禁止以 `-` 开头（防止 SSH 选项注入）；
   - 降级 `ssh -T` 路径使用严格单引号转义（POSIX single-quote escaping），禁止任何未转义拼接。

---

## 5. 接口契约（CLI / Model / Code Mode / WebUI）

### 5.1 命令面（Native CLI 与 Model Command）

刻意**不提供 `--value <明文>`** 命令行参数，避免明文进入宿主机 shell history 与 `ps`。

```bash
# 1. 写入当前 ctxId（人工侧通过 --ctx <ctxId> 指定；模型侧自动绑定当前 Context）
pbpaste | devshell secret set API_KEY [--once] [--ttl <seconds>]
devshell secret set DEPLOY_KEY --file ~/.ssh/id_ed25519 [--once] [--ttl <seconds>]
devshell secret set DEPLOY_KEY --ssh prod-jump:/etc/app/deploy.key [--once] [--ttl <seconds>]

# 2. 下发为文件（强制 0600，默认不覆盖）
devshell secret put DEPLOY_KEY /dev/shm/deploy.key [--instance <target>] [--overwrite]
devshell secret put DEPLOY_KEY --ssh prod-jump:/dev/shm/deploy.key [--overwrite]

# 3. 查看元数据与清理（绝不回显明文）
devshell secret list
devshell secret delete DEPLOY_KEY
```

### 5.2 Code Mode（`devshell.secret`）

扩展 `extensions/secret/src/builtin/SecretCodeObject.ts`（继续受 Context 与 ACL 约束，所有方法均不返回明文）：
- `devshell.secret.list()` → 返回 `{ key, bytes, once, expiresAtMs? }[]`
- `devshell.secret.setFromFile({ key, path, instance?, ssh?, once?, ttlSec? })`
- `devshell.secret.putToFile({ key, path, instance?, ssh?, overwrite? })`
- `devshell.secret.delete({ key })`

### 5.3 WebUI / TUI 人工录入

在 Context 详情面板增加轻量的 **Context Secrets** 卡片：
- 展示当前 `ctxId` 已存在的 Secret 列表（key、大小、剩余 TTL、是否 `--once`）与删除按钮；
- 提供密码遮罩输入框（`key` + `value` 或本地文件选择 + `once` / `TTL` 选项），提交后直接写入 Control 内存 `ContextSecretStore`，全程不经过模型对话通道。

---

## 6. 安全边界与既有 Audit 偏差修复

### 6.1 修复 Audit 记录明文 Secret 的已知偏差

`docs/operations/security.md` 已记录当前已知安全偏差：ToolCall target 在 inbound Rewrite **之后**创建 Audit scope，导致展开后的真实 Secret 可能进入 Audit SQLite 的 `input` / `inputSummary`。

本次设计将其作为前置收口项一并修复：
1. **Audit 采集点前移**：ToolCall pipeline 在执行 `100-secret-mask` inbound Rewrite **之前**捕获并冻结用于 Audit 持久化的 `auditInput` / `auditInputSummary`（只含 `${SECRET:KEY}` / `${SECRET_B64:KEY}` 占位符）；
2. **Outbound 脱敏一致**：Audit 记录的 `output` / `errorSummary` 取自 outbound Rewrite **之后**的结果，确保经过 `SecretMask` 遮蔽；
3. **Secret 操作审计元数据化**：`secret set` / `put` / `delete` 的审计记录仅保存 `ctxId`、`key`、`byteLength`、`targetKind`（`worker-file` / `ssh-file` / `stdin`）、`instance` 或 `sshHost`、`status`，**不记录明文，也不记录无盐哈希**（避免短 Token 被离线字典反推）。

### 6.2 `secret.environment` Host Interface 升级

保持 `packages/extension/src/domain/secret.ts` 既有的最小权限接口边界（`extensions/secret` 仍不拥有全局 config/env 枚举 capability），将内部 `secret.environment` interface 扩展为：
- **inbound**：接收 `{ names: readonly string[], includeBase64?: boolean }`，由 Host 按当前调用的 `(ctxId, instance)` 优先从 `ContextSecretStore`、其次从 `instance` 静态 env 解析并记录本 scope 已解析的 key（含 `once` 消费标记）；
- **outbound**：不接受任意枚举参数，仅返回本 scope 已解析条目与当前 `ctxId` 活跃遮蔽集合（长度达到阈值）的受控视图，供 `SecretMask` 遮蔽。

---

## 7. 实施分期与验收门禁

建议在 `1.2.x` 按三个可独立合入、可独立回归的阶段推进：

### Phase 1：底座 + 字面量展开 + Audit 修复（核心闭环）
- Control 实现 `ContextSecretStore`（内存持有、Context 销毁回调清零、容量与 TTL 校验）；
- 修复 ToolCall Audit 采集点顺序，新增回归测试断言 Audit SQLite 不含展开后的明文 Secret；
- 扩展 `SecretExpand` / `SecretMask` 支持 `${SECRET_B64:KEY}`、`ctxId` 优先查表、`--once`、占位符转义与 Base64 遮蔽；
- 补齐 `devshell secret set`（stdin）/ `list` / `delete` CLI 及 WebUI Context Secrets 录入卡片。

### Phase 2：受管 Instance 文件传输
- `crates/devshell-worker` 新增 `secret` port 与 `secret.file.read` / `secret.file.write`（`0600` 原子落盘 + `security.mode` 校验）；
- Control / `extensions/secret` 接入 `devshell secret set --file` 与 `devshell secret put`（含跨 Instance 中转与 `security.remote` 校验）；
- 扩展 `devshell.secret` Code Mode 对象。

### Phase 3：无 Worker 内网 SSH 传输（`--ssh`）
- Worker / 发起侧封装系统 `sftp` 优先 + `ssh -T` 降级的只读拉取与 `0600` 原子下发；
- 覆盖 `-` 开头主机名拦截、特殊字符路径转义、SFTP 禁用自动降级、非零退出码丢弃缓冲等负例测试；
- 同步更新 `docs/operations/security.md`、`docs/README.md` 与内置 `devshell-secret` Skill。

### 发布门禁
- 常规门禁：`pnpm typecheck`（含 `check:domain-imports`）、`pnpm lint`、`pnpm version:check`、`cargo test`；
- 专项安全回归：
  1. 跨 `ctxId` 读取/展开/下发均被拒绝；
  2. `/stateless` 调用返回 `secret.contextRequired`；
  3. 包含单双引号、换行、`$`、NUL 字节的 Secret 通过 `${SECRET_B64:KEY}` 与 `secret put` 往返字节完全一致；
  4. `bash_run` / `task_input` 展开 Secret 后，Audit SQLite 与模型可见 `stdout`/`stderr` 均不出现明文或未遮蔽 Base64；
  5. 转义后的 `\${SECRET:KEY}` 在 `file_edit` / `bash_run` 中保持字面文本不触发展开报错。
