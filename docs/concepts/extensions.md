# Extension ABI

portable-devshell 的 Extension 运行在 **Control**。Worker 不加载 Extension，也不存在 native Worker plugin ABI。

当前 public Extension API version 为 `5.2.0`，manifest schema version 为 `1.4.0`。Builtin Extension 与独立安装的 Extension 使用同一套 ABI；builtin 身份不绕过 capability、registration、sandbox 或 generation ownership。

## 核心模型

Extension ABI 由三个正交概念组成：

```text
Capabilities
    Control -> Extension
    Extension 获得宿主管理资源的 authority

Extension Points
    Extension -> host domain
    Extension 为某个 domain 提供实现

Generation Ownership
    决定 capability resource、registration 和 sandbox 的生命周期
```

Capability 不是 contribution，Extension Point 也不是 permission。Transport（RPC、MessagePort、HTTP proxy、child-process IPC 等）属于 runtime implementation，不进入 public ABI taxonomy。

## Manifest

Manifest 在 activation 前描述静态事实。`apiVersion` 与 `schemaVersion` 使用 `x.y.z`；Host 接受同一 major 内不高于自身版本的 Extension。两个字段必须是版本字符串，不接受整数 `5` / `1`：

```json
{
  "schemaVersion": "1.4.0",
  "apiVersion": "5.2.0",
  "activation": "lazy",
  "id": "example",
  "name": "Example",
  "version": "1.0.0",
  "entry": "index.js",
  "hostDependencies": {},
  "capabilities": ["assets", "worker.execute"],
  "config": {
    "default": { "enabled": false },
    "schema": {
      "type": "object",
      "properties": { "enabled": { "type": "boolean" } },
      "required": ["enabled"]
    }
  },
  "extensions": {
    "capability.objects": [
      { "id": "example" }
    ]
  }
}
```

源码中的 `devshell-extension.json` 保持 2 空格缩进的轻量 stub（`"capability.objects": [{ "id": "example" }]`）；构建产物阶段通过 `scripts/write-extension-manifest.mjs` 导入代码中的 `defineCapabilityObject` 描述符，将完整规范化（canonical）的 `capability.objects` IR 编译写入打包后的 `devshell-extension.json`，供 Control 在不激活 `lazy` 扩展的情况下建立 CLI、Code Mode 与 MCP 静态 catalog。

`capabilities` 只包含宿主管理资源类别。当前集合是：

```text
artifacts
assets
config.core
context.observe
database
instance.events.publish
instance.manage
instance.observe
processes
secrets
services
toolcall.history
worker.delegate
worker.execute
worker.process
```

`secrets` 是按 Extension 自身命名空间 `extension:<id>` 隔离的持久化只读凭据 capability：由 Control 独立加密 Vault（`<controlHome>/secrets/`）托管，区分临时（`context:<ctxId>`）与持久化（`extension / instance / control`）以及可见性（`model-hidden / model-blind / user-only`）。Extension 运行时只能读取自身命名空间下非 `user-only` 的凭据；Manifest 1.3.0 可通过静态 `secrets.slots` 声明凭据槽位，供 `devshell secret slots` 在不激活 lazy 扩展的情况下发现，`remove --purge` 自动删除该扩展命名空间凭据。

`services` 与 Manifest 1.4.0 的 `extensionDependencies` / `optionalExtensionDependencies` 组成类型化跨扩展协作契约：
- **依赖图（DAG）与生命周期门禁**：`extensionDependencies`（强依赖）与 `optionalExtensionDependencies`（可选依赖）复用与 `hostDependencies` 相同的 semver range 校验，禁止自依赖、强/弱重复声明以及环依赖。Control 启动时先解析依赖 DAG，将存在环或强依赖缺失的扩展隔离为失败状态而不影响其余健康扩展；健康的 `eager` 扩展按拓扑序（依赖先于依赖方）激活，同时保留 `lazy` 扩展的按需激活语义。禁用或移除被强依赖的扩展默认拒绝，需先禁用依赖方或显式使用 `devshell extension disable <id> --cascade`（按逆拓扑序级联禁用）；升级 provider 若破坏已启用强依赖方的 semver 约束也会被拒绝。
- **Typed Service Contracts（`services.provides` + `services` capability）**：提供方通过 `services.provides` Extension Point 注册归属自身命名空间的版本化服务契约（`<extensionId>.<service-name>@<major>`、`version`、每个 operation 的 JSON Schema `inputSchema` / `outputSchema`）。消费方声明 `capabilities: ["services"]` 后，仅可发现和调用已在自身 `extensionDependencies` / `optionalExtensionDependencies` 中声明且满足版本范围的扩展服务。每次 `services.call` 独立做输入/输出 Schema 校验、透传 `instance / workspace / ctxId / signal / allowedExtensions`（不越权）、按需获取并释放目标扩展 generation lease；目标未安装、已禁用或故障时返回结构化 `extension.dependencyUnavailable` 错误，可选依赖可据此平滑降级。

