# DevShell Computer Use 设计草案（Linux X11 & Wayland/niri 首发）

本文档起草 `portable-devshell` 的 **Computer Use** 扩展（`extensions/computer`）技术方案。它定位为**独立、跨平台、Provider 无关的桌面操作基础设施**，与 `extensions/browser` 平级，遵循 [插件 Code Mode 统一模式设计](./extension-code-mode-unified-design.md)，首批聚焦 **Linux X11** 与 **Linux Wayland（优先兼容 niri 及主流 wlroots / GNOME / KDE 合成器）**，同时为后续 Windows（UI Automation + Win32）与 macOS（AXUIElement + Quartz）预留平台无关契约。

---

## 1. 设计目标与产品边界

### 核心目标

1. **独立 Extension，零侵入 Worker Core**：作为独立 Command Extension（`extensions/computer`）实现，复用现有 Instance、RPC、Stream、Artifact、Assets、Extension SQLite 与 `worker.process` 能力，不引入独立 HTTP API Server 或系统常驻守护服务。
2. **Accessibility First，Screenshot Fallback**：优先通过语义无障碍树（Linux AT-SPI2）观察界面结构并执行确定性操作，仅在自绘画面、Canvas、游戏或无障碍树缺失时按需截图回退。
3. **统一模型接口（注入对象 + CLI/JS 双入口）**：
   - 在 **Code Mode** 中通过 `code.objects` 注入 **`devshell.computer`** 原生对象与作用域句柄（禁止 CLI 字符串套娃）；
   - 在 **非 Code Mode / CLI** 场景下通过 `devshell computer` 提供单步直接调用入口 + **`devshell computer run "<js>"`** JS 执行入口（对齐 Browser 的直接命令 + Playwright `eval`/`run-code`），不新增大量常驻 MCP Tool Schema。
4. **真实桌面人机协同**：模型与人类共享同一个真实桌面会话；通过现有 `control.streams` 提供低延迟 WebUI Screencast，支持人工观察、一键接管、交还控制权，人类画面流与模型按需观察彻底解耦。

### 产品边界

- **不取代 Browser Use**：浏览器语义操作继续由 `extensions/browser`（`devshell.browser` / `devshell browser`）负责；Computer Use 负责桌面应用、系统窗口、跨应用协作与非浏览器 UI。
- **不自建聊天系统**：Agent Chat 界面继续由 Pi WebUI 等现有前端承载。
- **借鉴 LSM 核心工程思路而不复制其产品形态**：吸收其跨平台 GUI 后端抽象、Accessibility Tree 裁剪、状态一致性校验与低延迟帧传输思路，全部收敛进 DevShell Extension 边界内。

---

## 2. 总体架构与模块划分

完全复刻 `extensions/browser` 已验证的 `Control + Worker Rust Helper + WebUI` 三层架构：

```text
┌─────────────────────────── DevShell Control ────────────────────────────┐
│  extensions/computer/src/                                               │
│   ├── index.ts                注册 cli / code.objects / web / routes /  │
│   │                           streams / skill                           │
│   ├── Computer.ts             ComputerRuntime（会话、Runtime 分发、路由）│
│   ├── ComputerCodeObject.ts   devshell.computer（注入对象 + 句柄）       │
│   ├── ComputerScriptRunner.ts devshell computer run（受限 QuickJS 入口） │
│   ├── Session.ts              Control↔Worker 字节流双工、#viewers 扇出、 │
│   │                           人机接管状态机、revision 一致性仲裁        │
│   ├── Store.ts                Extension 私有 SQLite（操作审计/Runtime）  │
│   └── Wire.ts                 长度前缀二进制帧协议（message / frame）     │
└──────────────┬───────────────────────────────────────┬──────────────────┘
               │ worker.process（stdin/stdout 字节流）   │ control.routes + control.streams
               ▼                                       ▼
┌────────── Target Worker ──────────┐   ┌────────── DevShell WebUI ──────────┐
│ devshell-computer-helper (Rust)   │   │ extensions/computer/web/           │
│  ├── wire / rpc server            │   │  ├── RemoteComputer.ts             │
│  ├── session & revision state     │   │  ├── FrameView.ts (Canvas 渲染)     │
│  ├── screencast loop (on-demand)  │   │  ├── Input.ts (坐标归一化/快捷键)    │
│  └── backend trait                │   │  └── ControlBar (观察/接管/交还)    │
│       ├── linux (vendored         │   └────────────────────────────────────┘
│       │    computer-use-linux +   │
│       │    screencopy/pipewire)   │
│       ├── windows (预留 UIA/Win32) │
│       └── macos   (预留 AX/Quartz) │
└───────────────────────────────────┘
```

