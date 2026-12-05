# Secure peer routing: local delivery and performance record

## Scope

Functional baseline: `9fbf69f47` on `feat/unified-peer-routing` (following
`159f1b33b` and `3c2aa041b`). Control issues and renews signed data credentials;
physical peer grants authorize link establishment separately. Intermediate
nodes forward encrypted business envelopes. Revocation, expiry and trust-epoch
changes invalidate the affected logical operations without indiscriminately
closing shared links. A subsequent operation can use the Gateway when the direct
link is unavailable; an already pinned operation fails explicitly rather than
silently moving to another physical channel. TUI terminal attachments renew
while active and release the data credential on close.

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

### Envelope codec and authenticated HPKE

One iteration constructs a Stream DATA envelope, optionally seals it, encodes,
decodes and optionally opens it at a second endpoint. Warmup: 50 iterations.
Three measured rounds of 1,000 iterations at 64 B and 4 KiB, or 300 at 64 KiB;
median by round elapsed time. Payload throughput counts useful input bytes only.
The plain case is a codec microbenchmark, not a permitted cross-host plaintext
transport and not a measurement of the previous production implementation.

| Runtime | Payload | Plain us/envelope | HPKE us/envelope | Plain MiB/s | HPKE MiB/s |
| --- | ---: | ---: | ---: | ---: | ---: |
| Rust Release | 64 B | 0.594 | 219.084 | 102.77 | 0.279 |
| Rust Release | 4 KiB | 0.816 | 221.089 | 4784.34 | 17.67 |
| Rust Release | 64 KiB | 52.246 | 356.568 | 1196.27 | 175.28 |
| TypeScript | 64 B | 2.687 | 1006.255 | 22.72 | 0.061 |
| TypeScript | 4 KiB | 6.950 | 848.006 | 562.07 | 4.61 |
| TypeScript | 64 KiB | 82.914 | 993.067 | 753.79 | 62.94 |

Encoded lengths (TypeScript; Rust is equivalent except variable-length sequence
encoding in the first sample):

| Payload | Plain bytes | HPKE bytes | Additional bytes |
| --- | ---: | ---: | ---: |
| 64 B | 123 | 735 | 612 |
| 4 KiB | 4159 | 4772 | 613 |
| 64 KiB | 65603 | 66221 | 618 |

Per-envelope HPKE Auth has a substantial fixed public-key cost. With 64 KiB
payloads, its additional encoded bytes are about 0.94% of the plain encoded
length; for 64-byte messages the encoded length is about six times the plain
case. These figures do not include physical framing, DTLS, network latency or
parallel transfer capacity. Do not interpret them as end-to-end WAN throughput.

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
| Gateway | 64 B | 1.918 | 1.775 | 3.063 | 521.4 | 3632.57 |
| Direct | 64 B | 1.718 | 1.577 | 2.274 | 581.9 | 0 |
| Gateway | 4 KiB | 1.796 | 1.647 | 2.401 | 556.6 | 19762 |
| Direct | 4 KiB | 1.795 | 1.566 | 2.341 | 557.0 | 0 |

The direct route eliminated measured steady-state Control forwarding traffic.
Local RTT differences are small because endpoint cryptography dominates the
in-memory route cost. This is not a physical-network latency measurement and
does not establish a universal speedup. Production-path integration tests
separately exercise local UDP/DTLS, actual Worker PTY and Gateway routing.

## Local verification boundary

- Rust endpoint, RPC routing and direct terminal regression: 33 passed; the
  explicit performance test is ignored by ordinary test runs and passed when
  selected in release mode.
- TypeScript shared transport, Control peer coordinator and TUI WebRTC dialer:
  122 passed, with `TMPDIR=/tmp` to stay within Unix Socket path limits. The
  original temporary directory was too long; the affected test source was not
  changed to suppress the error.
- Production Control peer routing, unified Worker peer routing and real TUI
  direct terminal integration: 3 passed after building the current Worker.
- Production and test TypeScript type checks succeeded.

This is a locally validated delivery candidate for the changed transport scope,
not an assertion that all-platform CI, WAN benchmarks, or long-duration
production soak have completed. The remaining per-message HPKE cost is visible
in the recorded results. Replacing it with a session cipher would be a separate
protocol design, not an unmeasured change hidden in this delivery.