`artifacts` 除 `retainText` / share / transfer 外，还提供 `commitDirectory` / `inspectDirectory` / `listDirectories`，支持在目标 Worker 上原子提交不可变只读真实目录型 Artifact（`<artifacts_dir>/bundles/<artifact-id>/`），并受 `WorkspaceSecurityPolicy` 与 OS 沙箱显式只读放行。

`instance.observe`、`instance.manage` 与 `instance.events.publish` 刻意拆开 observation、mutation 与 event publication authority；`context.observe` 与 `toolcall.history` 也是只读 observation capability。`worker.execute` 与 `worker.delegate` 都提供受控 Worker execution，但 transcript ownership 不同。所有 capability 都只暴露对应 domain 的 public contract，不暴露 Control 内部 service/registry，也不是 generic RPC capability。

`extensions` 按稳定的 domain-owned Extension Point id 保存静态 declaration。它不授予任何资源权限。

`config` 有两种独立声明，可同时使用：

- owned config：成对声明 `schema` 与 `default`，获得 `context.config`。值保存在 `stateDirectory/config.json`，不在 Control 主 `config.toml`；普通 remove 保留 state，`remove --purge` 才删除。
- core config：声明 capability `config.core`，并在 `config.coreAccess` 中列出 path → `"read"` / `"read-write"`，获得 `context.capabilities.configCore`。Host 还检查路径属于 Core-owned domain，且该路径明确 export 了所请求的权限。它不允许任意配置访问，也不允许借此访问其他 Extension 的 owned config。

`config.core` 与 `coreAccess` 必须同时存在；只有 `coreAccess`、没有 `schema/default` 时，不产生 `context.config`。owned config declaration 本身不是 capability grant 或 Extension Point。

Extension-owned Config domain 的写 authority 绑定当前 published generation。Candidate validation 可以读取并用候选 schema 验证已有值，但 publication 前不能写；generation 切换后旧 generation 的写入会被拒绝。

Runtime binding 必须与 manifest declaration 严格对应：未声明 registration、重复 registration、声明后没有 binding、未知 point 或不合法的 domain declaration 都会使 candidate activation 失败。

`activation` 是明确的 steady-state activation policy：

- `lazy`：只发布静态 catalog；第一次需要 runtime binding 时才执行 Extension code。
- `eager`：所有 enabled Extension 的静态 catalog 建立完成后，Host 主动创建 live activation；`enable` 也会立即激活。

### Static catalog 与 activation policy

Control 启动时不会为了发现 Extension Point 而执行 Extension code。对每个 enabled Extension，Host 先读取 selected generation 的 manifest，并完成 domain declaration 校验与跨 Extension registration conflict 检查，然后发布全部静态 catalog。只有这个静态阶段完成后，Host 才会激活声明为 `eager` 的 Extension。

`lazy` Extension 此时的 runtime record 可以处于：

```text
state = installed
selectedGeneration = <generation>
activeGeneration = absent
```

`installed` 在这里表示“generation 已选择且静态入口可路由，但当前没有 live activation”，不是安装不完整。

第一次需要 bound implementation 时：

```text
CLI/Web request
    -> resolve static catalog owner
    -> activate selected generation
    -> validate declaration/binding 1:1
    -> acquire generation lease
    -> invoke binding
```

如果 selected generation 在首次 activation 时失败，Host 可以按 registry 中已经验证过的 last-known-good generation 回退。Host 自身的 registry persistence failure 不会被误判成 candidate failure，也不会因此盲目切换 generation。

Install/update 都保留强验证：新的 immutable generation 会实际执行一次 activation、binding/resource validation，然后立即 retire 这次 validation runtime。`lazy` generation 随后提交 selected / last-known-good generation 和静态 catalog，保持 `installed`，第一次真实调用再创建独立 runtime；enabled `eager` generation 则会再创建一个全新的 steady-state activation，并与 registry/catalog 一起原子发布。Validation runtime 永远不会被直接复用为 steady-state runtime。`devshell extension update <bundle-or-directory>` 是已安装 Extension 更新 generation 的显式用户入口，与 install 复用同一个原子验证/切换事务；重复提交当前已经选择且健康的同一 content generation 是幂等操作。

显式 `reload` 与 `update` 不同：`reload` 只要求立即重新 activation **当前 selected generation**，不会读取新的 bundle；`update` 会验证、安装并选择新的 generation，但不会改变 Extension 已有的 `enabled` 状态。`enable` 对 `lazy` Extension 只恢复并校验静态 catalog，对 `eager` Extension 还会立即建立 live activation；`disable` 立即撤销静态路由，并让已经存在的 generation leases 按正常 retirement 语义 drain。

Manifest schema 1.2.0 允许 `lazy` Extension 显式声明 `idleTimeoutMs`。最后一个 generation lease 释放并持续空闲指定时间后，Control retire 该 sandbox，但保留 enabled 状态、selected generation、Config domain 与 static catalog；下次 binding acquisition 重新 activation。未声明该字段的 Extension 保持现有生命周期。只有可重复 activation、且不依赖 lease 之外常驻状态或后台任务的 Extension 才能选择该策略。

