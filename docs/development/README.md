# 开发、架构设计与验收归档

本目录面向 `portable-devshell` 的维护者与贡献者，汇总核心架构设计方案、协议规范、门禁脚本说明及历史版本发布记录。普通用户请直接返回 [用户文档中心](../README.md)。

## 架构与协议设计

- [Transport 通信协议](transport-protocol.md)：Provider / Carrier → Channel → Frame `envelope` → Endpoint/Route → Rpc/Event/Stream、流控与 Reverse 边界。
- [Reverse 直连传输设计](reverse-direct-transport-design.md)：候选地址协商、SPKI 指纹校验与 Make-Before-Break 局域网直连升级。
- [安全点对点直连与 Peer 路由](secure-peer-delivery.md)：中心协调 Peer Route、TUI/Worker 直连与 Z3 形式化验证。
- [TUI-Worker 直连设计](tui-worker-direct-design.md)：TUI 终端直连拨号与 Control Gateway 回退。
- [ToolCall 执行边界](toolcall-boundary.md)：Review / Rewrite / Target / Execute / Audit 统一管线。
- [Object-Capability 权限与空间投影设计](object-capability-design.md)：Root Namespace、非传递 `bind mount`、两层权限裁决、`ObjectCore`、`capability.objects` IR 与 `RevocationLease`。
- [Object & Space Explorer 前端架构设计](object-explorer-design.md)：内核/用户态边界、函数式渲染器注册表、8 大管理分区映射与交互规范。
- [Extension 架构与 ABI 设计](extension-design.md)：Capability、Extension Point、依赖 DAG 与 generation 生命周期。
- [Native Agent Harness（双进程多包架构）设计](harness-design.md)：独立 `harness-daemon` 双进程隔离、事件源编排、Per-Thread Scoped MCP Bridge、Native/Claude/Codex/ACP 驱动、统一记忆与 Bot 渠道。
- [Extension Database Capability](extension-database.md)：Host 托管 SQLite、事务租约与路径隔离。
- [DevShell Code Mode 设计](code-mode-design.md)：QuickJS-NG 对象模型与程序化编排。
- [Extension Code Mode 统一 ABI 设计](extension-code-mode-unified-design.md)：注入对象规范与动态 Lark CFG（原 `code.objects` 已在 `v1.4.0` 收敛至 `capability.objects`）。
- [Computer Use 设计方案](computer-use-design.md)：跨平台 `DesktopBackend`、观测循环与控制权仲裁。
- [端点 Remote 与多租户 ACL 设计](endpoint-remote-design.md)：`environ_info`/`environ_remote` 与 `security.remote` 非传递性 ACL。
- [Secret 传输与作用域设计](secret-transfer-design.md)：Context 内存账本、Secret Vault 投影与 Audit 脱敏。
- [Version 与 Compatibility Lifecycle](compatibility.md)：产品版本、协议范围、扩展 ABI 与迁移边界。

## 测试、验收与门禁

- [验收与发布门禁](acceptance.md)：本地测试入口、发布前门禁与 CI 约束。
- [Testspace](testspace.md)：完整本地 DevShell + MCP connector 测试环境。
- [功能与测试矩阵](feature-test-matrix.md)：主链路、核心能力与验收证据。
- [功能链路验收](functional-chain-acceptance.md)：端到端功能链路验收记录。

## 历史发布与 RC 归档

> 历史 Beta/RC 缺陷报告与旧版 Release Note 保留原始日期，不代表当前 `main` 的最新验收状态。

- [1.4.0 Release Note](../releases/v1.4.0.md) · [1.3.1 Release Note](../releases/v1.3.1.md) · [1.3.0 Release Note](../releases/v1.3.0.md) · [1.2.0 Release Note](../releases/v1.2.0.md) · [1.1.0 Release Note](../releases/v1.1.0.md) · [1.0.0 Release Note](../releases/v1.0.0.md)
- [RC 前收口状态](rc-preflight.md) · [RC 边界修复](rc-boundary-remediation.md) · [Beta 缺陷复现](beta-bug-findings.md)
