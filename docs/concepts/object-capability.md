# 对象与能力模型（Object-Capability）

从 `v1.4.0` 开始，Portable Devshell 引入以**唯一对象身份（Object）+ 命名空间投影（Space）+ 方法级能力（Capability）**为核心的统一访问与管理模型。无论调用方来自 CLI、Web UI、MCP 工具、QuickJS Code Mode，还是插件内部回调，看到的都是同一棵逻辑对象树在各自空间中的投影，并经过同一套鉴权、审计与撤权机制裁决。

更底层的协议数据结构、模块映射与演进决策见 [Object-Capability 架构设计](../development/object-capability-design.md)。

---

## 为什么需要 Object-Capability 模型

在早期多实例与插件演进过程中，各业务面容易出现三类结构性割裂：

- **同一能力在多入口重复实现**：同一个功能往往要分别写一套 CLI 命令、HTTP API、Web 页面、MCP 工具和 Code Mode 包装，权限校验散落在路由层和各业务处理器中，极易出现“MCP 挡住了，但 CLI 或 Code Mode 没挡住”的口子。
- **跨实例访问与隔离边界模糊**：当一个 AI 会话（Context）从入口实例 A 出发访问远端实例 B 时，很容易陷入“要么全放开，要么写死特例”的困境，也容易因为远端策略传递导致权限意外扩大。
- **动态策略变更难以穿透长生命周期操作**：如果权限只在发现或建立连接时检查一次，后续收紧白名单、执行 `mask` 或禁用插件后，旧句柄和后台长连接仍可能继续运行。

Object-Capability 模型将**对象实体本身**与**某个空间里能看到、能调到什么**彻底拆开：全局只维护一份权威对象注册表，不同主体通过非传递的 `bind mount` 投影视图访问其中裁剪后的子集。

---

## 对象模型与稳定身份

### 四类核心对象

Control 内的对象注册表（`ObjectRegistry`）统一管理四类 `DevObject`：

| 对象类型（`kind`） | 典型路径 | 说明 |
| --- | --- | --- |
| `control` | `/control/*`、`/config/*`、`/extensions*`、`/network/*`、`/debug/*` | 控制面全局管理对象，挂载于根命名空间顶级目录：`/control/{overview,server,auth,secret,toolcalls,skills}`、`/config/*`、`/extensions*`、`/network/{reverse,peers,direct}`、`/debug/{leases,runtime}` 等 |
| `instance-bundle` | `/instances/<name>` | 实例容器对象，聚合该实例上的 Worker 工具与已启用插件能力（同级 `/instances/workspace-envs` 管理跨实例工作区环境映射） |
| `capability` | `/instances/<name>/<cap>` | 挂载在实例上的具体能力对象（如 `file`、`bash`、`terminal`、`artifact`、`secret`、`browser` 等） |
| `context` | `/contexts/<ctxId>` | 会话运行时上下文对象（类似 Linux `/proc` 里的运行态视图），承载 `workspace`、`mask` 与会话态数据 |

### 稳定 UUID 与重命名/重建边界

对象路径是给人看和给配置匹配的投影视图，**不是权威身份**。

- **Control Root** 拥有固定 UUID（`00000000-0000-4000-8000-000000000001`）。
- **Instance** 在通过 `instance create` 创建时生成并落盘随机 UUIDv4 `id` 到 `~/.devshell/control/instances/<name>.toml`。
  - **改名或迁移**保留原 UUID，已有授权与资源归属不中断。
  - **删除后同名重建**分配全新的随机 UUID，绝不继承旧实例的句柄、绑定或存量资源归属。
  - 存量未迁移的老配置在只读加载时按确定性命名空间兜底派生，不破坏原有 TOML 注释与格式；一旦删除老实例即同步作废其归属记录。
- **Capability** 的对象 ID 由 `uuidv5(instanceUuid, capabilityId)` 确定性派生，天然绑定到所属实例。

---

## Root Namespace 与 Context Space 投影

DevShell 借鉴 Linux Mount Namespace 与 `/proc` 的设计，严格区分**所有者根空间**与**会话投影空间**：