### 2.1 Manifest 声明蓝图（`extensions/computer/devshell-extension.json`）

```json
{
    "schemaVersion": "1.1.0",
    "apiVersion": "5.0.0",
    "activation": "lazy",
    "id": "computer",
    "name": "portable-devshell Computer",
    "version": "0.1.0",
    "entry": "index.js",
    "capabilities": ["assets", "database", "worker.process", "artifacts", "instance.observe"],
    "extensions": {
        "cli.native-commands": [
            { "id": "computer", "title": "Computer", "summary": "Manage and operate desktop sessions on a Worker", "usage": "computer --instance <name> <command>" }
        ],
        "cli.model-commands": [
            { "id": "computer", "title": "Computer", "summary": "Operate the desktop via structured actions or JS script", "usage": "computer <run|windows|observe|act|click|type|key|screenshot|...>" }
        ],
        "code.objects": [
            {
                "id": "computer",
                "scopeLevel": "instance",
                "requiresWorkspace": false,
                "callable": true,
                "callableSignature": "(target?: { windowId?: string; display?: string }): ComputerHandle",
                "callableExample": "const win = devshell.computer({ windowId: 'w_1' }); const snap = await win.observe(); await win.act({ ref: 'e12', action: 'click', expectedRevision: snap.revision });",
                "summary": "Observe and operate the graphical desktop on the bound instance via Accessibility First and Screenshot Fallback.",
                "methods": [],
                "handleMethods": []
            }
        ],
        "web.applications": [{ "id": "computer", "title": "Computer" }],
        "control.routes": [{ "id": "computer-request", "module": "computer", "operation": "request", "scope": "control" }],
        "control.streams": [{ "id": "computer-frames", "module": "computer", "operation": "frames", "scope": "control" }],
        "skill.entries": [{ "id": "devshell-computer", "directory": "skills/devshell-computer" }]
    }
}
```

---

## 3. 模型接口设计（Code Mode 注入对象 + CLI 双入口）

严格遵守 [插件 Code Mode 统一模式设计](./extension-code-mode-unified-design.md)：

### 3.1 Code Mode 注入对象：`devshell.computer`

