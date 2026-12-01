# 验收与发布门禁

功能分组、测试层级与缺口见 [Beta 功能与测试矩阵](feature-test-matrix.md)。

这份文档只记录**当前可执行的门禁**。不保存“某个历史版本已经通过”的静态结论；Release 是否可交付，应由同一提交上的本地验收与 CI/Release workflow 共同证明。

## 独立完整功能链矩阵

第七轮补充[完整功能链验收](functional-chain-acceptance.md)及独立入口：

```bash
node acceptance/run-chain-matrix.mjs --list
node acceptance/run-chain-matrix.mjs --only L07
node acceptance/run-chain-matrix.mjs --only L05
node acceptance/run-chain-matrix.mjs --only L03
node acceptance/run-chain-matrix.mjs --only L01-L04
node acceptance/run-chain-matrix.mjs --all
```

这套验收走真实临时 Control、Rust Worker、MCP、SQLite，L03 还走 Chromium WebUI；它独立于一般 Package Unit Test。单条失败不跳过其他链，却让汇总结果非零。**2026-10-26 对 `c4ab5cc8` 的独立本地实跑是四链全部完成（4/4、Exit 0），且测试 fixture 完成清理。** 此前 Comment Todo 限流、Reverse Cleanup Debt 的红测属于历史发现，修复过程与原始失败保留在[完整功能链记录](functional-chain-acceptance.md)。2026-10-25 手动 `beta-matrix-extended` 的 `chains` Job 已在 GitHub Runner 对 `e2482d25` 成功运行；它不属于普通 PR 门禁，也不代表当前 HEAD 的远端结果。后续变更须重新验证；不得用单元测试全绿或另一提交的结果代替完整功能链验收。

## 完整本地验收

```bash
bash acceptance/run-final-acceptance.sh
```

当前脚本执行：

```text
pnpm build
pnpm typecheck
cargo build --locked --workspace
pnpm test
cargo test --locked --workspace
pnpm test:worker:process           # 非 Windows
real Worker smoke
MCP smoke
long process handoff smoke           # 非 Windows，真实跨过 180s 同步边界
Web browser smoke
```

其中 integration smoke 复用同一 prepared worker，不应该以 mock transport 代替最终 Worker 行为。
长 process handoff smoke 也复用 acceptance 自己的临时 Control/Worker fixture；它不会在 CI 内再次启动 Testspace。`pnpm testspace long-smoke` 保留为 Testspace 环境下的同一协议检查。

## 分项入口

```bash
bash acceptance/run-typecheck.sh
bash acceptance/run-unit-tests.sh
bash acceptance/run-real-worker-smoke.sh
bash acceptance/run-mcp-smoke.sh
pnpm acceptance:process-handoff
```

需要只运行最终 integration 链时，可以直接调用 `run-final-acceptance.mjs --integration-only`。

## Development CI

`.github/workflows/ci.yml` 当前只由：

```text
workflow_dispatch
pull_request
dev* tag push
```

触发。普通 branch/main push 不单独触发该 workflow。

CI 分为三类证明：

### common-linux-x64-*

按 `static-rust`、`packages`、`control` 三个并行分片运行通用正确性门禁；仅 `control` 分片安装 Web browser 所需 Chromium 环境。

### macos-contract-arm64-*

按 `rust`、`packages`、`control` 三个并行分片验证 macOS 平台行为契约，而不是重复执行全部平台无关测试。

### verify-target

六目标矩阵：

```text
linux-x64
linux-arm64
darwin-x64
darwin-arm64
windows-x64
windows-arm64
```

每个目标执行对应 release-asset gate，并上传该提交的候选资产。Linux x64 额外保留完整 acceptance 日志。

Windows runner 当前只证明 JS 应用、原生 Worker 和最终应用包的构建/打包目标；通用 TypeScript/Rust 正确性由 common job 证明。Windows Worker 使用原生 Process Host/ConPTY，专项契约 `process_windows_contract.rs` 由扩展 CI 的 Windows runner 执行；仍需对应版本的实际运行证据。不要把“Windows target 构建成功”描述成已覆盖这些交互测试。

## Release workflow

正式 `v*` tag 触发 `.github/workflows/release.yml`。

发布前 workflow 先验证：

1. release commit 是默认分支祖先；
2. tag 与项目版本一致；
3. tag 尚未发布；
4. **同一 commit 的 development CI 已成功**。

之后六个原生目标分别构建 Worker 与应用包。非 Windows target 还执行最终 Worker daemon、Reverse Worker PTY、Client/local instance、应用包和 Unix installer smoke。

只有全部目标成功后才发布 GitHub Release。发布完成后 workflow 会在默认分支推进到下一个开发版本。

## 持久化配置与迁移契约

发布前文档与测试应统一确认：

```text
global config write version    2
instance config write version  4
```

旧 global version 1 与 instance version 2/3 只作为 migration input；新示例不能继续写旧结构。

instance version 4 中：

