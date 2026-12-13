# Browser Use

Browser Extension 将浏览器操作接入 DevShell 的 command extension、Code Mode（`devshell.browser`）与 WebUI。模型在 Code Mode 中使用注入的 `devshell.browser` 原生对象（或 `devshell.browser("<profile>")` profile handle），非 Code Mode 场景使用 `devshell browser`（底层 Playwright CLI）；用户通过 Screencast 操作同一浏览器会话。它不新增 MCP 工具、独立 Browser HTTP API Server 或系统服务。

## 安装与分发边界

Browser Extension 位于 `extensions/browser`，采用独立产品目录分发：

```text
product/
  extension/
  runtime/
  README.md
```

runtime 必须与目标 Worker 的 OS / architecture 匹配，包含 Node、Playwright CLI 和 Chromium；目标系统仍需 Chromium 的常规系统库与字体。初始 runtime 验收目标为 Linux x86_64，其他平台的独立构建及异常清理仍需在对应环境验证。Core 支持六个平台不等于 Browser runtime 已在六个平台完成交付。

当前 Core Release 固定资产不包含 Browser 产品目录；若从源码准备产品，使用扩展目录中的 `package-product` 构建入口。详细 runtime 准备、打包与验收方式以 [Browser Extension README](../../extensions/browser/README.md) 为准。

取得匹配的产品目录后，在 Control 主机一步安装（会自动识别 `extension/` 与 `runtime/`，并将匹配的 runtime 默认安装到本机/默认实例）：

```bash
devshell extension install ./product
```

安装并启用后，`browser` 会自动对模型开放（无需再配置 `[extensions].model`），同架构的其他实例首次调用时也会从 Control 已导入的 runtime bundle 自动按需投影。如需手动指定实例或跳过自动安装 runtime，可使用 `--instance <name>` / `--no-runtime` 或 `devshell browser runtime install [instance] ./runtime`。Browser Extension 同时通过 `skill.entries` 注册内置 Skill `devshell-browser`，同步至 Control 主机的 `~/.devshell/skills/devshell-browser/`。

## Managed 浏览器

```bash
devshell browser --instance demo-local --profile work open https://example.com
devshell browser --instance demo-local --profile work snapshot
devshell browser --instance demo-local --profile work click <ref>
devshell browser --instance demo-local --profile work screenshot
devshell browser --instance demo-local --profile work close
```

Native CLI 显式选择 Instance；模型通过其已授权的 originating Instance 调用。Browser WebUI 提供 Instance/Profile 选择、帧展示、导航、标签页、鼠标、键盘、文本输入和粘贴。模型和人类操作的是同一会话。

## Attach 真实 Chrome / Edge

在目标图形 Worker 的 Chrome / Edge profile 安装官方 [Playwright Extension](https://chromewebstore.google.com/detail/playwright-extension/mmlmfjhmonkocbjadbfplnigmagldckm)，并由用户配置来源：

```bash
devshell browser --instance demo-local --profile edge profile source extension msedge "Profile 1"
devshell browser --instance demo-local --profile edge open
devshell browser --instance demo-local --profile edge snapshot
devshell browser --instance demo-local --profile edge close
```

连接须由用户在现有浏览器批准并选择共享 tab。Attached 模式复用实际浏览器 profile 与登录状态，不复制 profile 数据；关闭 DevShell session 会断开连接，而不是关闭用户浏览器或其 tab。只有用户可以修改 profile 来源，且须先关闭 session。独立 managed profile 与真实浏览器 profile 是不同的运行方式。

## Profile、凭据和文件

Browser 的 profile、凭据和请求记录由扩展管理；不会为了浏览器操作另设公开的 CDP 或 HTTP 管理入口。只批准可信 agent 和所需的 tab，凭据通过现有 Browser 管理界面配置，不应通过模型上下文传递已有浏览器凭据。

Browser 文件保存在对应 profile 的独立输出目录，可通过 `files list` 查看、`files export <file> ./output.png` 使用现有 Artifact 服务导出至授权工作区。导出不会覆盖已有目标文件。

扩展的 helper 持有 managed Chromium，或连接真实浏览器 relay；Worker process byte stream 传输控制与 JPEG frame，WebUI 使用现有 Control RPC/Stream。具体架构、独立打包和 opt-in 验收说明见 [扩展 README](../../extensions/browser/README.md)。

### 请求取消

Code Mode 取消会阻止尚未发送或仍在 Helper 队列中的请求。已开始执行的 Playwright 操作不能保证回滚，仍以实际回执为准；超过等待期限且未收到回执时，操作结果未确认，应先重新观察页面而不是盲目重试。更新 Extension 后需同步更新 Browser runtime 才能使用远端排队取消。
