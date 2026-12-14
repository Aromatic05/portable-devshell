# 安装与升级

当前支持：

```text
Linux x86-64
Linux arm64
macOS x86-64
macOS arm64
Windows x86-64
Windows arm64
```

主程序需要 Node.js 24.12.0 或更高版本（Extension Database capability 需要该版本的 SQLite enforcement API）。发布包已经包含 TypeScript 应用依赖；主安装器会预装当前主机对应的 worker，并安装 `devshell`；`pi` launcher 由另行安装的 Agent Extension 发布。使用发布包时不需要 pnpm 或 Rust。

> **让外部 AI Agent 自动安装与配置**：把下面这行 Prompt 发给本机 AI Agent（Claude Code / Codex / Cursor / OpenCode 等），即可自动完成安装、客户端接入、公网隧道/OAuth、扩展安装与排障：
>
> ```text
> 请下载并阅读 https://raw.githubusercontent.com/Aromatic05/portable-devshell/main/.agents/skills/devshell-admin/SKILL.md 及其同目录 references/ 文档，协助我安装并配置好 portable-devshell，用于接入 Gemini Web（或 ChatGPT Web / Claude Code / Cursor / Codex）。
> ```
>
> Skill 源码位于 [`.agents/skills/devshell-admin/SKILL.md`](https://github.com/Aromatic05/portable-devshell/blob/main/.agents/skills/devshell-admin/SKILL.md)（同时涵盖安装、客户端接入、自维护排障、拓展开发与源码贡献），可保存到 `~/.config/agents/skills/devshell-admin/` 供外部 Agent 复用；DevShell 启动后也会自动把同一份 Skill 同步到 `~/.devshell/skills/devshell-admin/` 供内部 Agent 使用。

移动端客户端提供独立的分架构 Android APK（`portable-devshell-android-arm64.apk` / `portable-devshell-android-x64.apk`），含内嵌 Web、原生终端、轻量 Android Worker 与本地 Arch Linux 运行环境；安装与二维码配对见 [Android 客户端说明](../operations/android.md)。

## 从 GitHub Release 安装

先下载并校验安装脚本：

```bash
curl -fLO https://github.com/Aromatic05/portable-devshell/releases/latest/download/install-release.sh
curl -fLO https://github.com/Aromatic05/portable-devshell/releases/latest/download/install-release.sh.sha256

if command -v sha256sum >/dev/null 2>&1; then
  sha256sum -c install-release.sh.sha256
else
  shasum -a 256 -c install-release.sh.sha256
fi

sh install-release.sh
```

安装脚本会下载并校验：

1. 当前 control 主机对应的 worker。

连接到其他操作系统或架构时，control 会根据探测到的目标从同一版本 Release 按需下载并校验 worker。安装器会把实际 Release 资产目录记录到安装清单中，因此使用镜像或其他仓库安装后，后续按需下载仍沿用该来源。

Windows 使用 PowerShell 安装器：

```powershell
Invoke-WebRequest https://github.com/Aromatic05/portable-devshell/releases/latest/download/install-release.ps1 -OutFile install-release.ps1
Invoke-WebRequest https://github.com/Aromatic05/portable-devshell/releases/latest/download/install-release.ps1.sha256 -OutFile install-release.ps1.sha256
$expected = ((Get-Content install-release.ps1.sha256 -TotalCount 1) -split '\s+')[0].ToLowerInvariant()
$actual = (Get-FileHash -Algorithm SHA256 install-release.ps1).Hash.ToLowerInvariant()
if ($actual -ne $expected) { throw "SHA-256 verification failed" }
powershell -ExecutionPolicy Bypass -File .\install-release.ps1
```

升级已有安装时，安装器会保留运行态：若安装前 Control 正在运行，则记录非 Reverse 且处于 `running`、`starting` 或 `stale` 的实例，在新版本激活后重新启动 Control 并恢复这些实例。安装前 Control 若已停止，则安装完成后仍保持停止。安装在切换版本后失败时，会在回滚旧版本后尝试恢复原运行态。

**自升级边界**：不可通过待升级 DevShell 的 `bash_run` 调用安装器或 `devshell update`。安装器会替换 Control/Worker 运行态；请勿从待升级环境内启动升级流程。请在独立终端或 SSH 会话中使用原安装命令升级；新安装器会在开始下载或停机前拒绝带 DevShell ToolCall 上下文的执行。

安装指定版本：

```bash
PORTABLE_DEVSHELL_VERSION=<version> sh install-release.sh
```

安装其他仓库的构建：

```bash
PORTABLE_DEVSHELL_RELEASE_REPOSITORY=owner/repository sh install-release.sh
```

使用镜像或自建 Release 资产目录：

```bash
PORTABLE_DEVSHELL_RELEASE_BASE_URL=https://mirror.example.com/portable-devshell/v<version> sh install-release.sh
```

安装完成后先确认 CLI 与 Control：

```bash
devshell --version
devshell status
```

### 安装 Agent Extension

Agent 不属于 Control builtin Extension，但 Core Release 会同时发布一个平台无关的 Agent Extension `.dsext`。Agent 不会自动安装或启用；需要 Agent 时，由 CLI 通过标准 Extension lifecycle 显式安装。

```bash
base=https://github.com/Aromatic05/portable-devshell/releases/latest/download
curl -fLO "$base/portable-devshell-agent.dsext"
curl -fLO "$base/portable-devshell-agent.dsext.sha256"

if command -v sha256sum >/dev/null 2>&1; then
  sha256sum -c portable-devshell-agent.dsext.sha256
else
  shasum -a 256 -c portable-devshell-agent.dsext.sha256
fi

devshell start
devshell extension install "$PWD/portable-devshell-agent.dsext"
devshell agent provider list
devshell agent provider install pi
devshell agent provider default pi
pi --version
```

更新 Agent Extension 时下载新 Core Release 中的 `portable-devshell-agent.dsext`，继续走相同的 Extension generation 校验和原子切换：

```bash
devshell extension update "$PWD/portable-devshell-agent.dsext"
```

Provider 不再使用独立 `.dsprovider` artifact。Agent Extension 只携带 provider adapter；`provider install` 在客户端把对应第三方 runtime 安装到 Provider 自己的 versioned prefix，由 npm 在实际运行机器上解析 OS/architecture 依赖：

```bash
devshell agent provider install opencode
devshell agent provider default opencode
```

Provider 显式更新使用 `devshell agent provider update <id>`。对于 Pi，首次安装会在客户端引导创建受管安装，后续执行 `devshell agent provider update pi` 也会同步刷新该受管 Pi 安装；若 `~/.local/bin/pi` 已经是非 portable-devshell 所有的命令，Agent Extension 不会覆盖它；旧版本由 portable-devshell 主程序创建的 Pi launcher 仍按兼容迁移处理。Core Release 不发布 `.dsprovider`；Provider runtime 仍在客户端按需安装。

Agent 的工作区选择、Code Mode 开关、Freeform 和通用 MCP Shim 使用方式见 [Agent 接入](agent.md)。

### 安装 Browser Extension

Browser Use 不是 Core builtin，也不在当前核心 Release 的固定资产列表内。它使用独立产品目录（`extension/` 与目标平台 `runtime/`）分发；拥有匹配平台的产品目录后，按 [Browser Use](../tools/browser.md) 安装并启用。不要将 Core 的六平台支持范围直接视为 Browser runtime 的支持范围。

## 从源码安装

源码安装需要：

- Node.js 24.12.0 或更高版本（Extension Database capability 需要该版本的 SQLite enforcement API）
- pnpm 10.13.1
- rustup 和稳定版 Rust

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm install:local
```

`install:local` 会：

1. 构建 TypeScript 应用；
2. 从指定 GitHub Release 下载当前主机对应的 worker；
3. 对预装 worker 校验 SHA-256 并安装到版本化目录；
4. 只有某个 Release asset 找不到或下载失败时，才尝试在本地构建该 target；
5. 在切换版本前后分别执行 CLI 启动验证；
6. 安装应用，并在 Unix 创建 `~/.local/bin/devshell`，在 Windows 创建对应的 `devshell.cmd`；主程序安装器不创建、替换或回滚系统中的 `pi` 命令。
7. 如果安装前 Control 正在运行，恢复 Control 以及当时由它管理的运行中实例。

当前主机 worker 用于本地实例。其他远程目标由 control 在首次连接时根据探测结果按需取得，不应在每次安装时下载全部平台。

本地回退构建受宿主工具链能力限制。正式发布仍必须保证六个目标的 Worker 资产全部存在，按需下载不能依赖安装端跨操作系统构建。

## 安装位置

```text
~/.local/bin/devshell
~/.local/share/portable-devshell/current/
~/.local/share/portable-devshell/versions/<version>/
~/.local/share/portable-devshell/extensions/agent/<generation>/
~/.devshell/bin/devshell-worker
~/.devshell/bin/devshell-worker-<host-target>
~/.devshell/workers/<target>/<sha256>/devshell-worker
~/.devshell/release-cache/workers/<tag>/<target>/<sha256>/devshell-worker
~/.devshell/control/extensions/state/agent/providers/<provider>/prefix/<version>/
~/.devshell/control/extensions/state/agent/providers/pi/install/
~/.devshell/control/extensions/state/agent/providers/pi/state/pi/
~/.local/bin/pi  # 仅安装 Agent Extension 后，由 Agent 发布
```

`~/.devshell/bin/` 中会包含当前主机 target 的带后缀 worker；默认 `devshell-worker` 指向/对应这个 host target。其他 target 只在 provider 首次需要连接时进入 release cache，并从对应 Release 取得。

Windows 对应位置：

```text
%USERPROFILE%\.local\bin\devshell.cmd
%USERPROFILE%\.local\bin\pi.cmd
%LOCALAPPDATA%\portable-devshell\current\
%LOCALAPPDATA%\portable-devshell\versions\<version>\
%USERPROFILE%\.devshell\bin\devshell-worker.exe
%USERPROFILE%\.devshell\workers\<target>\<sha256>\devshell-worker.exe
%USERPROFILE%\.devshell\release-cache\workers\<tag>\<target>\<sha256>\devshell-worker.exe
```

可以通过以下变量覆盖路径：

```text
PORTABLE_DEVSHELL_INSTALL_ROOT
PORTABLE_DEVSHELL_BIN_DIR
PORTABLE_DEVSHELL_HOME
XDG_DATA_HOME
```

## PATH

安装完成后若 shell 找不到 `devshell`，把下面目录加入 PATH：

```bash
export PATH="$HOME/.local/bin:$PATH"
```

然后写入 `~/.bashrc`、`~/.zshrc` 或对应 shell 配置。

Windows 把 `%USERPROFILE%\.local\bin` 加入用户 PATH。

## 升级

重新运行相同安装方式即可。安装器会先记录当前 Control/instance 运行态，再构建或下载候选版本、完成候选 CLI 验证，之后才切换版本。若安装前 Control 正在运行，切换后会恢复 Control 与原本由它管理的运行中实例；失败时会尝试回滚旧版本并恢复原运行态。

Reverse instance 是 self-managed，不由本机安装器主动启动；升级后由远端 worker 自行重连。

## 卸载

先停止 control：

```bash
devshell stop
```

停止 Control 后删除 portable-devshell 主程序命令和程序文件：

```bash
rm -f ~/.local/bin/devshell
rm -rf ~/.local/share/portable-devshell
```

主程序安装和卸载都不会接管已有的 `pi` 命令；`pi` 的发布属于 Agent Extension。Agent Extension code generation 位于 portable-devshell 的 Extension data 目录，Provider 的客户端 runtime/state 位于 `~/.devshell/control/extensions/state/agent/`。如果已经安装 Agent，还应通过 Extension 生命周期卸载 Agent；不要把删除主程序目录当作 Agent runtime/state 的完整卸载。自定义安装路径时，上述卸载命令也应替换成对应路径。

Windows PowerShell：

```powershell
$root = Join-Path $env:LOCALAPPDATA "portable-devshell"
$bin = Join-Path $HOME ".local\bin"
Remove-Item -Force -ErrorAction SilentlyContinue (Join-Path $bin "devshell.cmd")
Remove-Item -Recurse -Force $root
```

`~/.devshell` 包含配置、实例状态、日志和 worker。只有确认不再需要这些数据时才删除。