`comment` 是唯一禁止 disable 的 required builtin；启动安装时会将遗留的 disabled Comment 状态恢复为 enabled。它拥有 Conversation、queue、preferences、ToolCall Review，以及 Memory/Mailing 协调。

Remove 的保护范围更大：Host 的 `BUILTIN_EXTENSION_IDS` 当前列出 `access / artifact / comment / direnv / instance / mcp / recall / secret / skill / storage`，公共 remove 拒绝移除这些 id。不要从“随发行包提供”推断其他 id 也受该名单保护。其余可 disable 的 Extension 保留 disabled 状态，跨更新和重启不自动 enable。

## ExtensionContext

Extension module 的公共生命周期保持最小：

```ts
export interface ExtensionModule {
    activate(context: ExtensionContext): Promise<void> | void;
    deactivate?(): Promise<void> | void;
    contextEnvironmentRetired?(
        event: ExtensionContextEnvironmentRetiredEvent,
    ): Promise<void> | void;
    instanceGenerationRetired?(
        event: ExtensionInstanceGenerationRetiredEvent,
    ): Promise<void> | void;
}
```

`ExtensionContext` 的结构是：

```text
id
generation
version
paths
logger
capabilities
config?
register(...)
```

典型使用：

```ts
import type { ExtensionContext } from "@portable-devshell/extension";
import { Type, defineCapabilityObject, objects } from "@portable-devshell/extension/capability";

const exampleCapability = defineCapabilityObject({
    id: "example",
    scopeLevel: "control",
    summary: "Example capability",
    methods: [
        {
            name: "echo",
            summary: "Echo text",
            input: Type.Object({ text: Type.String({ minLength: 1 }) }, { additionalProperties: false }),
            cli: { positionals: ["text"] },
        },
    ],
});

export function activate(context: ExtensionContext): void {
    context.register(objects, "example", exampleCapability.bind({
        echo: ({ text }) => ({ echoed: text }),
    }));
}
```

`deactivate()` 只负责 Extension 自己拥有的 graceful cleanup。Control-owned Worker sessions、managed processes、registrations 等不能依赖 `deactivate()` 才能回收；sandbox fault 时 Host 仍必须能够强制清理它们。

`contextEnvironmentRetired(event)` 只通知某一个 `Context × Instance` attachment 已经进入终态；它不是“整个 Context 生命周期”广播。`instanceGenerationRetired(event)` 则在某个 Instance 当前 runtime generation 因 disable、delete 或 rebuild 被回收前通知 Extension，让 Extension 释放自己持有的 per-instance state。两者都只处理 **Extension-owned state**；随后 Host 仍会独立强制回收该 generation 创建的 Worker sessions、managed processes 等 host-managed resources。

### Paths

```text
codeDirectory
    immutable code generation

dataDirectory
    Extension-owned persistent data

stateDirectory
    mutable state shared across generations

runtimeDirectory
    one activation incarnation only
```

同一个 code generation reload 时，新旧 activation incarnation 可以短暂并存，因此 `runtimeDirectory` 每次 activation 独立，不能被持久化到下一次 reload。

## Capabilities

### assets

`context.capabilities.assets` 管理 Extension 自己拥有的不可变 asset generations：

```text
installBundle
installDirectory
listBundles
projectBundle
resolveBundle
removeBundle
```

asset `generation` 是 opaque identity。Extension 不得解析 generation，也不得依赖 Control 的物理 storage layout。

`projectBundle()` 只接受逻辑 Worker resource target：

```text
instance + collection + key
```

它不接受 raw Worker filesystem path。真实目录由 Worker Resource Host 管理，传输复用 Artifact infrastructure。

`projectBundle()` 会等宿主管理的投影传输完成后再返回 `ExtensionAssetProjectionResult`。Public result 只包含对 Extension 有意义的 projection outcome（当前为 `transferredBytes`）；内部 Artifact `transferId` 只用于 Control 自己的 wait/cancel/diagnostics，不进入 Extension ABI。

### worker.execute

`context.capabilities.workerExecute.openSession()` 是 Extension 的受控 Worker execution 入口：

```ts
openSession({
    instance?,
    workspace
})
```

Session 提供：

```text
closed
environment
instance
workspace
listTools
callTool
close
```

`listTools()` 返回 `ExtensionWorkerToolDefinition`。这个类型只描述当前 Worker session 可调用的远端工具目录，是 `worker.execute` capability 的 DTO；它不代表 Extension core 拥有 Tool contribution taxonomy，也不是未来 Tool-domain Extension Point 的 declaration contract。

`closed` 是 host-owned lifecycle signal。instance disabled/deleted、connection loss、generation cleanup 或 caller close 都会最终使 session 不再可用；依赖 Worker 的 Extension 应观察 session closure，而不是要求 generic lifecycle broadcast。

