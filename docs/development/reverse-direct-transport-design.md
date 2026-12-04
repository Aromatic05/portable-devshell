# Reverse Transport 直连升级与 WebRTC 观测穿透设计方案

本文档起草 `portable-devshell` 在 **公网隧道保连通** 前提下的低延迟传输升级方案，覆盖：

1. **阶段 1（Control ⟷ Worker）**：通过公网控制面下发候选端点与证书指纹，实现局域网、校园/企业大内网及可控路由器映射场景的 **Direct TLS WSS** 无感升级与断线回退；
2. **阶段 2（Browser ⟷ Worker）**：在用户照常访问公网 HTTPS 域名（如 Cloudflare Tunnel）的前提下，通过 **WebRTC** 实现 WebUI 观测流（Computer Use / Browser Screencast）的同网段直连、跨子路由内网直连与公网 NAT 打洞，彻底消除双重公网中继。

现行协议基线见 [Transport 通信协议](./transport-protocol.md) 与 [反向 Worker 连接协议](../operations/reverse-connections.md)。

---

## 1. 背景、目标与红线

### 核心痛点

Reverse Worker（例如笔记本上的 `reverse-mac`）为了在任意网络下稳定在线，默认配置公网 `controllerUrl`（如经由 Cloudflare Tunnel）。但当设备与 Control 处于同一局域网、校园大内网（如 `10.x.x.x`）或具备直连/打洞条件时：

- **Worker → Control** 仍绕公网隧道（RTT ~74ms，带宽受限），拖慢 Artifact 大文件传输与工具交互；
- **WebUI 观测流（Computer Use / Browser Screencast）** 会叠加 **双重公网中继**（`Worker → Cloudflare → Control → Cloudflare → Browser`），延迟翻倍且帧率受限。

### 设计目标

1. **统一公网入口，无感择优**：用户浏览器始终访问同一个公网 HTTPS 域名，Worker 始终只配置同一个公网 `controllerUrl`；在局域网/校内/外网切换时自动升降级。
2. **纯用户态，零系统侵入**：严禁引入虚拟网卡（TUN/TAP）、严禁修改系统路由表、不需要 `root`/管理员权限，不与用户本机已有代理或 VPN 冲突。
3. **100% 向后兼容**：新旧 Control 与 Worker 可任意混跑，不破坏既有 `devshell-worker-transport.v1/v2/v3` 与 SSE 回退。
4. **复用上层协议栈**：不新增第二套 RPC/Stream 协议，Control ⟷ Worker 继续复用 `Channel → Frame v1 (envelope) → Envelope → Packet`。

### 非目标

- 不自建公网 TURN 中继服务器（对称 NAT 打洞失败时直接静默复用现有公网隧道兜底）。
- 不承诺跨物理连接的逻辑 Stream 无中断续传（与现行 `transport-protocol.md` 一致；通过空闲窗口切换与上层推流自动重连降低感知）。

---

## 2. 现行源码基线与典型拓扑

### 源码基线观察

| 模块 | 现行实现位置 | 对本方案的关键影响 |
| --- | --- | --- |
| Control Reverse 路由与连接池 | `packages/core/src/instance/transport/reverse/Connections.ts` | 已具备 `#active` / `#candidates` 与先握手后 promotion 机制，**Control 侧天然支持 Make-Before-Break** |
| Control Reverse Ingress | `packages/control/src/server/reverse/Ingress.ts` | 已通过 `Sec-WebSocket-Protocol` 协商 `v1/v2/v3`，并在 `v3` 上使用 `DSR2:state:<json>` |
| Control HTTP Host | `packages/control/src/server/http/Host.ts` | 纯 `node:http`（公网 TLS 由 Cloudflare Tunnel 终结），因此直连需独立 TLS Listener，避免暴露明文 `ws://` |
| Rust Worker Reverse 连接器 | `crates/devshell-worker/src/transport/reverse/{mod.rs,websocket.rs,bridge.rs}` | 纯同步线程模型（`std::thread` + `tungstenite`/`rustls`，无 `tokio`）；当前仅持单个 `ReverseBridge`，`prepare()` 会关闭旧 IPC，**需重构为每条物理连接独立持有 `ReverseBridge`** |
| Reverse 状态快照 | `packages/shared/src/execution/process/Model.ts` | `ReverseInstanceStatus` 已有 `transport`/`generation`/`availability`，可扩展链路模式与 RTT 字段 |

