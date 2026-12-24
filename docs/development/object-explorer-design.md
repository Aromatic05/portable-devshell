# Object & Space Explorer 设计

> 本文整理自 `v1.4.0` Object & Space Explorer 架构设计与实现规范，面向 Web UI 与 Control 前端维护者。对象模型与后端协议见 [Object-Capability 架构设计](./object-capability-design.md)。

---

## 1. 设计目标与核心理念

在引入 Object-Capability 模型后，DevShell 的所有管理状态、实例、配置、插件、网络、上下文、制品和调试流都已收敛为同一棵对象树。Web UI 不再需要为每项业务维护彼此割裂的旧管理页面（`Overview`、`Instances`、`Config`、`Connections`、`Extensions`、`Access` 等）及各自的样板请求胶水，而是统一演进为 **Object & Space Explorer**。

Explorer 遵循一条核心原则：**以对象树为统一导航骨架，以功能型渲染器（Functional Renderer）提供符合人类直觉的专用交互体验，同时保留底层对象方法与原始状态的完全透明（`{ } Raw` 抽屉与通用对象兜底）。**

---

## 2. 严格边界：Kernel vs. Userland

Explorer 的架构生命线在于**内核与用户态的彻底解耦**：

| 层次 | 目录位置 | 允许与禁止事项 |
| --- | --- | --- |
| **Kernel（Control / Shared）** | `packages/control/src/object/`、`packages/shared/` | 只暴露标准对象查询、方法调用（`invoke`）、权限解释（`explain`）与事件/日志流订阅（`subscribe`）。**严禁**出现任何 Explorer UI 概念（如 tab、panel、badge、form layout、分区图标等）。 |
| **Userland（Web Explorer）** | `packages/web/src/view/page/explorer/` | 全权负责节点树折叠、分区视觉组织、功能型渲染器匹配、表单状态、流式日志缓冲与局部交互反馈。 |

任何需要后端新增“仅供前端排版用字段”的改动，都应视为违反边界的反模式。

---

## 3. 代码结构与职责映射

当前前端实现位于 `packages/web/src/view/page/explorer/`：

```text
packages/web/src/view/page/explorer/
├── Page.tsx                        Explorer 主页面外壳（Inspector 诊断开关、模态创建/接入弹窗、移动端 Overview 切换、分栏布局、epoch 防竞态）
├── explorer.css                    Explorer 专用样式（表单 780px 限宽、.check-field、模态弹层与响应式布局等）
├── model/
│   ├── Tree.ts                     对象树归一化、辅助节点折叠（/events、/logs 折叠进父节点）与异常冒泡
│   └── ViewModel.ts                节点视图模型、权限解释状态、流连接状态与方法元数据整理
├── renderer/
│   ├── Registry.tsx                功能型渲染器三级匹配注册表（含 /control/auth、实例 Overview 紧凑 MCP 卡片等）
│   ├── PartitionRenderers.tsx      核心分区的功能型渲染器实现（含 /extensions/access、/extensions/artifact、/network/*、/contexts/* 等）
│   ├── HubRenderers.tsx            控制面与实例级专题枢纽渲染器（/control/toolcalls、/control/skills、/debug/leases、/debug/runtime、/instances/workspace-envs、实例审批与任务等）
│   └── ConfigEditor.tsx            配置编辑器（Provider 字段过滤、损坏 TOML 内联修复、Restart Control / Restart Instance 提示）
└── shell/
    ├── ExplorerTree.tsx            左侧对象树导航（分组、搜索、状态徽章与错误冒泡指示）
    ├── MethodsPanel.tsx            结构化方法调用面板（含危险操作二次确认与 Raw JSON Schema 参考）
    ├── ObjectField.tsx             结构化 JSON Schema 表单字段组件
    ├── StreamPanel.tsx             真实后端分页/游标事件与日志流查看器（含断线状态与手动重连）
    ├── AccessPanel.tsx             空间视角权限解释与授权诊断面板
    └── Primitives.tsx              Explorer 通用基础组件（Raw 抽屉、空状态、确认框、状态标签等）
```

---

## 4. Functional Renderer Registry（功能型渲染器注册表）

`renderer/Registry.tsx` 负责为当前选中的对象节点选择最合适的视图组件，采用**严格的三级优先级匹配**：

