# 反向 Worker 连接协议

实现审计基线提交：`2287310a`（beta.1）。Frame wire v1；Reverse WSS 支持 Carrier v1/v2，当前优先协商 v2。

Reverse 定义的是 Worker 主动连接 Control 的 **Carrier / Channel** 行为。连接建立后，统一使用 [Transport 协议](../development/transport-protocol.md)：Channel → Frame v1 的单一 `envelope` Service → 带 source/destination 地址的 Protobuf Envelope → Rpc/Event/Stream Packet。RPC、Artifact、TCP 和 process 在 port / Packet 层复用，不存在第二套 Reverse RPC wire protocol。

## 拓扑

首次接入可由 Control 的 Connect a device 创建 Invite，目标机器兑换时自动分配独立 Reverse Instance 与设备凭据。已有指定 Instance 则继续使用短期、单次使用的 device code。两种方式均由目标机器执行 `devshell-worker enroll`，安装 Worker、保存 Instance 专属凭据并启动 daemon。

worker daemon 在整个生命周期内持有出站连接：

```text
Worker daemon
    │
    ├─ preferred ── WSS ───────────────┐
    │                                  │
    └─ fallback ─── SSE + HTTPS POST ──┤
                                       ▼
                                 Channel bytes
                                       │
                                       ▼
                          Frame v1：一个 envelope stream
                                       │
                                       ▼
                          Envelope → Port → Packet
```

WSS 与 SSE+POST 只是不同 Carrier 实现；向 Frame 层提供相同的可靠、有序 Channel byte service。底层 message / SSE event boundary 不属于 Frame wire contract。

## 身份模型

- 一个 worker daemon 对应一个 instance；
- 一个 reverse instance 对应一份设备凭据，不持久化默认 workspace；
- device code 有较短有效期，只能消费一次；
- device token 是随机 bearer credential，Control 只保存其 SHA-256；
- device token 不接受 URL query string 传递；
- token 可以轮换或撤销；
- Worker 正常重连分配更高 positive generation；凭据替换存在下文所述的 admission 例外。

## 生命周期

reverse instance 是 `selfManaged`。worker 仍通过既有 `start`、`stop`、`status` 管理自己的 daemon 生命周期。注册完成后由目标机器启动 daemon；workspace 由后续请求显式提供。

```text
devshell-worker start --instance <name>
```

Control 不对 `selfManaged` instance 执行 `start` 或 `stop`。需要停机、重启或应用要求 worker rebuild 的配置时，由目标机器管理 worker 生命周期。

已安装原生用户服务时，使用统一入口管理服务：

```text
devshell-worker service install --instance <name>
devshell-worker service start --instance <name>
devshell-worker service stop --instance <name>
devshell-worker service status --instance <name>
devshell-worker service uninstall --instance <name>
```

Control 重启后，从既有凭据记录恢复注册状态；最近在线时间和断开原因由 Instance 的 Audit 数据库按凭据身份保存。恢复的是历史观测，设备仍需重新建立连接才可 Ready；未曾观测在线的设备不生成 lastSeenAt，异常退出时仅保留上次已持久化的观测。

Linux 使用 systemd 用户服务，macOS 使用 LaunchAgent，Windows 使用登录计划任务。`service start` 激活现有服务，不重新注册设备；`service stop` 停止当前监督进程及 daemon，保留服务定义、Instance 和设备凭据，不取消下一次登录时的自动启动。`service uninstall` 移除原生服务定义，不等同于 `retire`。服务启动不等待 Control Ready；连接状态仍由 Worker 的 Reverse 状态报告。Linux 无 lingering 时只提示启用方式，不自动修改系统配置。

永久清理远端本地实例时，由目标机器 owner 依次执行：

```text
devshell-worker stop --instance <name>
devshell-worker retire --instance <name>
```

`retire` 要求 daemon 已停止；它退役 Process Host runtime，并删除配置、Artifact 和日志。普通 stop 不等于 retire；删除 Control 上的 Reverse 注册也不会代替这些远端清理步骤。

Reverse 状态与 daemon 状态分开：

```text
enrollment    pending | enrolled | revoked
availability  offline | online
transport     wss | sse
generation    当前活动 Channel 的正整数（普通重连递增）
```

