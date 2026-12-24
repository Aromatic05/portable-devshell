# Object-Capability 架构设计

> 本文基于 `v1.4.0` 现行实现与 Object-Capability RFC（Revision 1–3 终稿决策）整理，面向 Control、Extension、Code Mode 与多端 UI 维护者。概念层总览见 [对象与能力模型](../concepts/object-capability.md)；历史早期草案见 [Code Mode 设计](./code-mode-design.md)、[Extension 与 Code Mode 统一对象体系](./extension-code-mode-unified-design.md) 与 [Endpoint 远端实例管理设计](./endpoint-remote-design.md)。

---

## 1. 背景与根本矛盾

在 `v1.3.x` 之前，DevShell 的能力暴露与权限校验分散在多条平行链路中：

- **重复胶水代码**：同一个业务能力往往需要分别为 CLI、HTTP/Web UI、MCP 工具、QuickJS Code Mode 编写参数解析、权限判断和错误映射，导致四端行为漂移。
- **权限与拓扑耦合**：早期通过 `services.provides`、`code.objects`、`extensions.model` 以及零散的路由中间件拼装权限，容易出现“某条新入口漏检 `security.remote` 或 `mask`”的回归。
- **跨实例与长任务撤权缺失**：一旦句柄或远端引用被缓存到会话或沙箱闭包中，策略收紧或插件禁用很难同步贯穿到进行中的流式任务。

**根因**：系统缺少一个位于所有入口之下的**单一权威对象层（ObjectCore）**，没有把“对象实体身份”与“某主体在某空间下的投影视图”解耦。

---

## 2. 核心抽象：Root Namespace、非传递 Bind Mount 与四条不变量

借鉴 Linux Mount Namespace 与 `/proc` 的模型，Control 内部只维护一棵全局权威对象树（Root Namespace），所有非 Owner 会话看到的都是按策略实时投影出来的裁剪视图（Context Space）：

```text
Root Namespace（Owner，无遮蔽）
├── /control/                      控制面枢纽（overview / server / auth / secret / toolcalls / skills）
├── /instances/                    持久化实例层（严格平级，不含 peers/ 或 contexts/）
│   ├── workspace-envs             跨实例工作区环境映射（Workspace Envs）
│   ├── local/                     实例 bundle（UUIDv4）
│   │   ├── file, bash, ...        Worker 工具投影能力（uuidv5(instUuid, capId)）
│   │   └── terminal, artifact, ... Extension 能力对象
│   └── prod-gpu/
├── /config/                       配置树（control / mcp / web / network / extensions / instances）
├── /extensions/                   扩展注册表与全局扩展能力（含 access、artifact 等）
├── /network/                      网络与连接拓扑（reverse / peers / direct）
├── /debug/                        运行态诊断（leases / runtime / logs）
└── /contexts/                     易失运行态层（类似 /proc）
    └── <ctxId>/

            │  按 entryInstance.security.remote + ctx.mask + actor 非传递投影
            ▼

Context Space（mcp-client / 受限空间）
├── /                              ← bind mount 自 /instances/<entry>（若无同名实例则附带 "current" 别名）
├── /instances/<peer>              ← 仅投影 entry 的 security.remote 允许且未被 mask 的远端实例
└── /context                       ← bind mount 自 /contexts/<ctxId>（类似 /proc/self，禁止 unmask）
```

### 四条不可违背的安全不变量

1. **非传递挂载（Non-Transitive）**：A 允许 B、B 允许 C 不推导 A 允许 C；可达性永远以**原始入口实例**的 `security.remote` 为上限。
2. **单调收敛（Monotonic Attenuation）**：`mask` 只能把集合做窄，不能从 Context 内部 `unmask`；按目标身份覆盖别名、显式绑定和自动挂载，且跨 Context TTL 休眠/恢复持久生效。
3. **不可见即不存在（Invisible = NotFound）**：对非 Owner 主体，被策略隐藏或未挂载的目标统一返回 `object.notFound`，不暴露拓扑信息。
4. **单路径裁决（No Privilege Stitching）**：`invoke()` 只沿本次选定的单一对象路径组合 Bundle 限制、Capability 限制、插件委托范围与领域资源归属，严禁跨路径拼接权限。

---

## 3. 权威身份、核心类型与鉴权层级

实现入口位于 `packages/control/src/object/Types.ts` 与 `packages/control/src/object/Public.ts`。

### 3.1 稳定 UUID 规则