工具调用仍经过正常 approval、scheduler 和 host-owned audit pipeline，并以 Extension 归因。Public ABI 不暴露 `WorkerInstance`、provider transport、Worker protocol client 或 raw Worker RPC。

### worker.delegate

`context.capabilities.workerDelegate` 也是 Host-managed Worker execution，但用于“另一个 runtime 自己拥有完整 tool transcript”的委托执行，例如 Agent provider 内的 Pi session。它和 `worker.execute` 是独立 grant；Extension 不能在 `openSession()` 参数中自行切换 recording ownership。

委托调用仍经过相同的 Worker readiness、scheduler、approval 和 execution policy。区别只在记录 ownership：DevShell 不再把内部 subagent `file_* / bash_run / task_*/terminal_* / ...` 调用写入 `AuditToolCallHistory`、`toolCall.*` activity 或重复的 command log；provider 自己负责保存 prompt、tool call 与 tool result。Approval request/decision 仍属于 DevShell 的安全边界，因此 `approval.*` lifecycle 继续由 Host 保存和展示。

Agent provider runtime 由 Agent Extension 自己管理，不能套用 Extension generation 更新事务。`devshell agent provider update <id>` 强制重新安装已知 provider runtime；provider 正被运行中的 Agent 使用时拒绝更新。

### context.observe

`context.capabilities.contextObserve.list()` 只提供 Context discovery projection，可以按 instance、workspace、status 查询；它不提供 Context mutation、续期或 runtime ownership。

### instance.observe / instance.manage / instance.events.publish

Instance authority 被拆成三个独立 capability：

```text
instanceObserve
    list / snapshot / refresh / readLogs / watchEvents

instanceManage
    create / validateCreate / enable / disable / start / stop / delete

instanceEventPublish
    appendEvent
```

读取状态、改变生命周期和发布 host-owned event 因此不能通过一个“大而全”的 instances capability 相互越权。

### toolcall.history

`context.capabilities.toolCallHistory` 提供只读 ToolCall history 查询，用于 Recall 一类观察型 Extension；它不授予 ToolCall 执行、approval 或 audit mutation authority。

### processes

`context.capabilities.processes` 创建 **Control-owned managed process**，不是授予 Node `child_process` 权限：

```text
Extension
    -> processes.start(...)
    -> Control Process Manager
    -> Managed Process
```

Managed process 可以暴露受控 structured-message channel、stdout、stderr、termination 和 `closed` result。`processes.start()` 只有在底层进程成功 spawn 后才 resolve；可执行文件不存在等 spawn failure 会直接 reject。Generation fault / retirement 时 Control 会回收仍存活的 managed processes；IPC channel 意外断开也会触发回收。

Extension sandbox 本身仍拒绝裸 `child_process`，因此 sandbox 被 terminate 后不会留下不受 generation ownership 管理的子进程。

## Extension Points

Extension Point 由具体 host domain 拥有，而不是由 Extension core 维护一个全局 kind enum。

Point identity 使用稳定 namespaced string：

```text
capability.objects
control.routes
control.streams
execution.environment
execution.sandbox
services.provides
skill.entries
toolcall.review
toolcall.rewrite
tui.pages
web.applications
web.pages
```

旧版四个分离点（`cli.native-commands`、`cli.model-commands`、`code.objects`、`mcp.tools`）已统一收拢至 `capability.objects` 并从 `ExtensionPointRegistry` 退役。

Registration 使用 Extension-local id；Host 结合 point id、Extension id 和 local id 建立全局 identity。Runtime registration 默认属于当前 generation，generation retirement 自动撤销。

Extension id 与 point-local registration id 是独立 namespace；冲突只在同一个 Extension Point 内判断；builtin command tree 不参与 Extension registration conflict。

Native CLI 的 resolution 明确采用 overlay：先解析 enabled 扩展经 `capability.objects` 投影出的 native CLI 命令，没有匹配项时才回退 builtin command。Model CLI shim 只解析允许 `model` audience 的 `capability.objects` 投影，永远不会因缺失而回退 builtin 或 `owner` 方法；这条边界既是交互模型，也是安全不变量。

Control 的 Extension runtime Host 对 point domain 保持中立：它负责 static catalog、lazy activation、registration acquisition 和 generation lease，但不 import CLI/Web point contract，也不提供 `dispatchCommand`、`dispatchWeb` 之类的 domain-specific dispatch API。取得 lease 后，binding 的类型校验、调用和结果语义由对应 domain service 自己负责。

当前 Control 在 composition 层构造内部 `ExtensionPointRegistry`。各 domain 分别注册 point definition：declaration schema、binding shape 和 point-specific resource validation 留在 domain owner；`ExtensionRegistration`、`ExtensionCatalog`、`ExtensionLoader` 只通过 registry 委托。这个 registry 不导出给 Extension，也不是一个 central point-kind enum。