## Invite 首次接入

可在 Web 的 **Connect a device**、TUI（Instances 页按 `i` 打开 Reverse Invites）或 CLI 中创建、查看与撤销多设备邀请：

```bash
devshell instance invite list
devshell instance invite create [--label <text>] [--max-uses <n>] [--ttl <seconds>]
devshell instance invite revoke <inviteId>
```

复制对应平台的接入命令在目标机器执行：

```text
devshell-worker enroll --controller <publicBaseUrl> --invite <inviteCode>
```

Invite 的有效期与使用次数只限制新接入。成功设备使用独立 token 正常重连，不再消费邀请。首次请求发出前，Worker 持久化随机接入操作标识；同一 Control、Invite 和 `--instance` 的命令重试会恢复原接入，不再创建另一个已注册身份。Control 在持久化预约与 Instance 归属、签发凭据之后返回接入结果；本地 daemon 成功启动后提交预约。丢失响应不能视为取消或要求新 Invite。明确取消或过期后，Control 回收其所属的未提交资源；重试会明确提示是否需要开始新的接入。

- 如果提示结果不确定，重试原 `enroll` 命令。不要重复生成邀请或删除已保存凭据。
- 已注册设备的普通恢复使用 `devshell-worker start --instance <name>`，而不是重新注册。要在同一主机使用一个多次 Invite 接入不同 Worker，显式指定不同 `--instance`。
- `installed`、`enrolled`、`daemonRunning`、`transportConnected` 和 `controlReady` 分别反映安装、注册、进程、实际链路和应用握手；原 `connected`/`ok` 仍表示 Ready。
- 旧 Control 不支持首次请求的操作标识时，首次响应丢失后的幂等恢复无法保证；已收到的旧协议预约仍按其 commit/abort 结果处理。升级前已存在、缺乏持久归属信息的未提交 Instance 不按名称猜测并删除，应由管理员检查。

## 指定 Instance 的 device code 注册流程

1. CLI 请求 Control 的 `@control / connection / createCode`，消息为 `{ "instance": "<name>" }`，取得单次 device code；
2. Worker 向 `POST /reverse/v1/enroll` 提交 code 和平台元数据；
3. Control 原子消费 code，返回 instance、controller URL 和新 device token；重复使用、过期或已消费的 code 失败；
4. Worker 先准备当前二进制，安装到 `~/.devshell/workers/<target>/<sha256>/` 并更新 `~/.devshell/bin/devshell-worker`；
5. Worker 停止已有 daemon，退役该 instance 的 Process Host runtime，再保留原用户配置并更新 Reverse 凭据，以 `0600` 写入配置，启动 daemon。

**重新注册会终止已有持久 pane/task runtime**，不同于普通 Worker restart 的接续流程。用户配置、日志和 Artifact 按实现保留；本地安装失败会尝试恢复旧配置与先前运行状态，但不能据此承诺已经退役的 pane/task 恢复。

CLI 流程：

```text
devshell instance create
provider: reverse

devshell instance device-code <instance>
devshell instance rotate-token <instance>
devshell instance revoke-token <instance>

devshell-worker enroll --controller <publicBaseUrl> --device-code <code>

optional: 让 enrollment 和后续 Reverse transport 都走显式 proxy
devshell-worker enroll --controller <publicBaseUrl> --device-code <code> \
  --proxy socks5h://127.0.0.1:1080
```

`--proxy` 会持久化为 worker `config.toml` 的 `[reverse].proxyUrl`。注册的最后一步仍调用已有 `start --instance`，由 worker 负责 runtime socket、pid、日志、状态和停止流程。

## Control 入口地址迁移

可在 Web 的全局 Connections 页面打开 **Control address migration**、在 TUI（Instances 页按 `g` 打开 Reverse Migration）或使用 CLI 管理同一 Control 的新 URL 迁移（可选 SPKI SHA-256）：

```bash
devshell instance migration status
devshell instance migration start <controllerUrl> [--spki-sha256 <pin>]
devshell instance migration cancel [--migration-id <id>]
```