在 Code Mode 中直接以 `code.objects` 注入，**绝不暴露命令行字符串或嵌套 JS-in-JS `run()` 方法**；依赖本分支已补齐的 `scopeLevel: "instance"` + `requiresWorkspace: false` + `callable: true` + `handleMethods`。所有方法名保持简洁自解释，并自动参与 [插件 Code Mode 统一模式设计](./extension-code-mode-unified-design.md#4-devshell-动态词法岛-cfg-约束解码增强层) 中的动态 `devshell.*` 词法岛 CFG（在支持 Lark CFG 的 Provider 上屏蔽不存在的 `devshell.computer.*` 方法调用，同时放行变量传参与动态实例选择）：

| 分类 | 方法名 | 主要入参 | 返回值摘要 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| **环境与发现** | `doctor()` | `{}` | `{ displayServer, compositor, atspiReady, inputBackend, captureBackend, issues[] }` | 诊断当前 Worker 桌面可用性 |
| | `displays()` | `{}` | `DisplayInfo[]` (`id, name, width, height, scale, primary`) | 枚举逻辑/物理显示器信息 |
| | `windows(input?)` | `{ appId?, title?, display? }` | `WindowInfo[]` (`id, appId, title, bounds, focused, workspace`) | 枚举顶层窗口 |
| | `focus(input)` | `{ windowId }` | `{ windowId, focused, revision }` | 激活/聚焦目标窗口 |
| **语义观察** | `observe(input?)` | `{ windowId?, focused?, maxDepth?, maxNodes?, includeBounds? }` | `{ revision, window, nodes: A11yNode[], truncated }` | AT-SPI 语义树观察，签发 `ref` 与 `revision` |
| **语义动作** | `act(input)` | `{ ref, action, value?, expectedRevision? }` | `{ ok, revision, verified, summary }` | 优先走 AT-SPI `DoAction` / `SetValue`，不支持时按元素坐标回退键鼠 |
| **键鼠输入** | `click(input)` | `{ ref? \| x, y, windowId?, button?, count?, expectedRevision? }` | `{ ok, revision }` | 按 `ref` 或逻辑坐标点击 |
| | `drag(input)` | `{ from: Point, to: Point, button?, steps?, expectedRevision? }` | `{ ok, revision }` | 拖拽 |
| | `scroll(input)` | `{ x?, y?, dx?, dy, expectedRevision? }` | `{ ok, revision }` | 滚轮滚动 |
| | `type(input)` | `{ text, ref?, submit?, expectedRevision? }` | `{ ok, revision }` | Unicode 文本输入（优先 `wtype` / 平台安全输入） |
| | `key(input)` | `{ combo, expectedRevision? }` | `{ ok, revision }` | 组合键（如 `Ctrl+Shift+P`、`Super+Return`） |
| **等待与回退** | `waitFor(input)` | `{ windowId?, role?, name?, text?, timeoutMs? }` | `{ matched, node?, revision }` | 轮询语义状态直到条件满足或超时 |
| | `screenshot(input?)` | `{ windowId?, display?, region?, out? }` | `{ file, path?, width, height, scale, revision }` | 截图回退；传 `out` 且有 `workspace` 时自动经 Artifact 导出 |
| | `clipboard(input)` | `{ op: "get" \| "set", text? }` | `{ text? }` | 读写桌面剪贴板 |
| **人机协同** | `status()` | `{}` | `{ controlMode, viewers, revision, activeWindow }` | 查询当前会话控制权与版本 |

**Scoped Handle（`devshell.computer({ windowId | display })`）**：
- 通过 `handleMethods` 暴露与单窗口/单显示器绑定的强类型子集（`observe`, `act`, `click`, `drag`, `scroll`, `type`, `key`, `waitFor`, `screenshot`, `focus`），免去反复传 `windowId` / `display`；
- 与 `devshell.instance(...)` 天然组合，支持跨 Instance 桌面编排：
  ```js
  const box = devshell.instance({ name: "niri-workstation" });
  const wins = await box.computer.windows();
  const editor = wins.find((w) => w.appId === "code" || w.title.includes("VS Code"));
  const win = box.computer({ windowId: editor.id });

  const snap = await win.observe({ maxDepth: 6 });
  const runBtn = snap.nodes.find((n) => n.role === "push-button" && n.name === "Run");
  if (runBtn) {
      await win.act({ ref: runBtn.ref, action: "click", expectedRevision: snap.revision });
  } else {
      await win.screenshot({ out: "./debug-editor.png" });
  }
  ```

### 3.2 CLI 接口：`devshell computer`（服务非 Code Mode / 人类 / Shell）

1. **直接调用子命令**（单步操作与运维）：
   - 模型/用户共享：`windows`、`displays`、`observe`、`act`、`click`、`type`、`key`、`screenshot`、`status`、`doctor`、`help`
   - 仅本地 Control Owner：`runtime install <instance> <dir>`、`runtime list`、`runtime use <instance> <gen>`、`takeover`、`release`
2. **JS 执行入口（非 Code Mode 单回合编排）**：
   ```bash
   devshell computer run 'const wins = await computer.windows(); return wins.map(w => w.title);'
   cat flow.js | devshell computer run -
   ```
   - 与 `devshell.computer` 共享**完全相同的对象方法签名**，在 Control 侧的受限 QuickJS-NG 沙箱内仅注入 `computer`、`console`、`sleep`；
   - Worker 侧始终保持纯 Rust 二进制，无需安装 Node.js。

---

## 4. Linux 后端选型：Vendor `agent-sh/computer-use-linux` 与 X11/niri 适配矩阵

### 4.1 Vendor 策略

- **引入方式**：将 **`agent-sh/computer-use-linux`**（MIT，Rust）源码级 vendor 至 `extensions/computer/runtime/vendor/computer-use-linux`，将其拆解/收口在 `devshell-computer-helper` 的 `backend::linux` 模块之下。
- **不直接黑盒 `exec` 子进程的原因**：
  1. 避免每次操作冷启动重连 D-Bus / AT-SPI / Wayland socket；
  2. 需要与 Screencast 抓帧循环、AT-SPI 节点 `ref` 缓存、`revision` 状态版本、人工 WebUI 输入仲裁共享同一长驻进程。
- **产物分发**：按目标 Worker 的 `os-arch` 编译为单一原生二进制（无外部 Node/Python 运行时依赖），经 `devshell computer runtime install` 导入 Extension Assets 并投射到目标 Worker。

### 4.2 Linux X11 与 Wayland（含 niri）能力分级探测矩阵

`devshell-computer-helper` 启动时自动探测当前桌面会话（`XDG_SESSION_TYPE`、`WAYLAND_DISPLAY`、`DISPLAY`、`NIRI_SOCKET`、`HYPRLAND_INSTANCE_SIGNATURE`、`SWAYSOCK`、`DBUS_SESSION_BUS_ADDRESS`），并按以下优先级选择子系统：

| 能力维度 | Linux X11 | Linux Wayland — **niri**（首发重点） | Linux Wayland — GNOME / KDE / wlroots |
| :--- | :--- | :--- | :--- |
| **语义树（优先）** | AT-SPI2 over D-Bus（`atspi` + `zbus`，cache-first） | AT-SPI2 over D-Bus（`atspi` + `zbus`） | AT-SPI2 over D-Bus（`atspi` + `zbus`） |
| **窗口枚举与聚焦** | X11 EWMH（`_NET_CLIENT_LIST` / `_NET_ACTIVE_WINDOW`） | **`niri-ipc`**（`$NIRI_SOCKET` JSON 请求 + `event-stream` 实时感知焦点/窗口变更） | Hyprland/Sway IPC、COSMIC toplevel、GNOME/KWin 适配器、`ext-foreign-toplevel-list` |
| **截图与持续抓帧** | `XShm` / `XFixes`（低开销内存拷贝） | **优先**：`ext-image-copy-capture-v1` → `wlr-screencopy`（本机非沙盒零弹窗，支持单窗口与显示器）；**备选**：`xdg-desktop-portal-gnome` ScreenCast + PipeWire（支持 niri `block-out-from "screencast"` 隐私遮罩） | wlroots 走 `ext-image-copy-capture-v1` / `wlr-screencopy`；GNOME/KDE 走 `ashpd` ScreenCast Portal + PipeWire（缓存 restore token） |
| **键鼠输入合成** | `XTEST`（`x11rb` / `enigo`） | **关键避坑**：niri 的 `RemoteDesktop` Portal（`niri#390`）支持尚未完备，因此 **优先走原生 `zwp_virtual_pointer_v1` + `zwp_virtual_keyboard_v1`**（文本输入优先 `wtype` 保 Unicode 与布局），回退 `ydotool` / `uinput` | GNOME / KDE 优先 `ashpd` RemoteDesktop Portal + **EIS (`reis`)**；wlroots 走 `virtual-pointer` / `virtual-keyboard`；最终兜底 `uinput` / `ydotool` |
| **剪贴板** | X11 Selection（`xclip` / 原生 X11） | `wl-clipboard` / `ext-data-control` | `wl-clipboard` / `ext-data-control` |

> **关键坐标不变量**：统一对外使用**逻辑坐标系（Logical Pixels）**；Helper 在捕获截图和渲染 WebUI 帧时携带 `{ width, height, scale }`，所有鼠标点击和 WebUI 指针映射统一按输出/窗口 `scale` 与偏移换算，规避 Wayland 分数缩放（如 `1.25x` / `1.5x`）导致的点击偏移。

---

## 5. 状态一致性校验协议

参考 LSM 的状态一致性校验思路，避免真实桌面人机共享时的「观察已过期但模型继续盲点」问题：

1. **单调递增 `revision`**：
   - `ComputerSession` 维护单调递增版本号 `revision`（uint64）与当前观察摘要 `{ activeWindowId, windowBoundsHash, displayLayoutHash }`；
   - 触发 `revision++` 的事件：任意模型写入动作完成、人类在 WebUI 发起键鼠输入或接管、合成器事件流（如 `niri-ipc event-stream` 或 X11 `PropertyNotify`）上报活动窗口切换或几何变化。
2. **乐观并发校验（`expectedRevision`）**：
   - `observe()` 和 `screenshot()` 均返回当前 `revision`；
   - 写入型操作（`act` / `click` / `type` / `key` / `drag` / `scroll`）支持传入 `expectedRevision`；
   - 若实际 `revision !== expectedRevision`，Helper / Control 直接拒绝执行并返回结构化错误：
     ```json
     {
       "code": "computer.stale_observation",
       "expectedRevision": 12,
       "currentRevision": 14,
       "reason": "Human input or window focus change occurred since last observation.",
       "retryable": true
     }
     ```
   - 同时保留 `act` 完成后的轻量 **post-action verification**（复用 `computer-use-linux` 的单往返状态核验），让模型直接获知点击/输入是否产生预期变化。

---

## 6. 低延迟 WebUI Screencast 与人机协同

### 6.1 传输与编码方案（不以 VNC 为主底座）

- **为何不以 VNC 作为主架构**：
  1. `wayvnc` 在 niri 下存在修饰键/组合键兼容问题（`niri#403` / `wayvnc#3595`）；
  2. VNC 服务端直接向合成器注入输入，绕过 Control 难以统一做人机接管锁态与操作审计；
  3. 需按桌面环境分别维护 `wayvnc` / `x11vnc` / GNOME RDP 等系统服务，违背自包含 Runtime 原则。
- **DevShell 原生帧流演进路线**：
  - **Phase 1（MVP，复用 `extensions/browser` 验证架构）**：
    - 复用 `Wire.ts`（`WireKind.message = 0`，`WireKind.frame = 1`）走现有 `worker.process` 字节流 + `control.streams`（`computer-frames`）；
    - Control 的 `ComputerSession` 维护 `#viewers` 计数：无人打开 WebUI 时发送 `cast(false)`，**零抓帧、零编码开销**；有人观看时按目标帧率（默认 10–15 fps，自适应帧丢弃只保留最新帧）推 JPEG/WebP 帧到 WebUI `FrameView` Canvas；
    - 人类在 WebUI 的鼠标/键盘/滚轮/快捷键事件走 `control.routes`（`computer-request`）经同一 Helper 注入。
  - **Phase 2（高帧率/低带宽升级）**：保持同一条 `control.streams` 通道不变，在帧头增加编码标识，升级为 **WebCodecs（H.264 / VP9 关键帧 + 增量帧）** 或脏区域分块编码。
  - **可选兼容**：仅在远端宿主机已运行无头 Xvnc 等存量环境时，后续可扩展只读/桥接式 `source: "vnc"` 适配器。

### 6.2 人机控制权状态机（Control 侧权威管理）

| 模式（`controlMode`） | 人类 WebUI | 模型只读观察（`observe`/`screenshot`/`windows`） | 模型写入操作（`act`/`click`/`type`/`key`） |
| :--- | :--- | :---: | :---: |
| **`shared`（默认）** | 随时可观察与操作；人类输入立即推进 `revision` | ✅ 允许 | ✅ 允许（带 `expectedRevision` 防冲突） |
| **`human`（人工接管）** | 人类独占操作 | ✅ 允许（可继续看状态） | ❌ 立即拒绝（返回 `computer.human_takeover`，不排队盲点） |
| **`agent`（模型专注）** | 只读观察，点“接管”一键切回 `human` | ✅ 允许 | ✅ 允许 |

- **操作审计与记录**：所有模型动作、人工接管切换、输入摘要与错误均记录在 `extensions/computer` 私有 SQLite（`database` capability），设置保留上限，不污染 DevShell Core 审计数据库。

---

## 7. 跨平台演进蓝图

由于 `devshell-computer-helper` 内部以 Rust `DesktopBackend` Trait 隔离平台细节，后续扩平台只需新增后端模块，上层 Wire 协议、Control Extension、`devshell.computer`、CLI 与 WebUI 全部复用：

| 平台 | 语义操作后端 | 捕获与输入后端 | 计划阶段 |
| :--- | :--- | :--- | :--- |
| **Linux X11** | AT-SPI2 (`atspi`/`zbus`) | X11 EWMH + `XShm` + `XTEST` | **M1（首批）** |
| **Linux Wayland（niri 优先）** | AT-SPI2 (`atspi`/`zbus`) | `niri-ipc` + `ext-image-copy-capture`/`wlr-screencopy`/PipeWire + `virtual-pointer/keyboard`/`wtype`/EIS | **M1–M2（首批）** |
| **Windows** | UI Automation (`uiautomation`) | Windows.Graphics.Capture + Win32 `SendInput` | M4 |
| **macOS** | AXUIElement | ScreenCaptureKit + CoreGraphics/Quartz | M4 |

---

## 8. 分阶段实施路线与验收目标

| 阶段 | 交付范围 | 核心验收标准 |
| :--- | :--- | :--- |
| **M0（已完成于本分支）** | 插件 Code Mode 统一规范；修正 `code.objects` 支持 `instance` 级 `callable`、`handleMethods`、`requiresWorkspace: false` 及去 `mcp` 硬编码；`extensions/browser` 接入 `devshell.browser` | 全量 `build` / `typecheck` / `domain-imports` 与 `CodeObjectsPoint` / `Browser` / `Mcp` / `CodeModeEndToEnd` 测试全绿 |
| **M1（Linux 语义 + 输入闭环）** | 搭建 `extensions/computer` 骨架与 Rust `devshell-computer-helper`（vendor `agent-sh/computer-use-linux`）；跑通 Linux X11 + niri 的 `doctor`、`windows`、`observe`、`act`、`click`、`type`、`key`、`screenshot` 与 `devshell.computer` / `devshell computer` CLI | 在真实 X11（Xvfb/真实桌面）与 niri 会话上完成“查窗口 → 读 AT-SPI → 点击/输入 → `revision` 校验 → 截图导出 Artifact”端到端测试 |
| **M2（CLI JS 入口 + WebUI Screencast + 人机接管）** | 实现 `devshell computer run "<js>"` 受限 QuickJS 入口；Helper 接入 `XShm` / `ext-image-copy-capture` / PipeWire 持续抓帧；完成 WebUI `FrameView`、坐标缩放映射、快捷键栏与 `shared/human/agent` 接管状态机 | 无 viewer 时抓帧零开销；WebUI 低延迟观看与接管生效；人工操作触发 `STALE_OBSERVATION` 阻断旧观察点击 |
| **M3（多合成器加固 + 编码升级）** | 补齐 GNOME / KDE Wayland（Portal + PipeWire + EIS `reis`）与 HiDPI 分数缩放回归测试；评估同通道 WebCodecs H.264/VP9 编码升级 | 覆盖 X11、niri、GNOME Wayland、KDE Wayland 的能力矩阵自检与 Acceptance 链路 |
| **M4（Windows & macOS 后端）** | 实现 `backend::windows`（UIA + WGC + Win32）与 `backend::macos`（AXUIElement + ScreenCaptureKit + Quartz） | 同一套 `devshell.computer` 脚本跨三大桌面平台可运行 |