Sandbox transport 同样保持 domain ownership。Worker `ready` registration 只携带 point id、local id 和 opaque JSON descriptor；generic sandbox runtime 只提供私有 binding invocation bridge，不知道 `cli.command`、`web.files`、`web.endpoint` 这类 point-specific wire kind。CLI/Web 的内部 sandbox codec 负责 descriptor、Worker-side binding invocation 和 Host-side proxy restoration。该 generic bridge 只存在于 Control 私有实现层，不是 public `extension.call` 或 generic RPC ABI。

Control composition 还会校验 host `ExtensionPointRegistry` 与 sandbox codec registry 的 point-id 集合完全一致。这个 parity gate 只约束两套私有实现投影，避免新增 point 时只注册 declaration/binding owner 或只注册 sandbox codec；它不是第三套 public registry，也不会把 codec/transport identity 暴露给 Extension。

### Invocation-scoped Host interface

`@portable-devshell/extension/control` 提供普通请求 `control.routes` 和输出流 `control.streams`。两者都声明 `module / operation / scope`，由 Control 接到 shared 的 `host:port` 通信层。Stream binding 接收 `stream.send()`、`stream.close()` 与 invocation `signal`；客户端取消、实例退役和 Extension generation 替换都会结束订阅并释放 generation lease。

`control.streams` 也提供 `stream.write(Uint8Array)`，复用现有 Stream 输出原始字节；`send()` 继续负责结构化消息。Sandbox 私有 JSON bridge 转换字节编码，不改变网络 Stream 协议。

`worker.process` 是独立于 `worker.execute` 的显式 capability grant。`context.capabilities.workerProcesses.start()` 启动 Worker 上 Extension 自有资源目录中的可执行文件，返回包含 `read/write/finish/close` 的双向字节进程句柄。路径使用 collection/key/path 逻辑资源引用，由 Control 解析；不暴露 Worker 私有 RPC。Instance 或 Extension generation 退役时回收进程 lease。该 capability 使用可移植运行时 Asset 额度（压缩 256 MiB、单文件 384 MiB、解包 1 GiB），普通 Extension 额度保持不变。


Comment 还通过 native/model `memory` 命令、Mailing reconciliation 与 file-edit rewrite trigger 协调 Worker workspace 中 `var/agent-work` 的 Memory/mailbox 文件；这些文件不是 Control 本地数据，也不是全部存入 Host SQLite。

Comment Extension 拥有完整 `message` 端点：实例消息使用 `<instance>:message`，偏好设置使用 `@control:message`。`message.subscribe` 的事件筛选与 `progress_report` 到 `message.changed` 的投影由 Comment 实现；`instance.observe.watchEvents` 的 `onSeed` 提供初始事件与 cursor，初始序列缺口会拒绝订阅。

某些 Extension Point binding 在一次 invocation 内需要读取 Host 已经掌握、并且能够按当前 authoritative context 进一步收窄的状态。这类能力通过 invocation context 提供，不属于 generation capability，也不是新的 Extension Point。

```text
capability
    generation-owned resource authority

Extension Point
    registered implementation

invocation-scoped Host interface
    one binding call only
    point/domain-owned
    no manifest grant
```

当前例子是 toolcall.rewrite 的 secret.environment：Control 只在当前 ToolCall lease 内向 builtin Secret rewrite 暴露当前 payload 实际引用的 Secret env 条目。它不能指定另一个 instance、不能枚举普通 env，也不能把 interface 保存到下一次调用。若某项 Host authority 需要跨 invocation 获取或持久持有，就必须建模为 capability，而不能扩展 requestInterface 成为通用 service locator。

Public SDK 按 domain subpath 发布 leaf contract：

```text
@portable-devshell/extension
@portable-devshell/extension/capability
@portable-devshell/extension/control
@portable-devshell/extension/execution
@portable-devshell/extension/service
@portable-devshell/extension/skill
@portable-devshell/extension/toolcall
@portable-devshell/extension/tui
@portable-devshell/extension/web
```

上面列出主要 Extension Point SDK；`/cli`、`/code`、`/mcp` 仅保留投影所需的调用上下文与结果 DTO 类型，不再作为独立 Extension Point 注册。其他资源 leaf 包括 `/artifact /asset /config /context /database /instance /process /secret /worker`。`/agent` 与 `/tools` 不是当前 export。root 只导出 core ABI；各 domain contract 不从 root 聚合，也不要求 Extension 依赖完整 CLI/Web runtime package。

各 leaf 只导出 Extension author 需要的 point descriptor、declaration/binding/context/result types。Manifest declaration 的 schema parser 属于 Control 中对应 domain owner 的 host validation implementation，不从 public leaf SDK 导出。

### 统一能力对象（`capability.objects`）

`@portable-devshell/extension/capability` 公开统一的声明式能力对象契约：

```text
objects (ExtensionPoint "capability.objects")
defineCapabilityObject
compileCapabilityObjectDescriptor
validateCanonicalCapabilityObjectDescriptor
resolveCliInstance
Type / Static / TSchema / strictObj / nonEmpty / optStr / optBool
```