已有迁移时，新的启动请求会被拒绝，即使全部设备已经确认也不会覆盖原记录。先用 `status` 检查进度；需要结束当前指令时，执行 `cancel --migration-id <id>`，再发起下一次迁移。若当前 ID 已变，取消会失败，请重新核对。省略 ID 的 CLI 命令只取消本次调用开始时查到的迁移。Web 和 TUI 绑定确认框中显示的 ID。请同时升级 Control 和管理客户端：旧客户端未携带 ID 的取消请求会被拒绝；新客户端不会在旧 Control 上回退到无条件写入。

确认后向本次迁移创建时已经注册的 Reverse Worker 发布迁移指令。设备凭据、Instance 名称、本地 runtime 和 workspace 保持不变；这不是跨 Control 主机的状态迁移。

设备先验证新地址并等待候选 Channel Ready，再向旧入口确认迁移仍有效。新版 Worker 将新 URL 与成功回执原子写入同一配置，随后优先通过已持久化的新入口重试发送回执，必要时回退旧入口，Control 仅在收到成功回执后记录完成。验证或保存失败时保留原入口；普通重启不需要重新 enroll。未在线的目标设备重新连接旧入口时仍可取得持久迁移指令。管理页面显示确认完成、待确认及失败设备，后两者不是已迁移成功。取消迁移停止后续授权，不撤销已经授权并持久化的地址。

旧入口应保留到所有设备确认完成。若旧入口已完全不可达、设备未获得迁移指令，管理员需要通过本地可信途径调整 `config.toml` 中的 `reverse.controllerUrl`，保留原 `deviceToken` 和 Instance，不重新注册。如果已验证的新入口可达但旧入口的最终仲裁不可达，沿用原有迁移回退行为，不能承诺感知旧入口上未送达的取消指令。旧 Worker 不具有新版持久化回执队列，但既有协议会在新入口 Ready 后重发尚未完成的迁移指令；Worker 持久化切换后收到同地址指令时回送成功 ACK。未收到确认的设备仍显示待确认，不能将授权当成完成。

## Generation

worker 每次建立新的 Reverse Channel 前分配更高 generation。generation 持久化在 instance `state/reverse-generation`，并取 configured value、已持久化 value 与当前时间的单调上界，因此 daemon 重启或时钟回退不会回用旧 generation。

普通候选的 generation 必须高于当前**活动**连接；这不是 Control 持久化的历史最大值。经过认证的 credential replacement 可以绕过此比较。候选通过应用握手及 peer promotion 后才替换活动 Channel，随后关闭旧 Channel。

重新注册签发新 token 时，Control 暂时保留前一个 token，直到替代凭据成功激活才提交切换；不能把 code 消费成功写成旧连接立即失效。显式 token 轮换或撤销则会立即断开旧连接。预期候选失败应保留前驱可用性，当前 WSS watermark 偏差见下文。

generation 只标识物理 Reverse Channel 生命周期，不是 Frame stream sequence，也不提供 logical stream resume。

## WSS 传输

endpoint：

```text
GET /reverse/v1/connect
```

必需 header：

```text
Authorization: Bearer <device token>
X-Devshell-Instance: <instance name>
X-Devshell-Generation: <positive integer>
Sec-WebSocket-Protocol: devshell-worker-transport.v1, devshell-worker-transport.v2
```

没有 `control` / `bulk` lane header，也不按 RPC method 选择物理连接。

Worker 提供两个 subprotocol；Control 优先选择 `devshell-worker-transport.v2`。v2 的 Worker→Control binary record 为：

```text
"DSR2" (4 bytes) | session UUID (16 raw bytes) | seq (u64 big-endian) | Frame bytes
```

Control→Worker binary message 继续携带 Channel bytes，不添加这个 record header。v2 还包含 Control→Worker text 控制消息：

```text
DSR2:ready
DSR2:<session 的 32 位十六进制表示>:<seq 的十进制表示>
```

`ready` 在应用 activation 及凭据提交之后发送；HTTP 101 本身不表示可用。ACK 确认当前 session 已接受的连续 Worker→Control record；相同 session 的旧 seq 只确认、不重复投递，gap 被拒绝，新 session 必须从 1 开始。Worker 保留有界未确认队列，只有有效 ACK 才移除记录；ACK 不是 RPC 完成确认。