```text
Root Namespace（Owner 视角）
├── /control/                      控制面全局枢纽（overview / server / auth / secret / toolcalls / skills）
├── /instances/                    持久化实例层（彼此平级，不嵌套 peers/ 或 contexts/）
│   ├── workspace-envs             跨实例工作区环境映射（Workspace Envs）
│   ├── local/                     本机默认实例及其已启用 capability
│   └── prod-gpu/                  远端实例及其已启用 capability
├── /config/                       配置树（control / mcp / web / network / extensions / instances）
├── /extensions/                   扩展注册表与全局扩展能力（含 access、artifact 等）
├── /network/                      网络与连接拓扑（reverse / peers / direct）
├── /debug/                        运行态诊断（leases / runtime / logs）
└── /contexts/                     运行态会话层（类似 /proc）
    └── <ctxId>/                   各活跃 Context 的状态、绑定与 mask

                │  按入口 security.remote + Context mask + 角色做非传递 bind mount
                ▼

Context Space（以入口实例 local 为例的 MCP / Agent 视角）
├── /                              ← 绑定自 /instances/local（同时提供 "current" 别名）
│   ├── file / bash / terminal / artifact ...
├── /instances/
│   └── prod-gpu/                  ← 仅当 local 的 security.remote 允许且未被 mask 时投影
└── /context                       ← 绑定自 /contexts/<ctxId>（类似 /proc/self，禁止 unmask）
```

### 四条核心安全不变量

1. **挂载非传递（Non-Transitive Mount）**：实例 A 允许访问 B，B 允许访问 C，绝不意味着从 A 进入的 Context 可以访问 C。可达性始终以**原始入口实例**的 `security.remote` 为上限。
2. **权限只减不增（Monotonic Attenuation）**：Context 的 `mask` 只能把可见集合或方法集合做窄，不能扩权，也不能从 Context 内部自我 `unmask`。一旦某个目标被 `mask`，它在发现视图、别名、显式绑定和已有句柄上同步失效。
3. **无可见即不存在（Invisible = NotFound）**：对于越权或被隐藏的对象、实例或方法，对非 Owner 主体统一返回 `object.notFound`，不向模型或受限客户端泄露远端实例或能力的拓扑存在性。
4. **单路径独立裁决（No Cross-Path Privilege Stitching）**：每次 `invoke()` 只沿着当前选定的唯一对象路径叠加该路径上的 Bundle 限制、Capability 限制、委托范围与领域归属规则，绝不拼接两条不同路径的权限。

### 入口默认绑定与特殊空间

- **本机默认实例**：单机存在多个已启用 `local` 实例时，根空间默认绑定优先级为：显式 `defaultInstance` > 当前存活 `local` 实例中静态 `createdAt` 最早者，避免因进程启动竞态导致默认目标漂移。
- **Stateless 端点（`/<inst>/mcp/stateless`）**：每个入口实例共享一个常驻且**冻结只读（Frozen）**的 `stateless-ctx`——不挂载可写 `/context`（禁止 `mask`、`discard`、`secret set/put` 及修改共享 `workspace`），强制使用绝对路径，保证并发无状态请求之间零共享可变状态与零串台。
- **细粒度控制面委托**：默认情况下 `/instances` 的创建、启停、更新与删除等管理方法归 Owner 根树；若需要让特定入口的会话执行受控的实例管理，可通过入口配置的 `[security.control].instances`（如允许 `create` / `enable` / `disable` / `update` / `rename` / `delete` 的子集）以及动态 `bind-control` 以挂载裁剪的方式精确放权，且仍受入口 `security.remote` 与 Context `mask` 约束。

---

## Owner 平权、视角切换与权限解释

### Owner 平权

DevShell 不把“本地 Socket”与“远程通道”划分成不同的管理权限等级：

- 本机受信任通道（`local-socket`）与获得完整 Owner 授权的远程会话（`oauth2`、`bearer-token`、`pair-code`、`web-session`）共享同一棵 Root Namespace，管理权限完全一致。
- 通道仅用于认证方式、审计来源标记和判断客户端是否具备本地输入能力（例如远程终端没有本地 `cwd`）。
- 仅获得某个实例的 MCP 访问权不等于获得 Owner 权限。

### 视角切换与只读诊断

Owner 在日常排查或验证策略时，可以直接以任意空间视角查看对象树并解释鉴权决策，而不必真正切走身份：