扩展只需使用 `defineCapabilityObject(...)` 声明一次对象 `id`、`scopeLevel`（`"control" | "instance"`）与 `methods[]`（含 TypeBox `input`/`output` schema、`visibility`: `"caller" | "context" | "owner"`、`audiences`、`mutating`、`maintenanceWhenDisabled`、`requiresWorkspace`、`cli`、`mcp` 元数据），再通过 `context.register(objects, id, capability.bind(handlers, handles?))` 绑定实现。构建阶段由 `scripts/write-extension-manifest.mjs` 将源码中 2 空格缩进的 `devshell-extension.json` stub（`{ "id": "<id>" }`）编译为包含完整 canonical descriptor IR 的产物 manifest。Control 读取静态 manifest 后统一投影到四个入口：

- **本机 Owner CLI**：自动生成 `--help`、参数解析与 TypeBox 输入校验；对 `scopeLevel: "instance"` 的能力支持 `@<instance>` / `--instance` 与 `[control].defaultInstance` / 本地默认实例解析。本机 Owner 也可使用 `devshell --as <space|ctx> <command...>` 降权进入指定 Context Space 验证模型视角，并使用 `devshell auth explain <path> <method> [--as <space|ctx>] [--json]` 诊断授权裁决。
- **模型 CLI shim**：`bash_run` 中仅在 `source=mcp` 环境前置 Worker-owned `devshell` shim，校验 `ctxId / parentCallId / workspace / taskId` provenance，并只暴露允许 `model` audience 的方法（`visibility: "owner"` 方法从结构上被排除）。
- **Code Mode**：自动注册为 `devshell.<id>.*` 对象与 `--dts` 类型定义，本机 `devshell code` 与模型 `code_eval` 共用同一调用边界与对象能力投影。
- **MCP 工具**：当方法显式声明 `mcp: { enabled: true }` 且包含 `model` audience 时自动投影进 MCP `tools/list`（例如 Comment 的 `progress_report`），无需再注册独立的 MCP Extension Point。`McpToolResult` 除必填的 `structuredContent` 外，还可通过可选 `content[]` 返回 `text` 与原生 `image` 内容块（单次总载荷上限 7 MiB）。

**实例级开关与维护切面**：已安装且启用的扩展默认对模型开放（旧 `[extensions].model` 白名单已退役）；可在单个实例配置中通过 `[extensions.<id>].enabled = false` 关闭该扩展的能力对象。关闭后，模型和普通调用不可见该能力；本机 Owner root 仍可通过维护切面（`disabledMaintenanceFacet`）调用标记 `maintenanceWhenDisabled: true` 的维护或只读方法。

CLI command implementation 自己抛出的 usage/business error 仍属于 command contract，可以作为命令反馈呈现；但在执行实现之前如果对应 registration/generation 无法取得，CLI owner 会翻译成固定 `control.cliCommandFailed` / `CLI command <id> is unavailable.`，只带 `commandId`，不把 ExtensionHost error code、generation path 或原始 cause 暴露到 wire error。

Local-owner CLI 可以在 invocation context 中提供 `workingDirectory`。依赖 Control 主机 project 路径的 Extension 必须使用这个字段，而不能读取 daemon 自己的 `process.cwd()` 猜调用者目录。

### Web surfaces

`@portable-devshell/extension/web` 当前公开：

```text
applications
WebApplicationDeclaration
WebApplicationBinding
WebApplicationSource

pages
WebPageDeclaration
WebPageBinding
WebPageSnapshot
```

Web host 拥有最终 mount path、authentication/session、same-origin/security headers、HTTP/WebSocket transport 和 lease lifetime。

Application binding 只描述 application source：

```text
files
    Extension code directory 下的静态 application directory

endpoint
    Extension 解析得到的受控 application endpoint
```

这些 source kind 属于 Web domain contract，不是 Extension core capability。Extension 不获得 raw `IncomingMessage` / `ServerResponse`、WebSocket implementation 或 portable-devshell 主 Web DOM。

Web domain 同样从 static catalog 投影 application discovery DTO，只暴露 `extensionId / id / title`。主 WebUI 的 navigation 直接由这些 declaration 生成，并链接到 Web host 已有的 `./extensions/<application-id>/` mount。读取 application catalog 或渲染导航都不会 activation Extension；只有真正请求 application content 时才需要 runtime binding。

Web application 的 HTTP/WebSocket failure 也由 Web host 翻译，而不是把 ExtensionHost 或 Node upstream exception 直接暴露给浏览器：未发布 application 返回 404；已发布但 activation/source/generation 暂不可用返回 503；endpoint upstream 建连失败返回 502。响应正文使用固定 Web-domain 文案，不包含 generation path、provider socket、`ECONNREFUSED` 等内部细节。