### 典型拓扑（以校园网二级路由为例）

```text
                ┌──────────────── 公网 Cloudflare Tunnel ─────────────────┐
                │            https://devshell.example.com (信令/保底)      │
                └──────────────┬──────────────────────────┬───────────────┘
                               │                          │
        ┌──────────────────────▼────────┐      ┌──────────▼────────────────────┐
        │ 宿舍/实验室路由 (可控)          │      │ 校内其他区域 / 外部网络         │
        │ LAN: 192.168.10.0/24 (GW .1)  │      │ 如教学楼/图书馆: 10.10.30.50    │
        │ WAN: 10.10.20.100 (校内可达)   │◄────►│  - 浏览器 (WebUI)             │
        └──────────────┬────────────────┘ 校内 │  - 笔记本 (reverse-mac)        │
                       │                 1-5ms └───────────────────────────────┘
        ┌──────────────▼────────────────┐
        │ Control 宿主机: 192.168.10.20  │
        └───────────────────────────────┘
```

**关键约束（校园网双层 NAT 陷阱）**：
若仅依赖公网 STUN，`192.168.10.20` 探测到的是校园网最外层公网出口 IP，而非校内可达的 `10.10.20.100`；且校园网出口通常无 Hairpin NAT。因此候选发现必须支持 **本机网卡 + 可控路由器端口映射/UPnP WAN IP（或静态 `advertisePorts`）+ 公网 STUN** 三级来源。

---

## 3. 阶段 1：Control ⟷ Worker 局域网/内网直连升级（Direct TLS WSS）

### 3.1 独立 Direct TLS Listener（`ReverseDirectHost`）

在 `packages/control/src/server/reverse/` 新增 `DirectHost.ts`（零新增 npm 依赖，使用 Node 内置 `node:https` + `node:crypto` + 既有 `ws`）：

- **自签证书自动化**：首次启用时自动生成持久化 ECDSA P-256 私钥与自签证书（存入 Control state 目录，文件权限 `0600`），并计算证书公钥 `SubjectPublicKeyInfo (SPKI)` 的 SHA-256 指纹。
- **最小攻击面**：仅监听 `reverse.direct.listenHost`（默认 `0.0.0.0`）与 `reverse.direct.listenPort`（如 `18443` 或 `0` 动态端口），只挂载两个路径：
  - `GET /reverse/v1/probe`：轻量探测端点，不接受 `device_token`，仅校验短期 `probeToken`，返回 `204 No Content`；
  - `GET /reverse/v1/connect`：复用 `ReverseIngress` 的 WebSocket Upgrade、鉴权与 `ReverseConnections.activate()` 逻辑。
- **不暴露 WebUI / MCP / Enroll 路由**，与 `server/http/Host.ts` 彻底隔离。

### 3.2 候选地址采集与配置模型

Control 配置统一收敛为顶层 `[network]` 段，显式区分 `legacy` 与 `unified` 两种模式（旧配置缺省自动按 `legacy` 运行，不擅自升级）：

```toml
[network]
mode = "unified" # "legacy"（默认，兼容分端口与局域网明文） | "unified"（单端点、明文限回环、禁无鉴权）
listenHost = "0.0.0.0"
listenPort = 17890
publicBaseUrl = "https://devshell.example.com"
direct = true
# 可选：手动声明路由器映射后的多端点列表（支持 ip:port、[ipv6]:port、host:port 或省略端口）
advertisePorts = ["10.10.20.100:17890", "192.168.10.20:17890", "[2001:db8::1]:17890"]
includeInterfaces = []
excludeInterfaces = []
# 供阶段 2 WebRTC 共享的 STUN 列表
stunServers = ["stun:stun.cloudflare.com:3478"]
```

- **`unified` 单端口首字节分流**：`web` 与 `mcp` 强制共用 `[network]` 端点且禁用 `web.auth = "none"`；入口按 TCP 首字节分流——`0x16`（TLS ClientHello）放行任意来源 IP 走 Reverse Direct（SPKI Pinning + `device_token`），明文 HTTP 严格仅放行本机回环来源（`127.0.0.1` / `::1`，供本机隧道反代），外部明文请求一律返回 `403`。
- **`legacy` 兼容模式**：保留 `web`/`mcp` 分端口与局域网明文访问；若同时开启 `direct = true`，独立监听 `network.listenPort` 提供直连 TLS。