- **Control Root UUID**：固定常量 `CONTROL_ROOT_UUID = "00000000-0000-4000-8000-000000000001"`。
- **Context Namespace**：固定命名空间 `DEVSHELL_CONTEXT_NAMESPACE = "6ba7b814-9dad-11d1-80b4-00c04fd430c8"`。
- **Instance UUID**：
  - 经 `instance create` 新建的实例强制生成随机 UUIDv4 `id` 并落盘至 `~/.devshell/control/instances/<name>.toml`。
  - `InstanceRegistry` 加载时强制校验全局 `id` 唯一性，复制模板导致的重复 UUID 直接报错拒绝加载。
  - 改名/迁移保留原 UUID；删除后同名重建必须分配新 UUID，绝不继承旧句柄、绑定或存量资源归属。
  - 存量未迁移的老 TOML 在只读加载阶段按 `uuidv5(NAMESPACE, "legacy:" + name)` 做内存兜底，不破坏原文件注释与排版；删除存量老实例时同步作废其归属记录。
- **Capability UUID**：确定性派生 `uuidv5(instanceUuid, capabilityId)`。

### 3.2 核心类型契约

```ts
type DevObjectKind = "capability" | "context" | "control" | "instance-bundle";

type OwnerChannel = "bearer-token" | "local-socket" | "oauth2" | "pair-code" | "web-session";

type Actor =
    | { kind: "owner"; channel: OwnerChannel; subjectId?: string }
    | { kind: "mcp-client"; entryInstanceId: string; entryInstanceName: string; subjectId?: string }
    | { kind: "extension"; extensionId: string; parentActor: Actor }
    | { kind: "system" };

type EffectiveSpace =
    | { kind: "root" }
    | {
          kind: "context";
          ctxId: string;
          entryInstanceId: string;
          entryInstanceName: string;
          stateless?: boolean;
      };

type AuthDecisionLayer =
    | "space"
    | "visibility"
    | "status"
    | "remote-acl"
    | "mask"
    | "path"
    | "capability-permission"
    | "allowed";

type ObjectErrorCode =
    | "object.invalidPath"
    | "object.invalidTarget"
    | "object.notFound"
    | "object.permissionDenied";
```

### 3.3 对象图与领域存储边界

ObjectCore 只维护**轻量权威对象图与通用状态/流节点**，不吞并业务领域的权威数据库：

- 规则投影（如实例下的能力列表）由策略实时计算；显式绑定（如 Context 对远端实例的 `Ref`）只维护一份权威记录。
- 业务领域数据（例如 `ArtifactShare`、Secret 密文、Recall 索引）仍归属各领域存储；框架负责统一鉴权与上下文传递，领域只定义一次资源归属规则（例如 `artifact.shares`、`artifact.revoke` 共享同一归属裁决函数），各入口不重复判断。

---

## 4. `packages/control/src/object/` 模块映射

| 模块路径 | 职责 |
| --- | --- |
| `Types.ts` / `Public.ts` / `Api.ts` / `index.ts` | 核心类型定义、`createObjectCore()` 工厂、对外 API 门面 |
| `core/Registry.ts` & `core/Storage.ts` | 维护控制对象、实例、能力、Context、`StateNode`（`sqlite` / `ephemeral` / `secret-ephemeral`）与 `StreamNode`；维护单调 `revision` 与 `policyEpoch`，发布 `ObjectRegistryChangeEvent` |
| `core/Projection.ts` | 按 `EffectiveSpace` 构造并缓存 `ProjectedSpaceView`；订阅 `Registry.onChange` 失效缓存；在插件禁用时为 Owner 保留 `disabledMaintenanceFacet`；为 Context 入口实例分配 `"current"` 别名 |
| `core/Dispatcher.ts` | `#resolveTarget` → `#evaluateMethod`（`evaluateCapabilityMethodAccess`）→ Handler 分发 → 写入 `AUTH_AUDIT`；将越权/隐藏目标统一折叠为 `object.notFound` |
| `core/Lease.ts` | `RevocationLeaseManager`（默认 TTL `30_000 ms`）与 `HandleSession`；监听 `ObjectRegistryChangeEvent` 匹配 `{ ctxId, extensionIds, instanceIds, policyScope }` 触发撤权；每次 `invokeHandle` 重新鉴权 |
| `route/ObjectRoute.ts` | 控制面对象注册（`registerControlObjects`）、对象变更流与 `StreamNode` 挂载（替代早期独立的 `Sync.ts` 草案） |
| `route/CodeRoute.ts` & `route/Providers.ts` | Code Mode 路由与三类 `CodeObjectProvider` 适配 |
| `sandbox/{Engine,Eval,Bootstrap,TargetRouting,ModuleCache,Tool}.ts` | QuickJS 沙箱执行、资源配额、宿主桥接隔离与目标路由 |
| `schema/Emit.ts` | 从 Canonical IR 发射 `.d.ts`、帮助文档与元数据投影 |