`web.pages` 与 `web.applications` 是两个不同的 surface。`web.pages` 由 portable-devshell 主 WebUI 渲染，只允许 Extension 返回 Web-domain 的结构化 table / row / cell / action snapshot；Extension 不获得 React component、主 Web DOM、WebStore 或浏览器 session internals。Host 对 snapshot 做边界校验，外链只接受 HTTP(S)，destructive action 继续使用主 WebUI 的确认交互。需要完整自定义 browser application、WebSocket 或复杂实时界面的 Extension 继续使用 `web.applications`。

两种 Web surface 都从 static declaration 建立 discovery entry，因此 navigation 不要求提前 activation Extension；真正读取 page snapshot、执行 action 或请求 application content 时才获取 generation lease。

### TUI surface

`@portable-devshell/extension/tui` 公开 `tui.pages`。它不是 Web page contract 的终端版，而是独立的 terminal interaction contract：Extension 返回 item / summary / detail / action snapshot，Host 将其投影到现有 TUI Box、focus、route、scroll 与 confirmation 行为。TUI invocation context 另外提供 `localOwner`，让管理 action 能保留 TUI 自己的 authority 语义；Extension 不获得 Ink component tree 或 TUI internal state。

CLI、Web 与 TUI 因此只共享 Extension lifecycle、Config、generation lease 和 Extension 自己的业务 service，不共享 presentation / invocation contract。没有 public `management.pages`、generic contribution listing 或 runtime binding introspection API。当前 Access 同时实现 CLI、Web page、TUI page 和独立 Web application；Agent provider management 又作为第二个不同业务模型验证了同一组 surface contract，其中 Web page 保持只读，而 local-owner TUI page 可以执行 provider mutation。两者都不需要共享 presentation model。

### Execution 与 ToolCall points

`execution.environment` 与 `execution.sandbox` 注册 versioned JSON driver descriptor。Control 在 Worker start 时解析所选 generation；环境/cwd 求值在目标 Worker 上执行。环境配置是有序数组，sandbox 是单一选择；内置 `variables` 与 `bubblewrap` 由 Core 处理，Direnv 通过 Extension environment point 提供。字段见[配置参考](../operations/configuration.md)。

`toolcall.review` 返回 `continue` / `reject`，按稳定 hook 顺序执行，首个 reject 停止。人工审批由 Core Review hook 等待。`toolcall.rewrite` 接收和返回完整调用值，可改变 tool、payload 与路由；Host 保留 principal、external bindings、context mode 和 extension attribution。两方向都按同一升序执行，不自动反序；outbound 可能重新获取同 owner 的已替换 generation。

当前执行链是 Review（含审批）→ inbound Rewrite → target preparation / Audit scope → Scheduler → Execute / adaptation → outbound Rewrite / Review → terminal Audit。Audit input 来自 inbound Rewrite 后，部分 Audit 写失败不会改变调用结果；不能承诺审计落盘是执行前置屏障。

**历史缺陷与当前回归：**beta.1 曾出现执行后 result adaptation 错误仍携带 `retryable: true`。当前[回归断言](../../packages/core/test/unit/tool/ToolCallAdapterRetryAfterCommitRound6.test.ts)会先产生持久化副作用，再触发适配错误，并要求返回 `retryable: false`、正确的 `postExecution` 与 callId；outbound hook delivery failure 也固定不可重试。此修复不代表 Audit 和执行具有原子提交关系。

### database 与 config.core

`database` 提供 Host-owned、generation-scoped SQLite connection，业务 schema 与 migration 归 Extension。路径限定在自身 `dataDirectory`，retirement 关闭连接并回滚未提交事务；详见[Database capability](../development/extension-database.md)。`config.core` 的 grant 与 scoped declaration 规则见上文 Manifest；owned config 不需要该 grant。

## Generation ownership

Generation 是 runtime ownership root。Retirement 先停止新调用并 drain 已有 leases，撤销 registration，再执行清理。当前 sandbox 正常 dispose 与外层 resource cleanup 的顺序是：

```text
Extension deactivate() (bounded graceful cleanup)
-> close sandbox-managed Worker sessions
-> release subscriptions and terminate sandbox
-> outer cleanup: close database handles / config subscriptions
-> close managed processes and remaining Worker sessions
-> remove activation runtime directory
```

这是当前实现顺序，不能解释成“所有资源在 sandbox terminate 前已经关闭”。Host 独立持有资源并负责强制回收；清理错误会被收集并上报。

Fault path 可以跳过 Extension-owned cleanup，但不能跳过 Host 对 registrations、sessions、processes 和 sandbox 的强制回收。

旧的 generic：

```text
command
rpc
web
lifecycle
instance-lifecycle
extension.call
ExtensionActivation contribution object
```

不属于当前 API 5.x。

## Host dependencies 与 sandbox

默认使用独立 Worker Sandbox。对完全信任的 Extension，可以在启动 Control 时显式使用 `devshell start --no-sandbox` 或 `devshell restart --no-sandbox`，让 Extension 在 Control 主 Isolate 中执行，复用 Node.js 模块并直接调用 binding。该选项只作用于本次 Control 进程；下次不带选项启动或重启时恢复默认 Sandbox。已运行的 Control 不会因 `start --no-sandbox` 被隐式切换。