候选采集与过滤规则：
1. **自动排除**：`internal === true`（`127.0.0.0/8`、`::1`）、link-local（`169.254.0.0/16`、`fe80::/10`）、多播/未指定地址，以及常见容器/虚拟桥接网卡（`docker*`、`br-*`、`veth*`、`virbr*`、`cni*`、`flannel*`、`kube*`、`podman*`、`cali*`、`vEthernet (WSL)`）。
2. **分级优先级**：
   - `priority: 120`（`scope: "configured"`）：手动 `advertisePorts`（支持 `ip:port`、`[ipv6]:port`、`host:port` 或省略端口默认用 `listenPort`）或 UPnP 映射拿到的路由器 WAN 地址（如 `10.10.20.100:18443`）；
   - `priority: 100`（`scope: "lan"`）：本机 RFC1918 私网 IPv4（`10/8`、`172.16/12`、`192.168/16`）；
   - `priority: 80`（`scope: "mesh"`）：CGNAT 段（`100.64.0.0/10`，自然兼容已有 Tailscale/Headscale 路由而不引入新虚拟网卡）。
3. **数量上限**：按优先级去重排序后，最多下发 **6 个**候选端点。

### 3.3 Carrier 协议扩展：`devshell-worker-transport.v4`

#### 为何升级至 `v4`（向后兼容机制）

现行 `v3` Worker（`crates/devshell-worker/src/transport/reverse/websocket.rs`）对无法识别的 `Message::Text` 会落入 `accept_wss_ack()` 并直接报错断链。沿用 `v2 → v3` 的演进方式，在 `Sec-WebSocket-Protocol` 中新增 `devshell-worker-transport.v4`：

- 新 Control 同时接受 `v1`、`v2`、`v3`、`v4`，仅对协商为 `v4` 的连接下发新控制帧；
- 新 Worker 在请求头声明 `v1, v2, v3, v4`，连老 Control 时自动回落 `v3`。

#### 通用可扩展控制帧（避免未来再升 `v5`）

`v4` 引入统一文本控制帧前缀 `DSR2:ctrl:<json>`（SSE 下行对称使用 `event: ctrl`），规定**接收端必须忽略未知 `type` 字段而不报错断链**。

**1) Control → Worker：候选端点公告（`DSR2:ready` 之后下发，接口/WAN IP 变化时可重发）**

```json
{
  "type": "endpoints",
  "version": 1,
  "spkiSha256": "<base64url-sha256-of-spki>",
  "ttlSec": 300,
  "probeToken": "<hmac-sha256-short-lived-token>",
  "candidates": [
    {
      "url": "wss://192.168.10.20:18443/reverse/v1/connect",
      "probeUrl": "https://192.168.10.20:18443/reverse/v1/probe",
      "scope": "lan",
      "priority": 100
    },
    {
      "url": "wss://10.10.20.100:18443/reverse/v1/connect",
      "probeUrl": "https://10.10.20.100:18443/reverse/v1/probe",
      "scope": "campus",
      "priority": 120
    }
  ]
}
```

**2) Worker → Control：直连建连附加 Header**

Worker 连接直连候选 `/reverse/v1/connect` 时，在既有 Header 基础上附带：

```text
X-Devshell-Link-Mode: direct
X-Devshell-Endpoint-Scope: lan | campus | mesh
```

Control 据此标记活动连接的链路类型，无需依赖客户端额外 RPC 上报。

### 3.4 Worker 双桥重构与 Make-Before-Break 状态机

当前 `ReverseConnector` 只有一个 `ReverseBridge`（`crates/devshell-worker/src/transport/reverse/bridge.rs`）。阶段 1 需要将 `ReverseBridge` 改为**每条物理连接独占一个实例**（daemon 的 `transport.sock` / Windows Named Pipe 本身支持并发 `accept`）：

```text
[Active Relay Thread]  WSS (devshell.example.com, gen=10) <──► ReverseBridge #1 <──► transport.sock
         │ (收到 DSR2:ctrl endpoints，持续正常转发不中断)
         ▼
[Probe Worker Pool]    并发短超时探测 (最多 4 线程, 单次 1200ms, 校验 SPKI + /probe RTT)
         │ (命中更优候选且满足 Hysteresis 门槛与空闲窗口)
         ▼
[Candidate Upgrade]    WSS (10.10.20.100:18443, gen=11) <──► ReverseBridge #2 <──► transport.sock
         │
         ├─ 握手失败：关闭 Candidate socket 与 Bridge #2；Relay (gen=10) 零受影响，进入冷却
         └─ 收到 DSR2:ready：Control 已 promote gen=11 并关闭 gen=10；
            旧 Relay 线程收到 Close 后平稳退出，新 Direct 线程接管主循环
```

