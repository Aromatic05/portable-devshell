# DevShell 插件 Code Mode 统一模式设计（注入对象规范与 API 修正）

> **演进说明（`v1.4.0`）**：本文档中的 `code.objects` 及分离式 CLI/MCP 扩展点已在 `v1.4.0` 统一收敛至 `capability.objects`（见 [Extension ABI](../concepts/extensions.md) 与 [Object-Capability 架构设计](./object-capability-design.md)），本文保留“禁止 CLI/JS 套娃、统一注入对象与 Lark CFG 约束”的核心原则供历史参考。

本文档定义 `portable-devshell` 各类 Extension（包括既有 `mcp`、`browser`、`artifact`、`skill`、`secret`、`recall` 与后续 `computer` 等）在 **CLI** 与 **Code Mode** 之间的统一接口契约，并记录本分支对 `@portable-devshell/extension/code`、`packages/control/src/code/` 及内置扩展的对应修正。

---

## 1. 核心原则：注入对象，而非套娃命令

### 1.1 反模式（禁止）

在 Code Mode（QuickJS-NG 沙箱）中，禁止出现以下两种「套娃」模式：

1. **CLI 字符串套娃**：在 Code Mode 里把子命令拼成 `argv` 或 shell 字符串转发给扩展 CLI（例如 `devshell.browser.cli(["click", "e12"])` 或 `devshell.bash.run({ command: "devshell computer click e12" })`）。这会丢失入参 Schema 校验、`.d.ts` 自动提示、结构化返回值和 Handle 生命周期管理。
2. **JS-in-JS 嵌套求值套娃**：在 Code Mode（本身已是 JS 沙箱）里再去调 `devshell.computer.run("await computer.click(...)")`。模型在 JS 字符串里写另一段转义后的 JS，既难读又破坏静态自省与错误栈。

### 1.2 统一双面模型（对称适用于 Browser、Computer 及同类执行型扩展）

一个完整的能力扩展应保持以下**单一业务核心 + 双面投影**架构：

```text
非 Code Mode（普通 CLI / 人类 / 仅具备 bash 的 Agent）       Code Mode（QuickJS-NG 沙箱）
  ├─ 直接调用入口：devshell <ext> <subcommand> ...            └─ 注入原生对象：devshell.<ext>
  │   单步操作、运维管理、Shell 脚本友好                           ├─ 静态命名空间方法（零套娃、强 Schema）
  └─ JS 执行入口（执行型扩展按需提供）：                           ├─ 可选 callable 作用域句柄：devshell.<ext>(target)
      ├─ Browser: Playwright eval / run-code                      └─ 跨实例同构：devshell.instance(...).<ext>
      └─ Computer: devshell computer run "<js>"
                     │                                                          │
                     └───────────────────────┬──────────────────────────────────┘
                                             ▼
                           Extension Control Runtime（唯一业务实现）
                           ├─ 权限 / 审批 / 接管状态机 / 审计 SQLite
                           └─ Worker Helper 进程 / 外部连接（长驻能力载体）
```

| 维度 | CLI 直接调用入口 | CLI JS 执行入口（非 Code Mode 编排） | Code Mode 注入对象（`code.objects`） |
| :--- | :--- | :--- | :--- |
| **适用场景** | 人类终端、单步命令、运维管理（`runtime` / `doctor` / `profile`） | 未启用 Code Mode 时的单回合筛选、循环、重试与条件分支 | 启用 Code Mode 时与 `bash` / `file` / `browser` / `computer` / `mcp` 跨扩展联合编排 |
| **入参/出参** | CLI flags / 文本或 JSON | 脚本源码，作用域注入同一语义对象 | 结构化 `JsonValue`，由 Code Mode 执行 TypeBox/Schema 校验并自动生成 `.d.ts` |
| **是否允许套娃** | — | 仅服务非 Code Mode，**不投影为 Code Mode 方法** | **禁止**暴露原始 CLI argv 转发方法；直接暴露结构化方法与作用域 Handle |

---

## 2. 现有插件 Code Mode API 审计与修正项

在接入 `browser` 与设计 `computer` 前，对现行实现的审计发现 5 处必须先修正的机制缺口：

