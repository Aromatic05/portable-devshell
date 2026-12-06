# Secure peer routing: local delivery and performance record

## Scope

Functional baseline on `feat/unified-peer-routing` (building on `159f1b33b`,
`3c2aa041b`, `9fbf69f47`, and `4b867eb04`, upgraded to session-keyed AEAD).
Control issues and renews signed data credentials; physical peer grants
authorize link establishment separately. Intermediate nodes forward encrypted
business envelopes. Each grant establishes a bidirectional symmetric session
once (and on rekey after $2^{24}$ packets per direction) using RFC 9180 HPKE
Auth (`DHKEM(X25519, HKDF-SHA256)` + `HKDF-SHA256` + `AES-256-GCM`) and exports
directional `AES-256-GCM` traffic keys and base IVs via `Context.Export`
(RFC 9180 §5.3) with canonical big-endian length-prefixed binary AAD/info
contexts. A newly initiated session remains pending until the peer proves
receipt via an authenticated `SecureRecord` (either an application reply or an
immediate empty-envelope Session Ack emitted on opening `SecureInit`), preventing
`SecureInit` loss blackholes and `Record`-before-`Init` drops; failed transport
sends roll back unconfirmed `Init` state. Steady-state envelopes use compact
`SecureRecord` frames with explicit per-direction sequence numbers,
`base_iv XOR seq` nonces, a 1024-packet sliding replay window, and bounded
per-grant/global `Init` replay caches. Renewed leases propagate in-band on the
next encrypted record (with bounded retry until confirmed) without dropping
active streams.

Revocation, expiry and trust-epoch changes invalidate the affected logical
operations and tear down their session keys without indiscriminately closing
shared links. A subsequent operation can use the Gateway when the direct link is
unavailable; an already pinned operation fails explicitly rather than silently
moving to another physical channel. TUI terminal attachments renew while active
and release the data credential on close.

A Control restart establishes a new authority epoch, not a persistent signing
key. Worker trust initialization runs on authenticated management connections;
TUI accepts a new authority only with a new management connection. An isolated
peer cannot receive an immediate revocation notification: it remains subject to
its signed expiry. The ordinary data lease is ten minutes and the TUI refresh
interval is at most 30 seconds. These are lifecycle bounds, not WAN latency
promises. No dynamic routing, multipath load balancing or transparent migration
of arbitrary in-flight streams is introduced.

## Reproduction

Local x86_64 AMD Ryzen 9 7940HX, 32 logical CPUs; Node.js v24.21.0; rustc
1.97.1; optimized Rust release profile. Sequential measurements on one machine.
The benchmarks use synthetic, test-only identities and no production services.

```sh
cargo test -p devshell-worker --locked --release --bin devshell-worker -- secure_envelope_benchmark --ignored --nocapture --test-threads=1
TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx packages/shared/test/benchmark/SecurePeer.ts
TSX_TSCONFIG_PATH=tsconfig.test.json node --import tsx packages/shared/test/benchmark/SecureRoute.ts
```

### Envelope codec and session AES-256-GCM

The initial `Stream OPEN` establishes the bidirectional session via HPKE Auth
(`SecureInit`, excluded from the steady-state loop). Each measured iteration
constructs a `Stream DATA` envelope, optionally seals it into a `SecureRecord`,
encodes, decodes and optionally opens it at a second endpoint. Warmup: 50
iterations. Three measured rounds of 1,000 iterations at 64 B and 4 KiB, or 300
at 64 KiB; median by round elapsed time. Payload throughput counts useful input
bytes only. The plain case is a codec microbenchmark, not a permitted cross-host
plaintext transport and not a measurement of the previous production
implementation.

| Runtime | Payload | Plain us/envelope | Session us/envelope | Plain MiB/s | Session MiB/s |
| --- | ---: | ---: | ---: | ---: | ---: |
| Rust Release | 64 B | 0.489 | 2.120 | 124.73 | 28.80 |
| Rust Release | 4 KiB | 0.720 | 3.735 | 5427.73 | 1045.86 |
| Rust Release | 64 KiB | 53.126 | 91.742 | 1176.46 | 681.26 |
| TypeScript | 64 B | 7.013 | 54.784 | 8.70 | 1.11 |
| TypeScript | 4 KiB | 6.432 | 51.652 | 607.33 | 75.63 |
| TypeScript | 64 KiB | 55.740 | 154.560 | 1121.27 | 404.37 |

Encoded lengths (TypeScript and Rust match):

| Payload | Plain bytes | Previous HPKE bytes | Session bytes | Additional bytes vs plain |
| --- | ---: | ---: | ---: | ---: |
| 64 B | 123 | 735 | 216 | 93 |
| 4 KiB | 4159 | 4772 | 4253 | 94 |
| 64 KiB | 65603 | 66221 | 65703 | 100 |

Moving steady-state data envelopes from per-packet HPKE Auth to HPKE-derived
`AES-256-GCM` sessions reduced per-envelope wire overhead by ~519 bytes (~85%)
and improved steady-state envelope throughput by ~55–103x in Rust (64 B / 4 KiB)
and ~16–18x in TypeScript (64 B / 4 KiB). These figures do not include physical
framing, DTLS, network latency or parallel transfer capacity. Do not interpret
them as end-to-end WAN throughput.

### Secure Gateway versus secure direct route

The same signed credential and production Endpoint/Rpc implementation are used
on both routes. In-process asynchronous metered Channels replace physical
network adapters. Echo includes the application payload in the reply. Setup and
20 warmup RPCs are excluded. Three rounds of 300 sequential RPCs per size and
route; median round by elapsed time. Control bytes sum writes in both directions
on both Gateway-facing links, including framing/control messages within the
measured interval. Direct handshakes are excluded. Each reply verifies the
actual route and returned data; fallback is checked after physical revocation.

| Route | Request payload | Mean RTT ms | p50 RTT ms | p95 RTT ms | RPC/s | Control bytes/RPC |
| --- | ---: | ---: | ---: | ---: | ---: | ---: |
| Gateway | 64 B | 0.229 | 0.210 | 0.346 | 4361.2 | 1414 |
| Direct | 64 B | 0.168 | 0.150 | 0.260 | 5939.6 | 0 |
| Gateway | 4 KiB | 0.250 | 0.225 | 0.374 | 3997.1 | 17542 |
| Direct | 4 KiB | 0.192 | 0.164 | 0.268 | 5205.2 | 0 |

With session keys eliminating per-RPC asymmetric cryptography, local in-process
Direct RPC throughput increased from ~557–582 RPC/s to ~5,205–5,940 RPC/s (~9–10x),
Gateway RPC control forwarding bytes at 64 B dropped from 3,633 B/RPC to 1,414
B/RPC, and Direct eliminates steady-state Control forwarding traffic entirely.
This is not a physical-network latency measurement and does not establish a
universal speedup. Production-path integration tests separately exercise local
UDP/DTLS, actual Worker PTY and Gateway routing.

## Local verification boundary

- Rust endpoint, RPC routing, direct terminal and cross-language interop
  regression: 36 passed; the explicit performance test is ignored by ordinary
  test runs and passed when selected in release mode.
- TypeScript `@portable-devshell/shared` suite: 320 passed, plus Control peer
  coordinator, TUI WebRTC dialer, and production integration suites (20 passed,
  with `TMPDIR=/tmp` to stay within Unix Socket path limits).
- Production Control peer routing, unified Worker peer routing and real TUI
  direct terminal integration: 3 passed after building the current Worker.
- Production and test TypeScript type checks, ESLint on modified files, and
  `@portable-devshell/web` browser bundle build succeeded.
