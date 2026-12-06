# 参与贡献（Contributing）

感谢对 `portable-devshell` 的关注与贡献。由于本项目暴露真实的终端、文件与跨机控制能力，请优先保证改动边界清晰、可测试且不破坏既有安全约束。

## 开发环境准备

- **Node.js >= 24.12.0**
- **pnpm**（通过 `corepack enable` 启用）
- **Rust stable toolchain**（用于编译 `crates/devshell-worker`）

```bash
corepack enable
pnpm install --frozen-lockfile
pnpm build:worker
pnpm build
```

## 提交前必跑的验证门禁

```bash
pnpm typecheck      # 包含 source typecheck、check:domain-imports 边界检查与 test typecheck
pnpm lint
pnpm version:check
```

按改动范围补充对应测试：

```bash
# Rust Worker 单测
cargo test --manifest-path crates/devshell-worker/Cargo.toml --bin devshell-worker

# 指定 TS 包测试（例如 cli 或 control）
pnpm --filter @portable-devshell/cli test
pnpm --filter @portable-devshell/control test
```

## 隔离测试规范

测试 Control daemon、Transport 或 Worker 生命周期时，**请务必使用临时隔离的 `HOME` 与 `XDG_RUNTIME_DIR`**，不要直接针对宿主机正在运行的 `~/.devshell` 生产实例做破坏性测试。

## 提交与 PR 约定

- **Commit 格式**：仓库启用了 commit-msg 校验，请使用带 scope 的格式 `type(scope): subject`，例如：
  - `feat(cli): add layered devshell doctor command`
  - `fix(worker): clean model-cli shim on daemon exit`
  - `docs(quickstart): update client setup examples`
- **按边界拆分 Commit**：将不同模块或职责的改动拆成清晰的 commit，避免在一个 commit 中混入无关修改。
- **同步文档与测试**：变更 CLI 选项、配置 schema、安全策略或工具契约时，请同步更新对应测试与 `docs/`。
- **禁止提交敏感信息或构建残留**：不要提交真实 token、本地凭据或临时产物。

更多架构规范与验收脚本说明见 [docs/development/README.md](docs/development/README.md)。