**断线快速回退**：当 Direct 连接断开时，Worker 跳过长退避，在 **200ms 内**直接回连 `config.controller_url`（公网 Relay）恢复控制面连通；重新连上公网后按冷却策略决定何时再次探测。

---

## 4. 阶段 2：Browser ⟷ Worker 端到端 WebRTC 直连（Web 观测面）

阶段 1 解决了 `Worker ⟷ Control` 的直连，但浏览器访问 `https://devshell.example.com` 观测 Computer Use / Browser Screencast 时，画面仍需走 `Control → Cloudflare Tunnel → Browser`。阶段 2 通过 WebRTC 彻底消除这一段公网中继。

### 4.1 为什么浏览器访问公网域名时必须用 WebRTC

- 浏览器访问 `https://devshell.example.com` 时，受限于 **Mixed Content** 与 **自签证书拦截**，无法直接连 `ws://10.10.20.100` 或自签 `wss://10.10.20.100`；
- **WebRTC 的 DTLS 证书指纹（`a=fingerprint:sha-256`）随 SDP 走公网 HTTPS/WSS 信道交换**，浏览器内核原生强校验，无需装 CA、无证书弹窗、无 Mixed Content；
- **不受浏览器 mDNS 隐藏阻断**：虽然浏览器在未申请摄像头/麦克风权限时会把本机 IP 隐藏为 `.local`，但原生 Worker/Control 下发的是真实内网 IP（如 `192.168.10.20`、`10.10.20.100`、`10.10.30.50`）。浏览器主动向这些地址发送 STUN Binding Request 后，原生端将其识别为 **`prflx`（Peer-Reflexive）候选**并立即回包，无需任何浏览器权限即可完成局域网/校内直连。

### 4.2 最小依赖分工

| 端 | 依赖选型 | 职责 |
| --- | --- | --- |
| **Browser (WebUI)** | **零依赖**（浏览器原生 `RTCPeerConnection`） | 渲染视频/帧流、发送低延迟键鼠输入、ICE 连通与自动降级回 WSS |
| **Control (Node)** | **零依赖**（纯信令转发 + 鉴权） | 在 WebUI WebSocket 与 Worker `v4` `DSR2:ctrl` 之间透传 SDP Offer/Answer 与 ICE Candidate，不运行 WebRTC 媒体栈 |
| **Worker (Rust)** | **`str0m`**（纯 Rust sans-I/O，**无 `tokio`**、无 C++ libwebrtc） | 复用同步线程 + `std::net::UdpSocket`，承接 ICE/DTLS/SCTP DataChannel 与可选 H.264/VP8 RTP 视频轨 |

### 4.3 信令与回退流程

1. 用户在 WebUI 打开 Computer Use / Browser Screencast 时，**立即使用现有 WSS 推流秒开画面**（保证首帧速度与 100% 可用）。
2. 同步在后台发起 WebRTC 协商：
   - WebUI 通过既有 WebSocket 向 Control 发送 `webrtc.offer`（附带当前会话 ID）；
   - Control 校验会话权限后，经 `v4` `DSR2:ctrl` 转发 `{"type": "webrtc.offer", ...}` 给目标 Worker；
   - Worker 收集候选（本机网卡 + 路由器映射/UPnP 校内 IP + 公网 STUN 反射地址）并返回 `webrtc.answer` 与 Trickle ICE；
   - 若 3 秒内 ICE 成功建链并完成首个直连帧校验，WebUI 无缝切换至 WebRTC 直连画面并通知旧 WSS 推流暂停帧推送；
   - 若 ICE 失败（如严格企业防火墙阻断 UDP 或双对称 NAT）或中途断流，静默保持/切回既有 WSS 推流。

### 4.4 后续可选：Control ⟷ Worker 公网 UDP 打洞（基于现成 QUIC）

明确**不自研可靠 UDP 协议**（滑动窗口、SACK ARQ、拥塞控制与丢包恢复在真实弱网下的长尾维护成本过高）。若未来在无路由器端口转发的跨公网场景下，仍需提升 Control ⟷ Worker 的 Artifact/RPC 吞吐，优先采用**现成 QUIC 实现**，并完全复用本文已设计的 `v4` 候选发现、信令协商、SPKI Pinning 与 `generation` Make-Before-Break 状态机：