协商 v1 时 binary message 直接承载 Channel bytes，text 被拒绝；Worker 收到有效远端 Frame 后才标记 connected。两种 Carrier 模式都使用 Frame v1。Frame decoder 不依赖 WebSocket message boundary。

Frame role 固定为：

```text
Control = opener
Worker  = acceptor
```

这与 WSS 的 TCP/WebSocket 建连方向相反也没有冲突：Provider 建连方向与 Frame OPEN 权限是两件事。

## SSE + POST 回退

连续 WSS 建连失败达到阈值后，worker 使用 SSE 下行 + HTTPS POST 上行提供同一 Channel。

下行 endpoint：

```text
GET /reverse/v1/events
```

使用同样的 Authorization、instance 与 generation header（不发送 WebSocket subprotocol header）。SSE event：

```text
id: <downstream sequence>
event: frame
data: <Channel bytes 的 base64>
```

客户端可发送 `Last-Event-ID` 或 `X-Devshell-Downstream-Ack` 表示已看到的下行 sequence。该 sequence 只用于 SSE carrier delivery，不是 Frame sequence，也不能恢复 logical stream。

上行 endpoint：

```text
POST /reverse/v1/frames
```

请求体：

```json
{
    "generation": 4,
    "frames": [{ "seq": 18, "frame": "<base64 Channel bytes>" }]
}
```

响应返回已经接受的最高连续上行 sequence。重复 sequence 只确认，不重复投递；sequence gap 或非活动 generation 被拒绝。gateway 支持 batch，当前 worker uploader 每次发送一个 Channel chunk。

SSE 响应禁用代理转换/缓冲，并每 15 秒发送 comment heartbeat。worker 的 SSE HTTP client 使用 45 秒 read timeout，因此 heartbeat 同时保持长连接活跃。

同一 generation 只有一个活动 Reverse Channel；worker 不同时保持 WSS 与 SSE 两套逻辑连接。

## Frame、Envelope 与 daemon 桥接

```text
Reverse WSS / SSE+POST Channel
      │
      ▼
Frame：OPEN(envelope) / DATA / WINDOW / FIN / RESET
      │
      ▼
Protobuf Envelope：source(host, port) / dest(host, port) / packet
      │
      ▼
Rpc / Event / Stream
      ├─ core、tool、terminal RPC
      ├─ artifact：payload.read / receive.write Stream
      ├─ network：tcp Stream
      └─ process：exec Stream
```

Reverse connector 将整条字节连接桥接到 daemon transport endpoint，使用与受管 Worker 相同的 Endpoint dispatcher；RPC 没有独立特殊桥接路径，也不另外实现 Artifact/TCP/process。

## 断线、恢复与已知偏差

连接断开后，现有 Packet Stream 失败；Frame 不 replay DATA、不恢复 streamId。下一条连接创建新的 Frame/Envelope stream、WSS session 和序号，ReverseBridge 清理旧 pending/inflight Frame。SSE sequence 或 DSR2 ACK 的去重都不能解释成跨 generation 的业务执行 exactly-once。

未收到回复的 RPC 可能已经执行成功。当前 TS Rpc 返回 `rpc.resultUncertain`，`retryable: false`；未完成请求不会在新 generation 上无条件重放。调用者应先检查任务或业务状态，再决定是否发起新操作。持久 terminal 的业务 replay/cursor 与重连后重新 attach 是独立契约，不代表旧 transport Stream 恢复。

预期安全契约：验证失败或超时的候选应留下仍可工作的前驱，只有成功 promotion 才退休旧链路。

**历史 beta.1 缺陷（已纳入普通回归）**：失败的更高 generation 候选曾提前污染 `ReverseIngress` 的 reliable watermark，令仍显示 ready 的前驱 RPC 出现 `Stale reverse generation frame.`。目前候选需要完成应用握手和 peer promotion 才能替换活动链路。注意：真正的网络断线仍可能让已执行但未确认的 RPC 返回 `rpc.resultUncertain`。

可追踪回归入口为 [ReverseCandidateFailurePoisonsPreviousRound6.test.ts](../../packages/control/test/integration/ReverseCandidateFailurePoisonsPreviousRound6.test.ts)，配套 `ReverseNetworkRound6Fixture.ts`。测试使用 localhost TCP 验证失败候选后仍能继续前驱调用；受限 sandbox 可能因 EPERM 无法创建监听。它不能替代实际远端反向连接的发布验收。