1. **精确规范路径匹配（Exact Canonical Path）**：例如 `/control/overview`、`/control/auth`、`/control/toolcalls`、`/control/skills`、`/instances/workspace-envs`、`/extensions/access`、`/extensions/artifact`、`/network/reverse`、`/debug/leases`、`/debug/runtime` 等顶层管理枢纽，直接命中专属复合视图。
2. **规范 `definitionId` 或结构化路径模式匹配（Structured Pattern）**：例如 `/instances/:name`、`/instances/:name/toolcalls`、`/config/instances/:name`、`/config/extensions/:id`、`/extensions/:id`、`/contexts/:ctxId` 等。
   - **硬性禁令**：严禁使用 `.includes()` 等模糊子串匹配（防止新建名为 `config` 或 `logs` 的实例误命中错误渲染器）。
3. **通用 `kind` 兜底（Generic Fallback）**：未注册专属渲染器的新对象或第三方扩展对象，自动按对象 `kind` 回退到通用视图：
   - `stream` → `StreamPanel`（实时流与历史游标分页）
   - `state` → 状态详情 + `MethodsPanel`
   - `collection` → 列表视图 + `MethodsPanel`

### `NodeViewContext` 回调注入与状态隔离

所有渲染器通过统一的 `NodeViewContext` 与外壳交互，**不直接拼装底层 fetch URL**：

```ts
interface NodeViewContext {
    readonly path: string;
    readonly spaceKey: string;
    invoke(method: string, params?: Record<string, unknown>): Promise<unknown>;
    explain(method?: string): Promise<unknown>;
    subscribe(options: StreamSubscribeOptions): () => void;
    navigate(targetPath: string): void;
    refresh(): Promise<void>;
}
```

- **路径切换强制重置局部状态**：渲染器挂载按节点路径隔离，切换选中节点时清空未提交表单草稿与旧错误提示，避免把实例 A 的表单内容误提交到实例 B。
- **异步响应 Epoch 守卫**：外壳维护递增的请求 `epoch`；当用户快速切换节点或切换视角时，晚到的旧异步响应被静默丢弃，杜绝界面状态回滚或闪烁。

---

## 5. 全局外壳设计

Explorer 的全局外壳由四个固定区域构成：

1. **Inspector / Perspective 诊断开关与视角切换栏**：
   - 默认界面保持简洁人类导向，将工程诊断控件（`SpaceCombobox` 视角选择器、`rev N`、`Compare Spaces`、`definitionId` 与 UUID 复制按钮）收纳于 `Inspector` 开关之下；打开后即可切换到任意 `ctx:<ctxId>` 或 `space:instance:<name>` 视角（支持键盘方向键/Enter/Escape 导航），实时观察裁剪结果与 `AccessPanel` 的逐层裁决依据。
   - 在窄屏移动设备（`<= 760px`）下提供 Tree / Overview 视图切换栏，保证 Overview 与节点详情始终可达；新建实例与接入设备采用可滚动模态弹层，避免小屏裁切底部操作按钮。
2. **左侧对象树（`ExplorerTree`）**：
   - 自动将附属子节点 `/events` 与 `/logs` 折叠进父节点的 `Events / Logs` 标签页，减少树层级噪音。
   - 支持**异常状态向上冒泡**：若某个实例或其下挂能力处于异常/降级/禁用告警状态，父级节点在折叠状态下也会展示清晰指示器。
3. **右侧动态 Inspector 标签页**：
   - 根据当前节点拥有的能力动态组合标签页（如 `Overview` / 专属渲染器、`Methods`、`Events / Logs`、`Access`），不展示无意义的空标签页。
4. **`{ } Raw` 透明抽屉**：
   - 任何节点右上角均提供 `{ } Raw` 开关，可随时检视底层对象的原始 JSON 状态、元数据与方法 schema，保证“人类友好视图”与“底层对象真相”零信息差。

---

## 6. 核心对象分区与旧页面替换映射

Explorer 用规范对象分区完整替代了历史分散的管理页面（包括已退役并删除的旧 `Connections.tsx`）：