此模式不提供 Extension Worker 的权限限制、独立内存限制、强制终止和故障隔离。Capability、registration、generation-owned resource 与 lease 生命周期保持有效，但不能作为进程内不受信任代码的安全边界。Node.js 的原生 ESM 缓存会保留已导入的模块；相同 generation 的 reload 必须先完成旧 runtime 的退役，存在 lease 时拒绝重载并允许稍后重试，而不是让共享模块状态的两个 runtime 并存。若旧 runtime 退役后重新激活失败，该 Extension 会保持未激活状态直至后续重试或激活成功。模块级状态是否恢复由 Extension 的 `deactivate`/`activate` 契约决定；若需彻底清除模块缓存，应重启 Control。该开关不改变目标 Worker 的 `execution.sandbox` 或 Code Mode 的 QuickJS 隔离。

`hostDependencies` 是共享宿主 dependency tree 的显式 bare-package contract。Extension 先从自己的 immutable generation 解析模块；只有显式声明的 package root 才允许回落到宿主共享依赖。

`@portable-devshell/extension` 及其公开 domain subpath 是 Host 提供的 public SDK。其他 `@portable-devshell/*` internal package 不通过 `hostDependencies` 暴露；`.dsext` 也不能携带私有 `node_modules` 来建立第二套 package tree。

每个 activation 在独立 `worker_threads` isolate 中运行，拥有独立 V8 heap、global state 和 event loop。Runtime 对 heap/stack/external memory 设置边界，并拒绝 nested Worker、native addon、`SharedArrayBuffer`、shared WebAssembly memory、`node:vm` 新 realm 和 raw child process 等会绕过 ownership / budget 的机制。

这仍然是**执行、资源 ownership 与 fault isolation**，不是恶意代码的完整 OS sandbox。Capability 表示 portable-devshell 管理资源的 authority，不应被解释成 syscall ACL；需要运行不受信任代码时仍需要独立进程或 OS sandbox。

## Builtin 与官方 Extension 映射

当前内置（`BUILTIN_EXTENSION_IDS`）及官方可选 Extension 用来持续验证 public ABI：

| Extension | Capabilities | Points |
| --- | --- | --- |
| access | `processes`, `config.core` | `capability.objects`, `tui.pages`, `web.applications`, `web.pages` |
| artifact | `artifacts` | `capability.objects` |
| comment | `artifacts`, `database`, `instance.observe`, `instance.events.publish`, `context.observe`, `worker.execute` | `capability.objects`, `control.streams`, `control.routes`, `toolcall.review`, `toolcall.rewrite` |
| direnv | 无 | `execution.environment` |
| instance | `instance.observe`, `instance.manage` | `capability.objects`, `skill.entries` |
| mcp | 无 | `capability.objects` |
| recall | `context.observe`, `toolcall.history` | `capability.objects` |
| secret | `worker.execute` | `capability.objects`, `skill.entries`, `toolcall.rewrite` |
| skill | `assets`, `instance.observe`, `worker.execute` | `capability.objects`, `skill.entries` |
| storage | 无 | `capability.objects` |
| agent（可选） | `worker.delegate`, `processes`, `database` | `capability.objects`, `web.applications`, `tui.pages`, `web.pages` |
| browser（可选） | `assets`, `database`, `worker.process`, `artifacts`, `instance.observe` | `capability.objects`, `web.applications`, `control.routes`, `control.streams`, `skill.entries`, `services.provides` |
| computer（可选） | `assets`, `database`, `worker.process`, `artifacts`, `instance.observe`, `config.core` | `capability.objects`, `web.applications`, `control.routes`, `control.streams`, `skill.entries` |
| web（可选） | `assets`, `database`, `worker.process`, `artifacts`, `instance.observe`, `secrets`, `services` | `capability.objects`, `skill.entries` |

Builtin module 不应因为自身需求扩张 core taxonomy。

Agent 的 `send / steer / follow-up` 只确认 provider 已接受消息。需要等待当前已接受工作（包括 retry、compaction 和 queued continuation）真正进入 idle 时，使用 `devshell agent wait <agentId>`；Pi provider 直接使用其 session 的 `waitForIdle()` completion boundary，不由 DevShell 轮询。

## 不属于 public ABI

以下内容保持 Control/Core internal：

```text
InstanceRegistry / provider transport
Control config stores
Context / Workspace / Goal / Wait / Memory internals
Approval manager / audit writer
raw Artifact host endpoint
MCP HTTP/OAuth host internals
Worker protocol client
Worker Resource Host physical paths / private RPC
Control route framing
sandbox MessagePort protocol
```

后续新增 public Extension API 时，应先明确 domain owner、方向、lifecycle ownership 和真实 Extension 用例，再决定它是 capability、Extension Point 还是普通 domain DTO。