## 当前默认参数

```text
device code 有效期                    10 分钟
SSE/POST HTTP connect timeout         15 秒
切换到 SSE 前的连续 WSS 失败阈值       3 次
WSS 重连退避                          1 秒指数增长到 30 秒
SSE fallback retry                    5 秒
SSE read timeout                      45 秒
SSE comment heartbeat                 15 秒
HTTPS POST timeout                    30 秒
注册/上行 JSON body 上限              1 MiB
WSS 未确认出站 Frame 队列上限          64 条
Control 候选 activation timeout        20 秒
```

这些是当前实现默认值，不属于 Frame wire-level 兼容性要求。

## Carrier 路由与 Proxy

Reverse 自己的出站路径属于 Carrier 层，不复用 `network / tcp` Packet Stream。

显式 `proxyUrl` 当前支持匿名：

```text
http://proxy:port
socks5://proxy:port
socks5h://proxy:port
```

不支持：

```text
https:// proxy
proxy URL userinfo / proxy authentication
```

同一个 `proxyUrl` 同时作用于 enrollment、WSS 与 SSE/POST：

```text
enrollment / SSE / HTTPS POST
    reqwest Proxy::all(proxyUrl)

WSS
    proxy TCP connect
      -> HTTP CONNECT 或 SOCKS5 CONNECT
      -> raw tunnel
      -> tungstenite client_tls(original wss URL)
      -> WebSocket / Frame
```

`socks5://` 在 Worker 本地解析目标 DNS，再把 IP 交给 proxy；`socks5h://` 把域名交给 proxy 解析。HTTP proxy 的 WSS 路径使用 CONNECT tunnel，因此原 controller hostname 仍由后续 TLS/WebSocket handshake 使用。

未配置 `proxyUrl` 时：

```text
WSS
    继续直接建立 TCP/TLS/WebSocket

enrollment / SSE / HTTPS POST
    reqwest 默认读取 HTTP_PROXY / HTTPS_PROXY / ALL_PROXY
```

reqwest 已启用 `socks` feature，所以这些环境变量也可以使用 SOCKS URL；但显式 `proxyUrl` 是 Reverse Carrier 自己的稳定配置入口，并会覆盖 reqwest 的 system proxy 自动发现。

其它路由规则保持不变：

- OS routing、Tailscale、WireGuard、透明代理等对两种 carrier 都透明；
- `proxyUrl` 只控制 Reverse Carrier 如何建立 Channel；
- proxy 信息不进入 Frame OPEN，也不进入 `network / tcp` open message；
- 若未来增加 proxy authentication 或 HTTPS proxy，应继续扩展 Reverse Carrier，而不是引入新的 Frame / Packet route 语义。

## 验收要求

以下是验收要求，不表示本次修订已运行或全部通过；尤其候选失败保留前驱的要求目前有上述 KNOWN red regression：

- WSS 鉴权与更高 generation 原子替换；
- real Reverse WebSocket 经显式 HTTP CONNECT `proxyUrl` 建立后继续完成完整 Frame/Envelope/Packet 流程；WSS 使用同一预连接 tunnel + `client_tls()` 路径；
- SSE+POST fallback 和 upstream sequence dedupe；
- real Rust reverse worker tool call；
- Control restart 后新 RPC 可用、旧 RPC uncertain 与 terminal 重新 attach；
- RPC 与多个 Packet Stream 共用一个 Channel；
- `network / tcp` 上真实 HTTP request/response；
- `process / exec` stdin/stdout；
- Artifact raw data plane；
- re-enroll 凭据 promotion、失败保留前驱实际 RPC 可用性及 Process Host runtime 退役；
- worker 退出后 instance 回到 offline。

## 错误码

```text
reverse.instanceNotReverse
reverse.deviceCodeExpired
reverse.deviceCodeInvalid
reverse.deviceCodeConsumed
reverse.deviceTokenInvalid
reverse.deviceTokenRevoked
reverse.connectionSuperseded
reverse.generationInvalid
reverse.frameInvalid
reverse.transportUnavailable
reverse.selfManagedLifecycle
reverse.selfManagedOffline
```