| 分区路径 | 替代的历史页面 / 职责 | 核心交互与能力 |
| --- | --- | --- |
| **`/instances*`** | `Instances.tsx`、`InstancesCreate.tsx` | 实例模态创建向导（按 Provider 动态过滤必填字段）、启停/重启/重命名/删除、实例 Overview 紧凑 MCP 连接卡片、审批/任务/ToolCall 视图，以及 `/instances/workspace-envs` 跨实例工作区环境映射与校验 |
| **`/config/*`** | `Config.tsx`、`ConfigDraft.ts` | 全局（`control` / `mcp` / `web` / `network`）、扩展（`/config/extensions/<id>`）与实例级（`/config/instances/<name>`）结构化配置编辑；支持损坏 TOML 内联修复、`Validate`、`Restart Control`（含 `/config/network`）与 `Restart Instance` 引导 |
| **`/extensions*`** | `Extensions.tsx`、`Extension.tsx` | 插件清单（含缺失必填密钥徽章与 `Configure` 入口）、启停/重载/移除生命周期控制、权限与密钥槽审阅；`/extensions/access`（隧道端点）与 `/extensions/artifact`（跨实例 Artifact Share 与传输）均组合在 `ExtensionDetailView` 子标签页内，保留完整扩展管理操作 |
| **`/network/*`** | 原 `Connections.tsx` 的网络拓扑部分 | `/network/reverse`（反向连接拓扑、多设备邀请、入口迁移）、`/network/peers`（节点互联状态）与 `/network/direct`（直连状态） |
| **`/control/*`** | `Overview.tsx`、原 `Connections.tsx` 的 OAuth 审批与认证配置、独立 Access Web UI | `/control/overview`（总览）、`/control/server`（服务状态）、`/control/auth`（Web 会话、移动端配对码、OAuth2 审批模式 `tui`/`token` 与令牌轮换）、`/control/secret`（密钥库）、`/control/toolcalls`（跨实例 ToolCall 审计与 Trace 追踪）、`/control/skills`（Skill 目录、投影漂移比对与确认推送） |
| **`/contexts*`** | （新增统一视图） | 活跃有状态与冻结 Stateless Context 列表、workspace 绑定、`mask` 状态、快速切换视角与回收 |
| **`/debug/*`** | （新增统一视图） | `/debug/leases`（活跃撤权租约排查）、`/debug/runtime`（运行时 Debug Patch 状态查看）以及实时日志与系统事件流 |

---

## 7. UI、表单、流分页与安全硬性规范

所有新增或修改的 Explorer 渲染器必须遵守以下约束：

- **表单排版与控件**：
  - 表单容器最大宽度限制为 **`780px`**，避免在宽屏显示器上出现过长难以扫视的单行输入框。
  - 布尔开关统一使用 `.check-field` 样式控件，保证标签点击热区与视觉对齐一致。
  - 实例创建与配置表单必须按所选 `Provider`（`local` / `ssh` / `docker` / `podman` / `reverse`）过滤无关字段，不把 SSH 或容器专属配置暴露给 `local` 实例。
- **损坏配置容错**：
  - 当某个配置节点解析 TOML 失败时，不能仅弹出 toast 后留空白页，必须切入 `ConfigEditor` 的损坏 TOML 内联修复视图，展示解析错误行号并允许直接编辑保存恢复。
- **真实后端游标分页与过滤**：
  - `StreamPanel` 严禁“全量拉取几万条日志后在前端切片过滤”。必须使用后端真实参数（`beforeSeq`、`fromSeq`、`level`、`type`）执行增量拉取与筛选。
- **危险操作二次确认**：
  - 所有变更型或破坏性动作（删除实例、撤销 Share、强制关闭任务、重置配置、吊销令牌、禁用核心能力等）**必须**经过显式二次确认（`Primitives.tsx` 确认弹窗或内联确认），严禁单击即直接触发破坏性调用。
- **零竞态与幂等刷新**：
  - 变更操作完成后调用 `ctx.refresh()` 刷新权威对象树，不依赖前端手工猜想拼凑的乐观局部状态；所有异步加载受 `epoch` 保护。

---

## 8. 新增功能型渲染器检查清单

当未来新增核心分区或为某个扩展能力定制专属渲染器时，按以下顺序自检：

1. **确认后端零 UI 污染**：所需状态与操作均已通过标准 `capability.objects` 方法、StateNode 或 StreamNode 暴露，未向 `packages/control/src/object/` 注入 UI 专用字段。
2. **精确注册匹配规则**：在 `renderer/Registry.tsx` 中使用精确规范路径或结构化 `definitionId` / 模式注册，无 `.includes()` 模糊匹配。
3. **仅通过 `NodeViewContext` 通信**：所有调用、权限解释、流订阅和跳转均经由注入回调完成，不私自绕过 Explorer 发起裸请求。
4. **验证视角切换与权限降级**：在 Perspective Bar 切换到受限 Context 视角时，无权操作能正常隐藏或禁用，且 `AccessPanel` 与 `{ } Raw` 抽屉工作正常。
5. **核对表单与安全约束**：检查 `780px` 限宽、`.check-field`、路径切换状态重置、`epoch` 防竞态、真实后端游标分页，以及所有破坏性操作的二次确认。

---

## 相关文档

- [对象与能力模型（概念）](../concepts/object-capability.md)
- [Object-Capability 架构设计](./object-capability-design.md)
- [RC UI / HCI 治理记录](./rc-ui-hci-remediation.md)