### 2.1 消除 Control 对 `mcp` 的硬编码特例

- **现状问题**：`packages/control/src/extension/api/point/code/Service.ts` 中硬编码了 `if (decl.id === "mcp" && decl.callable === true)` 来拼装 `callableSignature`、`callableInterface`、`callableExample`；而 `CodeObjectDeclaration` 与 `Declaration.ts` 解析器根本不允许扩展声明这些字段。
- **修正方案**：
  - 将 `callableSignature?`、`callableInterface?`、`callableExample?`、`handleMethods?`、`requiresWorkspace?` 提升为 `@portable-devshell/extension/code` 中 `CodeObjectDeclaration` 的一等可选字段；
  - `packages/control/src/extension/api/point/code/Declaration.ts` 完整校验并透传上述字段；
  - `extensions/mcp/src/builtin/devshell-extension.json` 自行声明其 `callable*` 元数据，删除 Control 侧的 `decl.id === "mcp"` 硬编码分支。

### 2.2 支持 `scopeLevel: "instance"` + `callable: true`

- **现状问题**：
  - `packages/control/src/code/model/Bridge.ts` 仅在遍历 `controlObjects` 时处理 `obj.callable`，遍历 `instanceObjects`（`devshell.<ext>` 与 `devshell.instance(...).<ext>`）时完全忽略了 `obj.callable`；
  - `handleFactory` 写死了 `rootTarget.instance / rootTarget.workspace`，无法在 `devshell.instance({ name: "remote" }).browser("work")` 上绑定远端实例；
  - `packages/control/src/code/schema/DtsEmitter.ts` 的 `emitOverviewDts` 只为 `controlObjects` 渲染 `callableInterface` 与 `callableSignature`，漏掉了 `instanceObjects`。
- **修正方案**：
  - 统一 `makeNamespaceProxy` 与 `makeHandleFactory(obj, target)`，使 `control` 与 `instance` 两个层级都一视同仁地支持 `callable: true`；
  - 对 `instance` 级对象，调用 `devshell.<ext>(target)` 或 `devshell.instance(...).<ext>(target)` 时校验实例绑定，并将对应 `bound.instance / bound.handle / bound.workspace` 透传给 `host.openHandle(...)`；
  - `DtsEmitter.ts` 对 `controlObjects` 与 `instanceObjects` 统一输出 `callableInterface`、`callableSignature`、`callableExample`。

### 2.3 支持强类型 Handle（`handleMethods`）与动态 Handle 并存

- **现状问题**：
  - `Bridge.ts` 把所有 callable handle 的 `ownKeys` 硬编码为 `["help", "tools"]`（MCP 特例）；
  - `CodeService.invokeHandle` 不做任何参数校验，且 `DtsEmitter` 只能依赖手写字符串 `callableInterface`。
- **修正方案**：
  - `CodeObjectDeclaration` 新增可选 `handleMethods?: CodeMethodDeclaration[]`：
    - **强类型 Handle**（如 `browser`、`computer`）：声明 `handleMethods` 后：
      1. `Bridge.ts` 的 Handle Proxy 暴露准确方法名（`ownKeys`）及 `help()`，调用未知方法时抛出附带签名的自愈 `TypeError`；
      2. `CodeService.invokeHandle` 自动按 `handleMethods` 的 `inputSchema` 校验入参并按 `audience` 过滤；
      3. 若未手写 `callableInterface`，`DtsEmitter.ts` 自动基于 `handleMethods` 生成 `interface <PascalId>Handle { ... }`。
    - **动态开放 Handle**（如 `mcp` 远端工具名在运行时动态发现）：省略 `handleMethods` 即可保持开放 Proxy 透传行为，并通过 `callableInterface` / `callableSignature` / `callableExample` 完整声明自省文档。

### 2.4 支持无需 Workspace 的实例级扩展（`requiresWorkspace: false`）