- **安全复用**：QUIC 原生内置 TLS 1.3，直接沿用阶段 1 的自签 ECDSA 证书与 SPKI SHA-256 Pinning，无需维护自定义 AEAD / 防重放协议；
- **传输质量**：直接获得成熟的拥塞控制（CUBIC/BBR）、pacing、MTU 探测与 **Connection Migration**（抗 NAT 端口重绑定）；
- **架构边界**：将单条 QUIC 双向流包装为标准 `Channel` 接入 `ReverseConnections.activate()`，仍保持纯用户态、零虚拟网卡与零路由表修改；
- **落地时机**：由于阶段 1（Direct TLS WSS）与阶段 2（Browser ⟷ Worker WebRTC）已覆盖局域网、可控路由校内网及 Web 观测场景，该演进延后至确有强需求时推进（届时评估 Node 原生 QUIC 成熟度，或在 Control 侧以独立轻量 Rust QUIC 桥接进程配合 Worker 侧 `quinn`/`quiche`）。

---

## 5. 安全边界与防劫持设计

### 威胁模型

当笔记本连入咖啡馆/酒店等公共 Wi-Fi 时，局域网极易存在与内网相同的私网 IP（例如 `192.168.10.20` 或 `10.10.20.100`）。若 Worker 在校验对端身份前发送 HTTP Upgrade，攻击者即可截获 `Authorization: Bearer <device_token>`。

### 防御机制

1. **阶段 1：TLS 握手期强 Pinning（Token 零泄露）**
   - Worker 连接直连候选时，通过 `tungstenite::client_tls_with_config` 注入自定义 `rustls::ClientConfig` 与 `PinnedSpkiVerifier`（实现 `rustls::client::danger::ServerCertVerifier`）；
   - 在 TLS 握手阶段提取对端 leaf 证书的 SPKI 字节，计算 SHA-256 并与公网信道下发的 `spkiSha256` 进行常量时间比对，同时执行标准 TLS 1.2/1.3 握手签名验证（防止重放证书而无私钥）；
   - **校验失败立即中止 TLS 握手**，此时尚未发送任何 HTTP 请求头，从根源杜绝 `device_token` 泄露。
2. **探测接口隔离与明文禁令**
   - `/reverse/v1/probe` 绝不携带 `device_token` 与 `X-Devshell-Instance`，只携带短期 `probeToken`；
   - 严禁明文 `ws://` 升级（仅在显式开启本机测试开关且目标为回环地址时允许单元/集成测试绕过）。
3. **阶段 2：WebRTC DTLS 绑定**
   - WebRTC 的 DTLS 证书指纹经由已认证的 `https://devshell.example.com` 与 Reverse WSS 交换，同网段伪造节点无法通过 DTLS 握手，且浏览器与 Worker 间不传递 `device_token`，只传递绑定当前观测会话的短期能力令牌。

---

## 6. 稳定性、防震荡与可观测性

### 防震荡（Hysteresis、空闲窗口与冷却）

- **升级门槛**：
  - 当前为公网 WSS：需同时满足 `directRtt <= relayRtt * 0.6` 且 `relayRtt - directRtt >= 15ms`；
  - 当前为 SSE 回退态：只要直连 WSS 探测通过即允许升级。
- **空闲窗口保护**：
  - 首次连上公网后的初始探测（建连 15s 内）立即升级；
  - 运行期重探测若检测到 `ReverseBridge` 最近 2s 存在高频数据流（推流/大文件传输中），延迟切换并轮询等待 1.5s 安静窗口（最长等待 15s，超时则放弃本轮）。
- **冷却与短命惩罚**：
  - 每次升级成功或探测失败后进入 `60s` 冷却期；
  - 若升级到 Direct 后存活不足 `30s` 即异常断线，对该候选 URL 施加指数退避黑名单（`2m → 5m → 15m`，上限 `30m`）。

### 探测开销控制

- 单次最多探测 6 个候选、并发度上限 4、单候选硬超时 `1200ms`（复用 `proxy::deadline::SocketDeadline`）。
- **Happy-Eyeballs 早停**：首个候选探测成功后仅再等待 `100ms` 比较同批更低延迟者，随后立即取消其余探测。
- 仅在 **Relay 模式**下事件驱动探测（`DSR2:ready` 后、收到新 `endpoints` 公告时、或低频 5 分钟兜底）；已处于 Direct 模式时停止周期探测。