```bash
# 查看当前视角下的对象树与某个能力的可见方法
devshell auth explain /instances/prod-gpu/artifact transfer --as ctx:<ctxId>

# 模拟特定空间投影检查是否被 remote-acl、mask 或 capability-permission 拦截
devshell --as space:instance:local auth explain /instances delete
```

鉴权决策会按明确层级给出原因（`space`、`visibility`、`status`、`remote-acl`、`mask`、`path`、`capability-permission`、`allowed`），同时审计日志始终保留真实操作主体（`actor`）。

---

## 插件禁用与存量资源治理

在插件化架构下，禁用某个实例上的插件不能导致已发布的外部资源变成“无人能管的孤儿”：

- 对 **Context / 非 Owner 空间**：插件禁用后，对应能力对象从该实例视图中完全卸载，任何调用均返回 `object.notFound`。
- 对 **Owner 根树**：若能力声明了存量维护面（`maintenanceWhenDisabled: true`），Control 会在 `/instances/<name>/<ext>` 上保留一个 `disabledMaintenanceFacet`——**拒绝所有新建类业务方法**（如新建分享或发起新传输），但允许 Owner 直接对存量资源执行只读查询、撤销或取消操作（如列出并撤销存量 Artifact Share），无需为了清理先重新启用插件。

---

## ObjectCore 运行时与实时撤权

Control 内部的 `ObjectCore` 由五个协作组件构成，负责把静态定义与动态策略串联成闭环：

1. **Registry & Storage**：统一保存对象定义、实例状态、能力状态、Context 视图，以及持久化/内存状态节点（`sqlite` / `ephemeral` / `secret-ephemeral`）与事件流节点（`StreamNode`），通过单调递增的 `revision` 与 `policyEpoch` 驱动变更广播。
2. **SpaceProjection**：按 `EffectiveSpace` 缓存投影视图，一旦注册表或策略发生变化立即失效缓存并刷新发现视图（包括 MCP 工具列表与 Code Mode `.d.ts`）。
3. **ObjectDispatcher**：每次调用都完整执行路径解析、空间可见性检查、权限评估、参数校验与处理器分发，并写入结构化鉴权审计（`AUTH_AUDIT`）。
4. **RevocationLeaseManager**：为长生命周期、流式或持续副作用操作（如 PTY 终端、后台命令、`artifact.transfer`、`browser`、`computer` 推流）签发可续期租约（默认 TTL 30 秒），状态机严格区分 `active → committed → notified → confirmed-stopped`。
   - **在线撤权**：策略收紧、`mask` 生效、插件禁用或实例下线时，Control 立即停止续租、触发本地 `AbortSignal` 并主动通知执行端中止。
   - **离线兜底**：若 Worker 恰好断线，受保护操作最多只能在剩余租期内继续，到期后由 Worker 自行停止；重连后必须重新鉴权，不能凭旧租约恢复。
5. **HandleSession**：在 Code Mode 等支持对象句柄的场景中，每次经由旧句柄调用方法都会在当前空间和最新策略下重新鉴权，彻底杜绝“持有旧引用绕过新策略”。

---

## 一份定义，四个消费面

每个扩展能力只需声明一次 Canonical 对象定义（`capability.objects`），即可自动投影到四类消费界面：

- **CLI**：生成子命令、参数帮助与结构化输出。
- **Web UI（Object & Space Explorer）**：自动接入对象树浏览、方法调用表单、流式日志与视角切换，详见 [Object & Space Explorer 设计](../development/object-explorer-design.md)。
- **Code Mode**：生成对应命名空间的 TypeScript `.d.ts` 声明，并在 QuickJS 沙箱中作为 `devshell.<cap>` 或 `devshell.instance("<name>").<cap>` 提供调用。
- **MCP**：仅当方法显式设置 `mcp.enabled === true` 且受众包含 `model` 时，按权限投影为顶层 MCP 工具。

---

## 相关文档

- [系统架构](./architecture.md)
- [Context 模型](./context.md)
- [安全模型与权限边界](./security-model.md)
- [插件与扩展体系](./extensions.md)
- [Object-Capability 架构设计](../development/object-capability-design.md)
- [Object & Space Explorer 设计](../development/object-explorer-design.md)