- **现状问题**：`Bridge.ts` 对所有 `scopeLevel: "instance"` 对象强制要求绑定非空 `workspace`，但浏览器会话（`browser`）与桌面控制（`computer`）属于**实例级而非工作区级**能力（只有导出文件到工作区时才需要 `workspace`）。
- **修正方案**：
  - `CodeObjectDeclaration` 新增可选 `requiresWorkspace?: boolean`（默认 `true`，保持 `bash` / `file` / `task` 等 100% 向后兼容）；
  - 当扩展声明 `requiresWorkspace: false` 时，只要绑定了 `instance`（如 `devshell code -i niri-box '...'` 或 `devshell.instance({ name: "niri-box" }).browser("work").snapshot()`），即可直接调用其方法与 Handle；
  - 仅当调用真正依赖工作区的方法（例如 `exportFile`）且 `context.workspace` 缺失时，由扩展方法返回明确提示。

### 2.5 统一补齐 `extensions/browser` 的注入对象（`devshell.browser`）

- **现状问题**：`extensions/browser` 已有 `cli.native-commands` / `cli.model-commands` / `web.applications`，但尚未声明 `code.objects`，导致 Code Mode 用户只能通过 `bash` 套娃执行 `devshell browser ...`。
- **修正方案**：
  - 在 `extensions/browser/devshell-extension.json` 注册 `code.objects`（`id: "browser"`，`scopeLevel: "instance"`，`requiresWorkspace: false`，`callable: true`，声明完整 `methods` 与 `handleMethods`）；
  - 模型与人类在 Code Mode 中可直接：
    ```js
    // 方式 1：默认 profile 直接操作
    await devshell.browser.open({ url: "https://example.com" });
    const snap = await devshell.browser.snapshot();
    await devshell.browser.click({ ref: "e12" });

    // 方式 2：Scoped Profile Handle（自动复用 profile，不拼 --profile 参数）
    const work = devshell.browser("work");
    await work.open({ url: "https://internal.example.com" });
    const title = await work.eval({ expression: "document.title" });
    ```
  - 同时保留既有 `devshell browser ...` CLI（含单步子命令与 Playwright `eval` / `run-code`），两者共享同一个 `BrowserRuntime`。

---

## 3. 修订后的 `CodeObjectDeclaration` 契约总览

```ts
export interface CodeObjectDeclaration extends ExtensionPointDeclaration {
    readonly callable?: boolean;
    readonly callableExample?: string;
    readonly callableInterface?: string;
    readonly callableSignature?: string;
    readonly handleMethods?: CodeMethodDeclaration[];
    readonly id: string;
    readonly methods: CodeMethodDeclaration[];
    readonly requiresWorkspace?: boolean; // default: true for scopeLevel === "instance"
    readonly scopeLevel: CodeObjectScopeLevel;
    readonly summary: string;
}
```

### 兼容性与不变量

- 所有新增字段均为可选，既有 `artifact` / `skill` / `secret` / `recall` / `mcp` 及第三方扩展零破坏升级；
- Lazy Activation 保持不变：`devshell.help()` 与 `devshell code --dts` 仅读取静态 manifest，不激活扩展进程；
- Scoped Handle 生命周期保持不变：每次 `code.eval` 结束、异常或 `AbortSignal` 取消时，`HandleSession.closeAll()` 强制回收所有已打开 Handle 并释放 Extension generation lease；
- 权限边界保持不变：`model` audience 仍受 `allowedExtensions`、`method.audiences` 与远程实例 ACL 约束。

---

## 4. `devshell.*` 动态词法岛 CFG 约束解码（增强层）

在支持自定义 CFG 的推理后端（如 OpenAI Responses API 的 Lark CFG、本地 vLLM / SGLang / llama.cpp + XGrammar）上，`code_eval` 目前仅使用了占位语法 `start: /.+/s`（见 `extensions/agent/src/provider/pi/adapt/FreeformTools.ts`）。统一采用 `code.objects` 注入对象后，可以在 Control 侧增加一个与 `DtsEmitter.ts` 同级的 **`LarkGrammarEmitter.ts`**，直接消费 `DescriptorCatalog` 的 `CodeObjectDescriptor[]` 动态生成**局部词法岛（Island Grammar）CFG**。

### 4.1 为什么采用「词法岛 CFG」而非「完整 JS CFG」

