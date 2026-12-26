# 客户端接入

最快的方式是在初始化时直接生成对应客户端的复制即用配置：

```bash
devshell init --preset local-coding --client claude   # 支持 claude | cursor | codex | gemini | openai | agy
```

## 先选对接入方式

以实例 `local-pc` 为例（本机 HTTP 使用 `http://127.0.0.1:17890`，远程/云端客户端请替换为你的 HTTPS `publicBaseUrl`）：

| 客户端 / 场景 | 推荐方式或路径 | 适用场景 |
| :--- | :--- | :--- |
| **本机客户端（Claude Code / Cursor / Codex）** | **MCP Shim**（装 Agent Extension）；未装扩展时用 `/local-pc/mcp/stateless` | 直连本机 Control IPC，免 HTTP/OAuth，自动通过 MCP `roots/list`（回退 `cwd`）识别工作区，自带 `code_eval` 与短任务 handle |
| **云端 / 远程通用 MCP（Gemini Web 等）** | **`/local-pc/mcp/stateless`**（首选） | 无需 `environ_info` 和 `ctxId`，直接传绝对路径调用 8 个基础工具 + 无状态 `code_eval`（Code Mode），最稳且省 Token |
| **远程 HTTP 且需要持久 Context / Wait / Goal** | `/local-pc/mcp/explicit` | 显式维护 `ctxId` 换取跨调用会话状态与 Workspace 能力 |
| **ChatGPT / OpenAI** | `/local-pc/mcp`（或 `/openai-session`） | OpenAI 会话模式，支持 MCP App |
| **agy** | `/local-pc/mcp/agy-session`（或 `/stateless`） | agy 自动会话模式 |

> Pi 原生接入及 MCP Shim 完整说明见 [Agent 接入](agent.md)。

## Claude Code

本机接入（优先推荐通过 Agent Extension 的 **MCP Shim** 直连本机 Control IPC；不装 Agent Extension 时可直接连 `/stateless`）：

```bash
claude mcp add --transport http \
  devshell-local-pc \
  http://127.0.0.1:17890/local-pc/mcp/stateless
```

跨项目复用（远程 HTTPS）：

```bash
claude mcp add --transport http --scope user \
  devshell-local-pc \
  https://devshell.example.com/local-pc/mcp/stateless
```

常用管理命令：

```bash
claude mcp list
claude mcp get devshell-local-pc
claude mcp remove devshell-local-pc
```

OAuth 远程端点通过 Claude Code 的 `/mcp` 交互入口完成浏览器授权，不要把 OAuth token 手工写入项目配置。

## Cursor

在项目根目录 `.cursor/mcp.json`（或全局 Cursor MCP 设置）中加入（本机推荐用 stdio **MCP Shim**，远程或零扩展用 `/stateless`）：

```json
{
  "mcpServers": {
    "devshell-local-pc": {
      "url": "http://127.0.0.1:17890/local-pc/mcp/stateless"
    }
  }
}
```

如果实例启用了 OAuth2，首次连接时会弹出浏览器授权页，输入 `devshell init` 输出的 approval token 确认即可。

## Codex

本机推荐使用 stdio **MCP Shim**，或使用 HTTP `/stateless`：

```bash
codex mcp add devshell-local-pc --url http://127.0.0.1:17890/local-pc/mcp/stateless
```

对应 `config.toml`：

```toml
[mcp_servers.devshell_local_pc]
url = "http://127.0.0.1:17890/local-pc/mcp/stateless"
```

本机 Codex 可直接连 loopback，不需要为了本机开发暴露公网端口。

## Gemini Web

1. 先通过 [公网隧道](../operations/chatgpt-tunnels.md) 或反向代理提供公网 HTTPS `publicBaseUrl`；
2. 在 Gemini Web 的 MCP 连接器中优先填写 `https://<your-domain>/local-pc/mcp/stateless`（零 `ctxId` 负担、开箱即用，且已包含 `code_eval`；仅在需要持久 Workspace Context / Goal / Wait 时改用 `/explicit`）；
3. 按提示完成 OAuth 浏览器授权，并输入 `devshell init` 输出的 approval token（若配置了 `approval = "tui"`，则在 `devshell tui` 或 `devshell oauth list` 中批准）。

## ChatGPT

ChatGPT 无法直连 `127.0.0.1`，需使用公网 HTTPS（Cloudflare Tunnel / Nginx / FRP，见 [公网隧道](../operations/chatgpt-tunnels.md)）或组织提供的 OpenAI Secure MCP Tunnel。

1. 在 ChatGPT `Settings -> Apps -> Create`（或 `Workspace Settings -> Apps -> Create`）中创建自定义 App；
2. 填写完整实例 URL：`https://<your-domain>/local-pc/mcp`（不要省略 `/local-pc/mcp`）；
3. 选择 OAuth 认证，执行 tool scan 并完成浏览器授权审批；
4. 保存并启用 App。若后续更新了扩展或工具 schema，需在 ChatGPT 管理界面重新刷新 tool scan。

## Antigravity (agy)

最快捷的方式是直接生成 Antigravity（`agy`）的复制即用 MCP 配置：

```bash
devshell init --preset local-coding --client agy
```

将生成的配置加入 `~/.gemini/config/mcp_config.json`（Antigravity 全局 MCP 配置；远程访问时将地址替换为你的 HTTPS `publicBaseUrl`）：

```json
{
  "mcpServers": {
    "devshell-local-pc": {
      "url": "http://127.0.0.1:17890/local-pc/mcp/agy-session"
    }
  }
}
```

`/local-pc/mcp/agy-session` 会基于 Antigravity 对话元数据（`antigravity.google/conversation_id`）自动绑定独立的 DevShell Context，无需手工传递 `ctxId`，同时完整保留 `environ_info` / `environ_remote` 工作区与跨机路由能力。首次连接 OAuth2 实例时按提示完成浏览器授权审批即可；如果只需无状态基础工具，也可改用 `/local-pc/mcp/stateless`。

## 无状态模式 (`/stateless`)

`/local-pc/mcp/stateless` 适合只需要基础文件/终端能力、不希望维护会话的客户端：

- 隐藏 `environ_info` 与 `environ_remote`，无需维护 `ctxId`；
- 直接暴露 8 个 Bash / File / Task / Terminal 基础工具以及无状态 `code_eval`（执行 `source` 时需传绝对路径 `workspace`，查 `describe` 时可省略）；
- 当入口 `[security].remote` 允许时，可通过可选 `instance` 参数跨机路由到其他 Instance。

## OAuth 认证说明

公网场景优先使用 OAuth2，不要在无法安全保存凭据的客户端 UI 中填写静态 bearer secret。当前 OAuth provider 采用 CIMD（Client ID Metadata Document），不开放公共 DCR（`/register`）；详见 [OAuth 与公网暴露](../operations/oauth.md)。

## 连不上或工具没出现？

先运行分层诊断：

```bash
devshell doctor
devshell instance status local-pc
```

常见排查步骤见 [故障排查](../operations/troubleshooting.md)。