---

## 5. Canonical IR、四端投影与 Code Mode 收敛

### 5.1 无装饰器声明与四端投影

扩展能力通过 `packages/extension/src/domain/capability.ts` 中的声明式结构（`capability.objects` / `defineCapabilityObject`）注册一次 Canonical IR，无需 TS 装饰器或反射元数据，即可自动投影到四个消费面：

1. **CLI**：自动映射命令树、参数校验与结构化输出。
2. **Web UI（Explorer）**：通过 `/control`、`/instances`、`/config`、`/extensions`、`/network`、`/debug`、`/contexts` 节点树与方法元数据驱动通用面板或专属功能渲染器（见 [Object & Space Explorer 设计](./object-explorer-design.md)）。
3. **Code Mode**：由 `schema/Emit.ts` 按当前空间过滤生成 `.d.ts`，并在 QuickJS 沙箱挂载对应代理对象。
4. **MCP 顶层工具**：在 `packages/control/src/extension/api/point/mcp/index.ts` 中，**仅当** `m.mcp?.enabled === true && m.audiences.includes("model")` 时暴露为顶层 MCP 工具；工具名默认为 `m.mcp?.toolName ?? "${id}_${splitCase(m.name, "_")}"`，单次结果上限 `7 MiB`。

> **90% / 10% 逃生舱原则**：90% 的常规 CRUD、状态查询、日志流和表单交互由 Canonical IR 自动生成；剩余 10% 需要定制交互或二进制流协议的场景（如终端 PTY、屏幕流、复杂配置编辑器）允许在 UI 或扩展层注册专属渲染器/流端点，但鉴权与对象寻址仍统一归口 ObjectCore。

### 5.2 三类 `CodeObjectProvider` 与 QuickJS 沙箱配额

Code Mode 在 `route/Providers.ts` 中通过三类 Provider 收敛所有对象：

- **`ToolCallCodeObjectProvider`**：将 Worker 工具按前缀分组（如 `file_*` → `file`、`task_*` → `task`），`scopeLevel: "instance"`，要求活跃 `instance` + `workspace`，执行时经 `createToolTransport().callStreaming()` 走完完整 **Core ToolCall Pipeline**（含审批、Rewrite、Scheduler、Audit）。
- **`createControlCodeObjectProvider`**：投影根空间管理对象（`/control/*`、`/instances`、`/config/*`、`/extensions*`、`/network/*`、`/debug/*`，仅在 Owner 或经 `[security.control].instances` 显式授权的 Context 中可见）。
- **`createObjectCoreCapabilityProvider`**：将 Extension 能力对象统一路由到 `ObjectDispatcher.invoke()`。

QuickJS 沙箱（`sandbox/Engine.ts` + `sandbox/Bootstrap.ts`）执行严格隔离：

- `Bootstrap.ts` 在初始化时将 `globalThis.__devshell_host__` 捕获进私有闭包并立即从 `globalThis` 删除，仅向用户脚本暴露冻结的 `devshell`、`console` 与 `sleep`。
- 资源硬上限：`maxMemoryBytes = 64 MiB`、`maxStackBytes = 512 KiB`、`maxSyncCpuMs = 5000 ms`、`maxConcurrentCalls = 16`、`maxQueuedCalls = 128`、`maxLogBytes = 256 KiB`、`maxValueBytes = 256 KiB`。

### 5.3 Lark CFG 与发现视图解耦

**语法合法、当前可见、允许执行是三个完全独立的问题**：

| 层次 | 输入与职责 |
| --- | --- |
| **Descriptor → Lark CFG** | 仅由全局已定义的对象名与方法名生成；不感知实例、挂载关系、插件可见性或权限。`attach`、`mask`、切实例或禁用插件**不重建 CFG**。 |
| **发现视图** | Model 的 `.d.ts`、`help()` 与 MCP 工具列表按当前空间和策略实时过滤；人类 CLI 可展示受限方法并用 `auth explain` 解释原因。 |
| **`resolve()` → `invoke()`** | 每次执行在当前 `effectiveSpace` 重新解析并裁决；旧 `.d.ts`、旧句柄与通过语法检查的代码都不是授权凭据。 |