- **完整 JS 不是纯 CFG**：存在 ASI（自动分号插入）、正则字面量与除号 `/` 歧义、嵌套模板字符串、解构歧义等；强塞全量 JS 文法容易触发推理端编译延迟或误杀合法 JS 写法。
- **词法岛 CFG 精准打击高频错点**：保持普通 JS 逻辑（正则、箭头函数、`.filter/.map`、`Promise.all`、变量组装）完全自由，**仅在非字符串/非注释区域出现 `devshell.` 时强制约束其后必须命中当前会话真实存在的命名空间与方法名**，并一并禁止 Markdown 代码块围栏（` ```js `）。
- **零 Prompt Token 成本的强制自动补全**：对 `devshell.browser`、`devshell.computer` 这类模型预训练语料中未见过的新 API，在 logits 采样阶段直接屏蔽不存在的方法名，大幅减少“猜错方法名 → 撞错重试”的往返，且不受长上下文注意力衰减影响。

### 4.2 动态生成粒度与 Prompt Cache 友好性

- **生成时机**：按 `(instance, allowedExtensions, audience)` 从 `DescriptorCatalog` 读取静态 manifest 声明动态生成（**不激活 lazy 扩展**），随 `code_eval` 的 `ToolDefinition._meta` 下发给支持 CFG 的 Provider Adapter（如 Pi 的 `ToolInvocation.ts`）。
- **会话内稳定**：同一会话内启用的扩展集合基本不变，生成的 Lark 字符串在每轮请求间字节级一致，确保 Prompt Cache 与推理端 Grammar 编译缓存稳定命中；启用/安装新扩展后，随工具列表刷新自动生效，零硬编码。

### 4.3 明确的约束边界（CFG vs. Runtime 分工）

| 维度 | CFG 约束范围 | Runtime（`Bridge` / `Validate` / `TargetResolver`）职责 | 原因 |
| :--- | :--- | :--- | :--- |
| **命名空间与方法名**（`devshell.<ns>.<method>(`、`devshell.instance(...).<ns>.<method>(`） | ✅ **严格约束** | 双重兜底（兼容非 CFG Provider） | API 词汇表确定、低频变化、不涉密，收益最大 |
| **参数对象键名与结构** | ❌ **不锁死字面量** | ✅ `validateMethodInput` 强校验 + `.d.ts` 自愈提示 | 放行 `const opts = ...; await devshell.computer.act(opts)` 等变量传参，避免文法膨胀 |
| **实例名 / opaque handle / profile / windowId** | ❌ **不编入 CFG** | ✅ `TargetResolver` 权限与 ACL 权威校验 | 放行 `devshell.instance.list()` 动态选择；避免将不可见/被 mask 的实例名泄漏进 grammar，且不因实例上下线击穿缓存 |
| **Scoped Handle 局部变量**（如 `const win = devshell.computer(...); await win.xxx()`） | ❌ CFG 无符号表 | ✅ 强类型 `handleMethods` Proxy 自愈报错 + Schema 校验 | 动态开放句柄（如 `devshell.mcp("ops").<remote_tool>`）亦自然兼容 |
| **不支持 Lark CFG 的 Provider**（Claude / Gemini / 标准 MCP） | 自动回退 JSON Schema | ✅ `.d.ts` 自省 + 运行时校验保持完整一致体验 | CFG 严格定位为可选增强层，不破坏 Provider 无关性 |

### 4.4 Lark / `llguidance` 实现注意点

1. **隔离字符串与注释**：将单/双引号字符串、模板字符串与 `//` / `/* */` 注释作为独立词法单元，避免 `console.log("devshell")` 被误判为命名空间访问；
2. **避免 PCRE 负向前瞻**：OpenAI Lark 后端（`llguidance` / Rust `regex-automata`）不支持 `(?!devshell)`，需通过 Lark 的字面量 terminal priority 与词法边界规则保证 `devshell` 不被通用标识符吞掉，同时 `my_devshell` / `devshell2` 不会被误匹配；
3. **配合自解释命名**：CFG 只能保证选对“合法方法名”，因此所有 `code.objects` 方法命名须简洁直觉（如 `windows` / `observe` / `act` / `click` / `screenshot`），与 CFG 补全形成合力。