- 不存在持久化默认 workspace path；`[workspace].enabled` 只是 Workspace App/Goal/Wait recovery 子系统开关；
- 不存在 MCP group/capability policy；`tools/list` 使用固定 runtime catalog；
- `[extensions].model` 是 model Extension command allowlist；当前 bundled 默认是 `artifact / comment / instance / mcp / recall / secret / skill`，独立安装的 `agent` 需要显式加入；
- MCP 不暴露 `instance_connect`；Instance Extension 的 model `list/status` 只负责 Context-filtered discovery 并返回 opaque remote handle，真正的 Context attachment 使用固定 `environ_remote(command="attach")`；
- `environ_remote` 使用稳定的 `command + handle? + workspace?` object schema，不把 command vocabulary 编成 enum/union；`help` 返回 authoritative command catalog，`environ_info` 返回紧凑 command hints；
- `environ_remote(command="mask")` 对当前 Context 做不可撤销的单调权限收缩：masked instance 从 model discovery 消失，已有 attachment 被撤销，所有 routed tool 永久拒绝；不存在 unmask；
- `devshell instance ...` 仍保留 builtin CLI 管理主干；Artifact 管理/传输由真实 builtin Artifact Extension 的 `cli.native-commands` / `cli.model-commands` registrations 提供，而不是 Control-resident provider、builtin Artifact parser 或 `artifact_transfer` MCP tool。

## MCP / Context / Workspace 门禁

1.0 Beta release gate 至少应证明：

1. `explicit` Context 可以通过 `environ_info` bootstrap 并继续普通工具调用；
2. `openai-session` 不把内部 `ctxId` 暴露到 model-facing schema；
3. App-only Workspace 调用仍能用内部 `ctxId` + capability 定位同一个 Context；
4. `environ_info` 正常 bootstrap Workspace，`mcpapp_open` 只承担 re-presentation/restoration；
5. Goal/Todo/Approval/Wait 的 ownership 与 revision fencing 不因 remount/restart 丢失；独立 Ask/Question 功能已退役；
6. `Stop waiting` 不停止 process task；
7. MCP v2 request-scoped SSE keepalive 能让长 `tools/call` 跨过普通 HTTP idle timeout；
8. `bash_run(waitMs=180000)` 在 180 秒内可以真实同步返回，超过 180 秒正常 `detached`，task 继续运行；
9. Control/MCP restart 后 durable Wait 可以恢复，而不会重复执行原 process task。
10. 新 Instance 的 `[workspace].inlineToolCalls` 默认关闭普通 ToolCall iframe，且不影响手动打开的 Fullscreen Workspace、必要的审批交互或 Audit；显式启用后仅允许受支持工具挂载 Inline 卡片。

## OAuth / 公网门禁

公网安全不是由 `listenHost` 自动推断的策略。

允许的配置包括 `auth = "none"`、`token`、`oauth2`；选择无认证公网部署时，风险由部署者承担，Control 不偷偷改写或拒绝配置。

正式公网 ChatGPT/云 Host 验收应优先覆盖 OAuth：

- protected-resource metadata；
- authorization-server discovery；
- resource/audience/scope；
- PKCE；
- refresh/revocation；
- v2 OAuth issuer validation；
- 代理不缓存/缓冲 request-scoped SSE。

## 安装/升级门禁

至少确认：

1. Release 安装器只预装当前 Control 主机 target 的 Worker；
2. 其他 target 由 provider 首次连接时按需下载并校验；
3. `pnpm install:local` 在候选 build/CLI 验证通过后才切换版本；
4. 安装前运行中的 Control/managed instance 可以在成功切换后恢复；
5. 安装失败可以回滚旧版本并尽量恢复原运行态；
6. Reverse instance 保持 self-managed，不被本机安装器错误启动；
7. Linux/macOS 在没有显式 `XDG_RUNTIME_DIR` 时仍能解析同一用户 Control socket；
8. 六个原生 target 都有对应应用包和 Worker asset；
9. Unix 与 Windows 安装脚本及校验文件全部随 Release 发布；
10. 安装器在开始替换运行态前拒绝从 DevShell 自己的 `bash_run` 环境发起自升级，并明确引导用户使用独立终端或 SSH 会话。

## 正式 Release 的提交门禁

`.github/workflows/ci.yml` 由 PR、手动 dispatch 或 `dev*` tag 触发。正式 `v*` tag 的 Release workflow 另行检查：

1. 发行提交属于默认分支的历史；
2. tag 与项目版本一致，兼容性注解没有过期；
3. 同一 SHA 已有由 `dev*` tag 的 push 触发、完成且成功的开发 CI（`scripts/verify-release-ci.mjs`）；PR CI 和手动 dispatch 不替代该记录；
4. 正式发行 tag 尚未发布，不重建已经发布的资产；
5. 六个平台的 Worker / 应用包、Agent `.dsext`、Unix / Windows 安装脚本与相应 SHA-256 资产完整。

Browser Use 当前独立分发 Extension + Worker runtime，专属 Runtime / Product / Attached 验收入口见 [Browser Extension README](../../extensions/browser/README.md)。这些专属验收不由当前 Core 标准 CI 自动调度；真实浏览器接入还要求独立的用户授权。不要以 Core CI 的成功记录代替 Browser runtime 的交付证据。

## 文档门禁

发布前还应检查：

- README 与 `docs/README.md` 不包含不存在的相对链接；
- 不再出现 历史 90 秒 handoff 的旧说明；
- 不把 `Mcp-Session-Id` 写成 Context identity；
- 不把 instance version 2 当成当前配置；
- 不把 `workspace` 写回 instance config；
- 不把 app-only Workspace helper 推荐给模型；
- 当前 CLI 示例能在 `devshell --help` / 子命令 help 中找到对应入口。
- 当前功能链、CI、原生 Worker 和客户端交互的通过状态使用**同一待发布 commit**的证据；其他 commit 的成功记录不代替当前门禁。
- 安全检查不能仅依赖 Secret 扫描：明确核查 inbound Secret Rewrite 之后的 Audit input/inputSummary 持久化、env 轮换后的 outbound masking 与后续 Hook 结果，记录已知开放风险的处理结论。