### 链路状态观测（CLI / TUI / WebUI）

- **RTT 采集**：Control 侧直接对活动 WSS 连接周期性发送 WebSocket Ping 并计算 EWMA 平滑 `rttMs`（SSE 模式记录最近上行 POST 耗时），避免额外信令开销。
- **共享模型扩展**（`packages/shared/src/execution/process/Model.ts`）：在 `ReverseInstanceStatus` 中增加向后兼容的可选字段：
  ```ts
  export type ReverseLinkMode = "relay" | "direct" | "p2p";
  export type ReverseEndpointScope = "public" | "lan" | "campus" | "mesh";

  export interface ReverseInstanceStatus {
      // ... 既有字段保持不变
      linkMode?: ReverseLinkMode;
      endpointScope?: ReverseEndpointScope;
      rttMs?: number;
      directEndpoint?: string; // 脱敏展示 host:port
  }
  ```
- **三端展示**：
  - **CLI**（`packages/cli/src/command/instance/lifecycle/Render.ts`）：新增 `reverseLink: direct (campus, 2ms)` / `relay (public, 74ms)`；
  - **TUI**（`packages/tui/src/view/page/instance/Instances.ts`）：实例详情新增 `link` 与 `rtt` 字段；
  - **WebUI**（`packages/web/src/view/page/Instances.tsx` 与 Computer Use / Browser 推流顶栏）：展示 `Direct · 2ms`（绿）/`P2P · 3ms`（蓝）/`Relay · 74ms`（琥珀）。

---

## 7. 分阶段实施计划与验收标准

### 里程碑拆分

| 阶段 | 核心交付 | 主要涉及路径 |
| --- | --- | --- |
| **M1：Control Direct TLS 与 v4 下发** | `ReverseDirectHost`（自动自签 ECDSA 证书 + SPKI 计算）、网卡/配置候选采集、`v4` `DSR2:ctrl` 协议、Control 侧 Ping RTT 采样 | `packages/control/src/server/reverse/`, `packages/core/src/instance/transport/reverse/`, `packages/shared/src/execution/` |
| **M2：Worker SPKI Pinning 与双桥升级（最小闭环）** | `ReverseBridge` 按连接实例化、`PinnedSpkiVerifier`、并发探测、Make-Before-Break 切换、断线 200ms 快速回退 | `crates/devshell-worker/src/transport/reverse/` |
| **M3：可观测性、UPnP 可选与回归测试** | CLI / TUI / WebUI 链路状态展示、可选轻量 UPnP WAN IP 读取、安全与防污染集成测试 | `packages/cli/`, `packages/tui/`, `packages/web/`, `packages/control/test/integration/` |
| **M4：Browser ⟷ Worker WebRTC 推流直连** | Control 信令透传、Worker `str0m` 媒体/数据通道接入、WebUI `RTCPeerConnection` 热切与 WSS 无缝回退 | `extensions/computer/`, `extensions/browser/`, `crates/devshell-worker/`, `packages/web/` |

### 关键验收项

1. **防劫持单测/集测**：在本地启动错误证书的伪造 TLS 服务，验证 Worker 在 TLS 握手期直接失败，且**伪造服务端收到的 HTTP 请求数为 0**（证明 `device_token` 零泄露）。
2. **前驱防污染回归**：沿用 `ReverseCandidateFailurePoisonsPreviousRound6.test.ts` 模式，构造直连候选握手超时或认证失败，验证既有公网 Relay 连接的实时 RPC 与 Stream 完全不受影响。
3. **版本兼容矩阵**：验证 `v4 Control + v3 Worker`、`v3 Control + v4 Worker` 均可正常建连与通信。
4. **实机闭环验证（二级路由端口转发 + `reverse-mac`）**：
   - `reverse-mac` 仅配置公网 `https://devshell.example.com`，在同子网（`192.168.10.x`）与校内其他网段（`10.10.30.50`）下启动后均自动从 `Relay (~74ms)` 升级为 `Direct (1–5ms)`；
   - 切手机热点后 1 秒内自动回退公网 `Relay`；切回校网后自动重新升级；
   - M4 完成后，在跨网段内网主机（`10.10.30.50`）浏览器打开 `https://devshell.example.com` 观看 Computer Use 推流，验证 ICE 命中内网直连、画面延迟显著下降且断 UDP 时自动无缝回退 WSS。
