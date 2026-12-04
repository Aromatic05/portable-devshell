# TUI ⟷ Worker 终端直连卸载（Direct PTY Offload）设计

本文档定义在 **Control 位于远端、TUI 与目标 Worker 处于同一局域网/校内网（或可 NAT 打洞）** 拓扑下的交互式终端直连卸载方案。该方案与 [Reverse Transport 直连与 WebRTC 设计](./reverse-direct-transport-design.md) 保持同一技术栈，直接复用 `devshell-worker webrtc-bridge`（`str0m` 纯 Rust sans-I/O，`Dial` / `Offer` / `Answer`），不引入虚拟网卡、不改路由表、不引入 Node native addon。

---

## 1. 架构原则与安全边界

1. **Control 保持权威控制面**：认证、终端生命周期（`open` / `list` / `kill`）、`generation` / `version` 一致性、`takeover` 权限仲裁与审计均由远端 Control 负责；TUI 绝不直接持有 Worker 的 `device_token` 或全量工具执行权。
2. **仅卸载 PTY 数据面**：直连 WebRTC DataChannel 严格绑定单个 `(instance, terminalId, generation)` 与当前 `takeover` 权限，仅承载标准 `TerminalAttachment` 帧（`seed` / `output` / `input` / `resize` / `control` / `ack` / `exit`）。
3. **基于 `seq` 的无丢字 Make-Before-Break 切链与回退**：
   - 打开终端时立即通过既有 Control `terminal.attach` 首帧秒开；
   - 后台并发发起直连建链，拿到直连流后按 `fromSeq = highestSeq + 1` 接续并去重（丢弃 `frame.seq <= highestSeq` 的重叠帧），随后关闭旧 Control 中继流；
   - 直连建链超时（默认 5s）或中途断连时，透明回退至 Control `terminal.attach({ fromSeq: highestSeq + 1 })`，保证零丢字、零卡死。

---

## 2. 信令与数据面流程

```text
TUI (本地, 10.10.30.50)              Control (远端, devshell.example.com)        Worker (本地, 10.10.20.100)
  │                                          │                                           │
  ├─ 1. terminal.attach (既有中继秒开) ──────►├─────────────── 既有 Reverse ─────────────►│
  │◄─ seed + output(seq=1..N) ───────────────┤                                           │
  │                                          │                                           │
  ├─ 2. 本地 webrtc-bridge Dial -> Offer SDP │                                           │
  ├─ 3. terminal.directOffer(id,gen,sdp) ───►├─ 校验权限/generation ─────────────────────►│
  │                                          │                      Worker webrtc-bridge │
  │◄─ 4. { sessionId, answerSdp } ───────────┼◄─ Answer SDP (含本地网卡/STUN候选) ────────┤
  │                                          │                                           │
  ╞════════════ 5. 本地 LAN/校内 UDP ICE + DTLS + SCTP DataChannel (1–3ms) ══════════════╡
  │   (校验首帧到达后关闭中继 attach，后续 input/resize/output 直连，断线按 fromSeq 回退)    │
```

---

## 3. 分阶段实施

1. **阶段 A（本分支 `packages/tui`）**：实现 `TuiDirectTerminalClient` 与 `TuiDirectTerminalAttachment`（位于 `packages/tui/src/terminal/control/Direct.ts`），完成秒开中继、Make-Before-Break 直连热切、`seq` 去重、5s 建连超时及断线无损回退，并补齐完整单元测试。
2. **阶段 B（合入主干 `webrtc_bridge.rs` 后接入）**：
   - Control 与 Worker `terminal` port 暴露 `terminal.directOffer` / `terminal.directClose` RPC，复用 `devshell-worker webrtc-bridge` 的 `Offer` / `Dial` / `Answer`；
   - 将 TUI 侧 `TuiControlTerminalPtyFactory` 默认包装为 `TuiDirectTerminalClient` 并在终端状态栏展示 `[Direct]` / `[Relay]`。