---

## 6. 委托令牌、撤权租约与离线一致性

### 6.1 插件委托 `invocationToken`

当插件回调其他 DevShell 能力时，宿主签发短期不透明 `invocationToken`，绑定：`{ callId, extensionId, actor, effectiveSpace, delegatedScope }`。每次回调在该上限内重新鉴权；跨插件链式调用逐次取交集（**调用者当前有效权限 ∩ 插件声明且获准的依赖权限**），绝不恢复上游权限；调用结束、取消或插件会话终止时 token 立即失效。

### 6.2 `RevocationLease` 状态机与适用分级

`core/Lease.ts` 为受保护的长操作维护四态撤权状态机：

```text
active ──(策略收紧 / mask / 禁用插件 / 实例下线)──► committed ──► notified ──► confirmed-stopped
```

- **适用分级**：可续期 `OperationLease`（默认 TTL `30_000 ms`）仅绑定到**长生命周期、流式或持续副作用操作**（`terminal` PTY、`bash` 后台任务、`computer` 推流、`browser` 会话、`artifact.transfer`）。瞬时短 RPC（`file.read`、`file.glob`、`file.grep`）沿用单次超时与 `AbortSignal`，不引入心跳续租开销。
- **在线主动撤权，离线到期停止**：Control 侧失权后立即停止续租、触发本地 `abort` 并通知 Worker；若 Worker 离线，最多在剩余租期内继续，到期后自行停止，重连后必须重新鉴权。
- **跨机提交点语义（以 `artifact.transfer` 为例）**：`artifact.transfer` 归属源实例的 `artifact` 能力，但 Lease 同时依赖**源端读权限**与**目标端写权限**，任一端失权即撤权。执行端在不可逆提交前检查取消与租约状态；提交前中止须清理临时文件；若提交结果未知须先查询核对，不得盲目上报已取消。

---

## 7. Revision 3 八项终稿决策与边界澄清

以下八项决策作为 `v1.4.0+` 实施与回归测试的基线约束：

| # | 主题 | 终稿决策 |
| --- | --- | --- |
| 1 | 入口策略与 `attach` | `security.remote` 决定可达上限，`attach` 只绑定执行环境，不授予独立访问权；入口收紧授权后已有绑定立即失效。 |
| 2 | Owner 平权 | `local-socket` 与获得完整 Owner 授权的 `oauth2` / `bearer-token` / `pair-code` / `web-session` 共享根树且管理权限完全一致；仅获 Instance MCP 权限不等于 Owner。 |
| 3 | 插件委托 | 内置与第三方插件一视同仁：有效权限 = 调用者当前有效权限 ∩ 插件声明且获准的依赖权限。 |
| 4 | Stateless 端点 | 每个入口实例复用一个常驻冻结 `stateless-ctx`（禁写 `/context`、禁 `mask`/`discard`/`secret set`、强制绝对路径）；默认前提是同入口调用方互信，多租户互不信任调用方须使用有状态 Context 或按 OAuth principal 隔离。 |
| 5 | 插件禁用治理 | 对非 Owner 卸载（`object.notFound`）；对 Owner 根树在 `/instances/<name>/<ext>` 保留 `disabledMaintenanceFacet`，允许只读查询与撤销/清理存量资源，拒绝所有新建业务方法。 |
| 6 | 离线撤权 | Worker 持有可续期 `Lease`；允许短暂断线，未能续期则在租约到期后自行停止受保护操作。 |
| 7 | Instance 隔离边界 | Instance 是能力归属与逻辑管理边界；文件、进程与凭证的物理隔离由 OS、Sandbox 或容器负责。 |
| 8 | Lark CFG 边界 | 仅约束全局语法及已定义对象/方法名，不参与实例级可见性隐藏或动态权限裁剪。 |

### 附加运行边界

- **多 `local` 实例默认根绑定**：优先级为 `显式 defaultInstance > 当前存活 local 实例中静态 createdAt 最早者`；单个 `local` 实例启动失败时 `devshell start` 保持部分成功，不拖死控制面。
- **对象引用不代替内容同步**：多空间引用同一权威对象不复制其授权或领域记录；落盘到 Worker 的 Skill 等内容仍需独立同步与版本核对。

---

## 相关文档

- [对象与能力模型（概念）](../concepts/object-capability.md)
- [Object & Space Explorer 设计](./object-explorer-design.md)
- [ToolCall Boundary](./toolcall-boundary.md)
- [插件与扩展体系](../concepts/extensions.md)
