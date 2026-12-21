# 网络与传输层

Portable Devshell 的设计目标是“一个 Control 管理多台异构环境中的 Worker”——无论目标环境在本机、局域网服务器、Docker/Podman 容器、通过 SSH 可达的远程主机，还是位于 NAT 之后只能主动外连的云端/内网机器。所有这些拓扑都收敛在同一套分层传输架构之上。

底层帧格式、字节编码与状态机详见 [Transport 通信协议](../development/transport-protocol.md)，反向连接运维指南见 [反向连接配置](../operations/reverse-connections.md)。

---

## 五类实例 Provider

Provider 负责把目标环境准备好，并建立起通往该环境内 Rust Worker 的底层字节通道：

| Provider | 适用场景 | 连接与生命周期特征 |
| --- | --- | --- |
| **`local`** | 本机开发环境 | Control 通过本机 Unix Domain Socket（Windows 为 Named Pipe）连接同机 Worker；支持单机多实例，并按默认根绑定优先级决定入口目标。 |
| **`ssh`** | 传统远程 Linux / macOS 服务器 | 通过 SSH 字节流隧道拉起或复用远端 Worker 进程，无需目标机开放额外入站端口。 |
| **`docker`** | Docker 容器环境 | 在目标容器内建立 Worker 通道；复用前强制校验 **`Container ID + StartedAt`**，防止同名重建容器引发越权错连。 |
| **`podman`** | Podman 无守护进程/Rootless 容器 | 与 `docker` 对齐的容器执行与归属校验语义，原生兼容 Rootless 容器场景。 |
| **`reverse`** | NAT 后、内网、动态 IP 或移动端/云端机器 | 由远端 Worker 主动向 Control 发起出站长连接（支持 WebSocket / TLS），Control 侧只需暴露单一入口即可接管多台内网机器。 |

---

## 分层协议栈与 Protobuf Envelope

无论底层是 IPC Socket、SSH 字节流还是 WebSocket，所有连接在进入业务层之前都会统一收敛为 **Frame v1 + length-delimited Protobuf Envelope**：

```text
Provider（local / ssh / docker / podman / reverse：环境准备与生命周期）
    │
Carrier（Unix Socket / Named Pipe / SSH byte stream / WebSocket / WebRTC）
    │
Channel（有序双向字节流，不理解业务含义，连接关闭即终止）
    │
Frame v1（每条物理连接仅一次 OPEN，Service = "envelope"，带信用窗口流控）
    │
length-delimited Protobuf Envelope（source host+port / dest host+port / packet，单包上限 16 MiB）
    │
Endpoint / Route / Port / Connection（按 host + port 多路复用路由）
    │
Packet：Rpc（JSON 控制面）/ Event（事件广播）/ Stream（专用 bytes DATA 通道）
```

### 几个关键协议约束

- **单一 Service 多路复用**：每条物理连接只在 Frame v1 层执行一次 `OPEN(service="envelope")`，不再为网络转发、终端、Artifact 各自开启独立 Frame Service。所有业务复用到 Envelope 层的 `host + port` 路由上，简化了穿透与流控。
- **控制面与数据面分离编码**：RPC 与控制消息承载在 Envelope 内的结构化载荷中；大文件传输、PTY 字节流和媒体流使用 Envelope 的专用 `bytes` `DATA` 载荷配合有界信用窗口（Credit Flow Control），避免 Base64 膨胀与内存无限堆积。
- **握手与工具发现分离**：连接建立后，Worker 先完成轻量的 `worker.handshake` 协议协商，再独立执行 `tools.list` 获取工具 schema 并进行缓存，避免每次重连都重复做全量元数据拉取。
- **连接代际隔离（Connection Generation Fencing）**：每次 Worker 重连都会分配新的连接代际（Generation）。旧连接上迟到的包或延迟关闭回调无法覆盖新代际的活跃状态，从机制上消除网络闪断时的“幽灵断连”竞态。

---

## 物理监听器共享与 Unified 单端口模式

### 共享物理 HTTP Listener 与可撤销租约

Control 不再为 Web UI、MCP、OAuth、Reverse WebSocket 和扩展路由各自绑定零散端口，而是通过共享的物理 HTTP Listener 统一承接，并采用**可撤销租约（Revocable Lease）**管理各子系统路由的挂载与卸载，避免热重载或插件启停时发生端口冲突或残留路由。

### `legacy` 与 `unified` 网络模式

在 `[network]` 配置中，Control 支持两种部署形态：

- **`mode = "legacy"`**：兼容早期多端口分离监听方式，适合已有反向代理按端口分流的存量环境。
- **`mode = "unified"`（推荐）**：将管理面 HTTP/WebUI、MCP 端点、OAuth2 与 Reverse Worker 接入收敛到**单一 TLS 端口**。配合 **SPKI SHA-256 公钥指纹固定**，Reverse Worker 无需依赖公网 CA 即可在自签证书环境下完成防中间人校验。

---

## Reverse 反向连接、多设备邀请与直连升级

对于跨网段或位于 NAT 之后的 Worker，`reverse` Provider 提供了完整的生产级拓扑管理能力：

- **多设备邀请与准入**：管理员可签发一次性或受限的 Reverse 邀请凭据，让多台受管设备安全注册到同一个 Control。
- **分阶段入口迁移（Staged Entry Migration）**：当 Control 更换公网域名、端口或证书时，支持先向在线 Worker 下发新入口并完成双边探测验证，再平滑切换主通道，避免配置变更导致远端机器集体失联。
- **Make-Before-Break 局域网直连升级**：当 Control 与 Reverse Worker 处于同一局域网但最初经由公网中继连通时，传输层支持“先建新连、验证就绪、再切流量、最后断开旧连”的无损直连升级（Make-Before-Break），降低延迟且不中断进行中的任务与终端（详见 [Reverse 直连传输设计](../development/reverse-direct-transport-design.md)）。
- **WebRTC UDP/ICE 数据面**：在需要绕过 TCP 队头阻塞或进行 NAT 打洞直连的高带宽/低延迟场景下（如远程桌面/屏幕流、直连大文件传输），支持通过 Control 信令协商建立 WebRTC UDP/ICE 数据通道。

---

## Peer Routing 与形式化验证

在多节点协同、跨机文件传输（`artifact.transfer`）以及直连/中继混合网络中，路由决策既要保证可达性，又要严格守住非传递安全边界（例如不能借道未授权的第三节点转发）。

DevShell 对 Peer Routing 的核心不变量（包括无环性、单调权限收敛、直连与中继切换一致性）使用 **Z3 SMT 求解器**建立了形式化验证模型（见源码 `test/formal/verify_peer_routing_z3.py`），在合入协议与路由变更前通过数学证明排查边界状态漏洞。

---

## 相关文档

- [系统架构](./architecture.md)
- [安全模型与权限边界](./security-model.md)
- [进程托管与交互运行时](./process-and-runtime.md)
- [Transport 通信协议](../development/transport-protocol.md)
- [Reverse 直连传输设计](../development/reverse-direct-transport-design.md)
- [反向连接配置](../operations/reverse-connections.md)
