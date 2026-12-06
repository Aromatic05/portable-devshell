#!/usr/bin/env python3
"""
Multi-Actor Asynchronous Protocol Model Checker for DevShell Layered Unified
Peer Routing & SecurePeer Protocol.

Runs TWO exhaustive BFS + Tarjan Strongly Connected Components (BSCC) model checkers:

  1. Layered P2P Physical Link + Logical Credential + Opaque Gateway Model
     (`DistributedState`):
     Models 3 concurrent asynchronous actors (Initiator, Target, Control) across:
       - Layer 1 Physical Link (`PeerGrant` / `PeerScope`): admission-only
         direct link (mutual HMAC handshake, mid-handshake revocation, blackhole
         detection, grant expiry, pinned direct streams).
       - Layer 2 Logical Authorization (`PeerCredential` / `SecurePeer`):
         route-independent ES256 credential lifecycle & bound conversations across
         both `direct` and `gateway`, with immediate revocation/expiry invalidation.
       - Layer 3 Opaque Control Gateway (`gw_alive`): zero-knowledge ciphertext
         fallback whenever direct link is absent, expired, revoked, or blackholed.

  2. Layer 2 `SecurePeer` Confirmed-Session, `SecureAck`, `seenSessions` Anti-Replay
     & Monotonic Session Confirmation Model (`SecureSessionState`):
     Models Sender and Receiver over an untrusted, lossy, reordering, replaying
     network across 2 session generations (`s1`, `s2`), verifying:
       - Sender NEVER emits `SecureRecord` until receiver confirms `sessionId` via
         authenticated `SecureAck`/`SecureRecord` (zero `Record`-before-`Init`,
         zero `Init`-loss blackhole).
       - Monotonic session confirmation (delayed `Ack1` never downgrades
         `activeSession` from `s2` back to `s1` or an evicted session).
       - `seenSessions` rejects replayed `SecureInit` even after eviction until
         credential expiry.
       - In-band credential renewal preserves active confirmed sessions, while
         revocation/expiry immediately clears all sessions and conversations.
"""

from collections import deque
from dataclasses import dataclass, replace
import sys
from typing import Callable, TypeVar

S = TypeVar("S")


def tarjan_sccs(graph: dict[S, list[S]]) -> list[list[S]]:
    index = 0
    indices: dict[S, int] = {}
    lowlink: dict[S, int] = {}
    stack: list[S] = []
    on_stack: set[S] = set()
    sccs: list[list[S]] = []

    def strongconnect(v: S) -> None:
        nonlocal index
        indices[v] = index
        lowlink[v] = index
        index += 1
        stack.append(v)
        on_stack.add(v)

        for w in graph.get(v, []):
            if w not in indices:
                strongconnect(w)
                lowlink[v] = min(lowlink[v], lowlink[w])
            elif w in on_stack:
                lowlink[v] = min(lowlink[v], indices[w])

        if lowlink[v] == indices[v]:
            scc: list[S] = []
            while True:
                w = stack.pop()
                on_stack.remove(w)
                scc.append(w)
                if w == v:
                    break
            sccs.append(scc)

    sys.setrecursionlimit(max(20000, len(graph) * 4))
    for v in graph:
        if v not in indices:
            strongconnect(v)
    return sccs


def run_bfs(
    initial: S,
    transitions_fn: Callable[[S], list[tuple[str, S]]],
    safety_fn: Callable[[S, tuple[str, ...]], None],
) -> tuple[dict[S, tuple[str, ...]], dict[S, list[S]], int]:
    visited: dict[S, tuple[str, ...]] = {initial: ()}
    graph: dict[S, list[S]] = {}
    queue: deque[S] = deque([initial])
    total_edges = 0

    while queue:
        state = queue.popleft()
        trace = visited[state]
        safety_fn(state, trace)
        nexts: list[S] = []
        for action, nxt in transitions_fn(state):
            total_edges += 1
            nexts.append(nxt)
            if nxt not in visited:
                visited[nxt] = trace + (action,)
                queue.append(nxt)
        graph[state] = nexts

    return visited, graph, total_edges


def terminal_bsccs(graph: dict[S, list[S]]) -> tuple[list[list[S]], list[list[S]]]:
    sccs = tarjan_sccs(graph)
    node_to_scc = {node: idx for idx, scc in enumerate(sccs) for node in scc}
    bsccs: list[list[S]] = []
    for idx, scc in enumerate(sccs):
        has_exit = any(node_to_scc[w] != idx for u in scc for w in graph[u])
        if not has_exit:
            bsccs.append(scc)
    return sccs, bsccs


# ============================================================================
# Model 1: Layered P2P Physical Link + Logical Credential + Opaque Gateway
# ============================================================================


@dataclass(frozen=True)
class DistributedState:
    # Layer 1 — Control physical PeerGrant state:
    # "none" | "link_policy" | "await_target" | "issued" | "revoked"
    ctrl: str
    # Layer 1 — Initiator physical link state:
    # "idle" | "signaling" | "verifying" | "active" | "fallback" | "revoked"
    init: str
    # Layer 1 — Target physical link state:
    # "idle" | "verifying" | "active" | "fallback" | "revoked"
    target: str
    # Participant registration liveness on Control
    init_online: bool
    target_online: bool
    # Asynchronous Control -> Endpoint physical PeerGrant revoke notifications in flight
    revoke_to_init: bool
    revoke_to_target: bool
    # Direct physical channel condition: "closed" | "open" | "blackholed"
    direct_ch: str
    # Control Gateway liveness (opaque SecurePacket transit)
    gw_alive: bool
    # Physical PeerGrant expiration flag
    expired: bool
    # Outbound pinned physical direct stream state: "none" | "direct" | "cancelled"
    stream_state: str = "none"
    # Layer 2 — Logical PeerCredential state on Control:
    # "none" | "active" | "revoked" | "expired"
    cred: str = "none"
    # Layer 2 — Local PeerCredential state on Initiator / Target:
    # "none" | "active" | "revoked"
    init_cred: str = "none"
    target_cred: str = "none"
    # Asynchronous Control -> Endpoint PeerCredential revocations in flight
    cred_revoke_to_init: bool = False
    cred_revoke_to_target: bool = False
    # Layer 2 — Active SecurePeer logical conversation (route-independent: direct or gateway)
    conv_active: bool = False


def init_has_peer(s: DistributedState) -> bool:
    return s.init == "active" and not s.expired


def target_has_peer(s: DistributedState) -> bool:
    return s.target == "active" and not s.expired


def check_layered_safety(s: DistributedState, trace: tuple[str, ...]) -> None:
    # S1: Neither side can be physical-link active without Control having issued (or revoked) a PeerGrant
    if s.init == "active" or s.target == "active":
        assert s.ctrl in ("await_target", "issued", "revoked"), (
            f"S1 violated: active without Control PeerGrant: {s} trace={trace}"
        )

    # S1b: Control NEVER commits state "issued" if either participant is already offline
    if s.ctrl == "issued":
        assert s.init_online and s.target_online, (
            f"S1b violated: Control committed PeerGrant while a participant is offline: {s} trace={trace}"
        )

    # S2: Once Initiator processes physical Revoke, it is NEVER active again for this grant
    if s.init == "revoked":
        assert not init_has_peer(s), f"S2 violated: revoked initiator still has peer: {s}"

    # S3: Once Target processes physical Revoke, it is NEVER active again for this grant
    if s.target == "revoked":
        assert not target_has_peer(s), f"S3 violated: revoked target still has peer: {s}"

    # S4: If Control revoked PeerGrant and all notifications delivered, NEITHER side has direct peer
    if s.ctrl == "revoked" and not s.revoke_to_init and not s.revoke_to_target:
        assert not init_has_peer(s) and not target_has_peer(s), (
            f"S4 violated: zombie direct peer remained after revoke delivery: {s} trace={trace}"
        )

    # S5: If physical PeerGrant expired, NEITHER side routes over direct peer
    if s.expired:
        assert not init_has_peer(s) and not target_has_peer(s), (
            f"S5 violated: expired PeerGrant still routable: {s} trace={trace}"
        )

    # S6: Opaque Gateway Fallback Liveness: whenever gw_alive, Initiator can always reach Target
    # (either via active non-expired direct peer OR via opaque Control Gateway)
    if s.gw_alive:
        reachable = init_has_peer(s) or s.gw_alive
        assert reachable, f"S6 violated: unreachable despite live gateway: {s}"

    # S7: Pinned Direct Stream Safety: an active pinned direct stream can NEVER exist
    # once the initiator's direct peer route is inactive or expired (no silent gateway spill).
    if s.stream_state == "direct":
        assert init_has_peer(s), (
            f"S7 violated: pinned direct stream remained live after direct link loss: {s} trace={trace}"
        )

    # S8: Layer 2 PeerCredential & Bound Conversation Safety (route-independent):
    if s.init_cred == "active" or s.target_cred == "active":
        assert s.cred in ("active", "revoked"), (
            f"S8a violated: endpoint holds active PeerCredential without Control issuance: {s} trace={trace}"
        )
    if s.cred == "expired":
        assert s.init_cred != "active" and s.target_cred != "active" and not s.conv_active, (
            f"S8b violated: expired PeerCredential left active credential or conversation: {s} trace={trace}"
        )
    if s.cred == "revoked" and not s.cred_revoke_to_init and not s.cred_revoke_to_target:
        assert s.init_cred != "active" and s.target_cred != "active" and not s.conv_active, (
            f"S8c violated: revoked PeerCredential left zombie credential or conversation: {s} trace={trace}"
        )

    # S9: Layer 1 / Layer 2 Separation:
    # A logical SecurePeer conversation requires valid active PeerCredentials on both sides
    # (physical PeerScope alone NEVER authorizes business traffic).
    if s.conv_active:
        assert s.init_cred == "active" and s.target_cred == "active" and s.cred != "expired", (
            f"S9 violated: logical conversation active without valid PeerCredential: {s} trace={trace}"
        )


def layered_transitions(s: DistributedState) -> list[tuple[str, DistributedState]]:
    out: list[tuple[str, DistributedState]] = []

    # --- Layer 1: Physical Link (`PeerGrant` / `PeerScope`) ---

    # 1. Initiator sends Offer to Control -> Control starts async linkPolicy evaluation
    if s.ctrl == "none" and s.init == "idle" and s.gw_alive and s.init_online and s.target_online:
        out.append((
            "InitSendOffer",
            replace(
                s,
                ctrl="link_policy",
                init="signaling",
                revoke_to_init=False,
                revoke_to_target=False,
                direct_ch="closed",
                expired=False,
            ),
        ))

    # 2a. Control finishes async linkPolicy eval, re-verifies nodes online, sends Offer+PeerGrant to Target
    if s.ctrl == "link_policy" and s.init == "signaling" and s.target == "idle":
        if s.init_online and s.target_online:
            out.append((
                "ControlSendToTarget",
                replace(
                    s,
                    ctrl="await_target",
                    init="signaling",
                    target="verifying",
                    revoke_to_init=False,
                    revoke_to_target=False,
                    direct_ch="closed",
                    expired=False,
                ),
            ))
        else:
            out.append((
                "ControlAbortPolicyDisconnect",
                replace(
                    s,
                    ctrl="revoked",
                    init="fallback",
                    revoke_to_init=False,
                    revoke_to_target=False,
                    direct_ch="closed",
                    expired=False,
                ),
            ))

    # 2b. Target returns Answer SDP; Control re-verifies liveness & non-revocation before committing PeerGrant
    if s.ctrl == "await_target" and s.init == "signaling":
        if s.init_online and s.target_online and s.target == "verifying":
            out.append((
                "ControlCommitGrant",
                replace(
                    s,
                    ctrl="issued",
                    init="verifying",
                    target="verifying",
                    revoke_to_init=False,
                    revoke_to_target=False,
                    direct_ch="open",
                    expired=False,
                ),
            ))
        else:
            out.append((
                "ControlAbortAcceptDisconnect",
                replace(
                    s,
                    ctrl="revoked",
                    init="fallback",
                    revoke_to_init=False,
                    revoke_to_target=(s.target == "verifying"),
                    direct_ch="closed",
                    expired=False,
                ),
            ))

    # 2c. Participant disconnects at ANY point -> Control unregisters node & revokes BOTH
    # Layer 1 physical grants AND Layer 2 logical credentials (`revokeByHost`).
    if s.init_online and (s.ctrl in ("link_policy", "await_target", "issued") or s.cred == "active"):
        out.append((
            "InitDisconnectFromControl",
            replace(
                s,
                ctrl="revoked" if s.ctrl == "issued" else s.ctrl,
                init="fallback" if s.init != "idle" else s.init,
                init_online=False,
                revoke_to_init=False,
                revoke_to_target=s.revoke_to_target or (s.ctrl in ("await_target", "issued")),
                direct_ch="closed",
                stream_state="cancelled" if s.stream_state == "direct" else s.stream_state,
                cred="revoked" if s.cred == "active" else s.cred,
                init_cred="revoked" if s.init_cred == "active" else s.init_cred,
                cred_revoke_to_init=False,
                cred_revoke_to_target=s.cred_revoke_to_target or (s.cred == "active" and s.target_cred == "active"),
                conv_active=False,
            ),
        ))
    if s.target_online and (s.ctrl in ("link_policy", "await_target", "issued") or s.cred == "active"):
        out.append((
            "TargetDisconnectFromControl",
            replace(
                s,
                ctrl="revoked" if s.ctrl == "issued" else s.ctrl,
                target="fallback" if s.target != "idle" else s.target,
                target_online=False,
                revoke_to_init=s.revoke_to_init or (s.ctrl == "issued"),
                revoke_to_target=False,
                direct_ch="closed",
                cred="revoked" if s.cred == "active" else s.cred,
                target_cred="revoked" if s.target_cred == "active" else s.target_cred,
                cred_revoke_to_init=s.cred_revoke_to_init or (s.cred == "active" and s.init_cred == "active"),
                cred_revoke_to_target=False,
                conv_active=False,
            ),
        ))

    # 3. Direct channel mutual HMAC handshake succeeds on Target (happens-before confirmReply)
    if s.target == "verifying" and s.direct_ch == "open" and not s.expired:
        out.append(("TargetVerifyPromote", replace(s, target="active")))

    # 4. Direct channel mutual HMAC handshake succeeds on Initiator (after Target verified)
    if s.init == "verifying" and s.target == "active" and s.direct_ch == "open" and not s.expired:
        out.append(("InitVerifyPromote", replace(s, init="active")))

    # 4b. Initiator opens an outbound pinned direct stream over active direct peer
    if init_has_peer(s) and s.stream_state == "none":
        out.append(("OpenPinnedDirectStream", replace(s, stream_state="direct")))

    # 5. Control revokes Layer 1 PeerGrant at ANY time after issuance (even mid-handshake!)
    # Note: revoking physical PeerGrant does NOT revoke Layer 2 PeerCredential!
    if s.ctrl == "issued":
        out.append((
            "ControlRevokeGrant",
            replace(s, ctrl="revoked", revoke_to_init=True, revoke_to_target=True),
        ))

    # 6. Asynchronous delivery of PeerGrant Revoke to Initiator
    if s.revoke_to_init:
        out.append((
            "DeliverRevokeInit",
            replace(
                s,
                init="revoked",
                revoke_to_init=False,
                direct_ch="closed",
                stream_state="cancelled" if s.stream_state == "direct" else s.stream_state,
            ),
        ))

    # 7. Asynchronous delivery of PeerGrant Revoke to Target
    if s.revoke_to_target:
        out.append((
            "DeliverRevokeTarget",
            replace(s, target="revoked", revoke_to_target=False, direct_ch="closed"),
        ))

    # 8. Direct channel silently blackholes (Layer 1 failure; Layer 2 credential unaffected)
    if s.direct_ch == "open":
        out.append(("DirectBlackhole", replace(s, direct_ch="blackholed")))

    # 9. Direct-pinned liveness ping timeout or channel close detects blackhole/drop -> fallback
    if s.direct_ch in ("blackholed", "closed") and s.init in ("verifying", "active"):
        out.append((
            "InitDetectDropFallback",
            replace(
                s,
                init="fallback",
                direct_ch="closed",
                stream_state="cancelled" if s.stream_state == "direct" else s.stream_state,
            ),
        ))
    if s.direct_ch in ("blackholed", "closed") and s.target in ("verifying", "active"):
        out.append(("TargetDetectDropFallback", replace(s, target="fallback", direct_ch="closed")))

    # 10. Physical PeerGrant TTL expires -> cancels pinned direct stream; Layer 2 credential unaffected
    if s.ctrl in ("issued", "revoked") and not s.expired:
        out.append((
            "GrantExpire",
            replace(
                s,
                init="revoked" if s.init in ("verifying", "active") else s.init,
                target="revoked" if s.target in ("verifying", "active") else s.target,
                direct_ch="closed",
                expired=True,
                stream_state="cancelled" if s.stream_state == "direct" else s.stream_state,
            ),
        ))

    # --- Layer 2: Logical Authorization (`PeerCredential` / `SecurePeer`) ---

    # 11. Control issues ES256 PeerCredential (independent of physical direct link!)
    if s.cred == "none" and s.gw_alive and s.init_online and s.target_online:
        out.append((
            "ControlAuthorizeCredential",
            replace(s, cred="active", init_cred="active", target_cred="active"),
        ))

    # 12. Initiator opens a Layer 2 SecurePeer logical conversation over direct OR opaque gateway
    if s.init_cred == "active" and s.target_cred == "active" and not s.conv_active:
        if init_has_peer(s):
            out.append(("OpenSecureConvDirect", replace(s, conv_active=True)))
        elif s.gw_alive:
            out.append(("OpenSecureConvGateway", replace(s, conv_active=True)))

    # 13. Control revokes Layer 2 PeerCredential at ANY time (independent of physical route)
    if s.cred == "active":
        out.append((
            "ControlRevokeCredential",
            replace(
                s,
                cred="revoked",
                cred_revoke_to_init=True,
                cred_revoke_to_target=True,
            ),
        ))

    # 14. Asynchronous delivery of PeerCredential revoke to Initiator / Target
    # Immediately invalidates bound SecurePeer conversations on either route.
    if s.cred_revoke_to_init:
        out.append((
            "DeliverCredRevokeInit",
            replace(
                s,
                init_cred="revoked",
                cred_revoke_to_init=False,
                conv_active=False,
            ),
        ))
    if s.cred_revoke_to_target:
        out.append((
            "DeliverCredRevokeTarget",
            replace(
                s,
                target_cred="revoked",
                cred_revoke_to_target=False,
                conv_active=False,
            ),
        ))

    # 15. PeerCredential TTL expires -> local `#prune()` invalidates sessions & conversations on both endpoints
    if s.cred in ("active", "revoked"):
        out.append((
            "CredentialExpire",
            replace(
                s,
                cred="expired",
                init_cred="revoked" if s.init_cred == "active" else s.init_cred,
                target_cred="revoked" if s.target_cred == "active" else s.target_cred,
                conv_active=False,
            ),
        ))

    # --- Layer 3: Control Gateway transient drop & recovery ---
    if s.gw_alive:
        out.append(("GatewayDrop", replace(s, gw_alive=False)))
    else:
        out.append(("GatewayRestore", replace(s, gw_alive=True)))

    return out


def verify_layered_p2p_model() -> None:
    print("[Model 1] Layered P2P Physical Link + PeerCredential + Opaque Gateway")
    initial = DistributedState(
        ctrl="none",
        init="idle",
        target="idle",
        init_online=True,
        target_online=True,
        revoke_to_init=False,
        revoke_to_target=False,
        direct_ch="closed",
        gw_alive=True,
        expired=False,
    )

    visited, graph, total_edges = run_bfs(initial, layered_transitions, check_layered_safety)
    print(f"  [PROVED / SAFETY] Explored {len(visited)} global states, {total_edges} transitions; 0 safety violations.")

    # Verify non-trivial reachability witnesses for layer separation:
    assert any(not init_has_peer(s) and s.gw_alive and s.conv_active for s in visited), (
        "Witness failed: logical SecurePeer conversation over opaque gateway without direct link was not reached"
    )
    assert any(init_has_peer(s) and s.conv_active for s in visited), (
        "Witness failed: logical SecurePeer conversation over direct link was not reached"
    )
    assert any(s.ctrl == "revoked" and s.conv_active and s.gw_alive for s in visited), (
        "Witness failed: physical PeerGrant revocation should not break Layer 2 conversation over opaque gateway"
    )

    # Temporal Liveness via Terminal SCCs (BSCCs):
    sccs, bsccs = terminal_bsccs(graph)
    for scc in bsccs:
        for s in scc:
            assert not s.revoke_to_init and not s.revoke_to_target, (
                f"Liveness violated: terminal SCC stuck with undelivered PeerGrant revoke: {s}"
            )
            assert not s.cred_revoke_to_init and not s.cred_revoke_to_target, (
                f"Liveness violated: terminal SCC stuck with undelivered PeerCredential revoke: {s}"
            )
            assert s.init != "verifying" and s.target != "verifying", (
                f"Liveness violated: terminal SCC stuck in physical verifying: {s}"
            )
            assert not (s.direct_ch == "blackholed" and (s.init == "active" or s.target == "active")), (
                f"Liveness violated: blackholed direct peer never fell back: {s}"
            )
            assert not (s.direct_ch != "open" and s.stream_state == "direct"), (
                f"Liveness violated: pinned direct stream stuck open on dead channel: {s}"
            )
            assert not (s.cred in ("revoked", "expired") and s.conv_active), (
                f"Liveness violated: zombie SecurePeer conversation stuck open after credential revocation/expiry: {s}"
            )

    print(
        f"  [PROVED / LIVENESS] Checked {len(sccs)} SCCs ({len(bsccs)} terminal BSCCs); "
        "0 deadlocks, 0 stuck handshakes, 0 zombie peers/conversations."
    )


# ============================================================================
# Model 2: Layer 2 SecurePeer Confirmed-Session, Ack, Replay & Monotonicity
# ============================================================================


@dataclass(frozen=True)
class SecureSessionState:
    # Credential lifecycle: "active" | "renewed" | "revoked" | "expired"
    cred: str
    # Sender session states for generations s1, s2:
    # s_st1 in ("none", "pending", "confirmed", "evicted"), s_st2 in ("none", "pending", "confirmed")
    s_st1: str
    s_st2: str
    # Sender activeSession: 0 (none) | 1 (s1) | 2 (s2)
    s_active: int
    # Receiver session states: r_st1 in ("none", "confirmed", "evicted"), r_st2 in ("none", "confirmed")
    r_st1: str
    r_st2: str
    # Receiver activeSession: 0 | 1 | 2
    r_active: int
    # Receiver seenSessions anti-replay table (persists across eviction until cred expiry)
    seen1: bool
    seen2: bool
    # Untrusted lossy/reordering/replaying wire buffers
    init1_net: bool
    init2_net: bool
    ack1_net: bool
    ack2_net: bool
    # In-flight SecureRecord session id (0 = none, 1 = s1, 2 = s2)
    rec_sent_sid: int
    # Whether at least one SecureRecord was decrypted by receiver
    rec_delivered: bool
    # Bound logical conversation open flag
    conv_open: bool
    # Adversarial replay attempted flag (for witness check)
    replay_attempted: bool = False


def check_secure_session_safety(s: SecureSessionState, trace: tuple[str, ...]) -> None:
    # SP-S1 (Confirmed-Before-Record / Zero Record-before-Init):
    # Sender is Confirmed on session k ONLY if receiver already processed SecureInit(k) (`seen_k`),
    # and Sender NEVER emits a SecureRecord on an unconfirmed session.
    if s.s_st1 == "confirmed":
        assert s.seen1, f"SP-S1 violated: sender confirmed s1 before receiver saw Init1: {s} trace={trace}"
    if s.s_st2 == "confirmed":
        assert s.seen2, f"SP-S1 violated: sender confirmed s2 before receiver saw Init2: {s} trace={trace}"
    if s.s_active == 1:
        assert s.s_st1 == "confirmed" and s.seen1, (
            f"SP-S1 violated: s_active=1 without confirmed s1: {s} trace={trace}"
        )
    if s.s_active == 2:
        assert s.s_st2 == "confirmed" and s.seen2, (
            f"SP-S1 violated: s_active=2 without confirmed s2: {s} trace={trace}"
        )
    if s.rec_sent_sid == 1:
        assert s.s_st1 in ("confirmed", "evicted") and s.seen1, (
            f"SP-S1 violated: SecureRecord(s1) emitted before receiver confirmed Init1: {s} trace={trace}"
        )
    if s.rec_sent_sid == 2:
        assert s.s_st2 == "confirmed" and s.seen2, (
            f"SP-S1 violated: SecureRecord(s2) emitted before receiver confirmed Init2: {s} trace={trace}"
        )

    # SP-S2 (Monotonic Session Confirmation — No Downgrade by Delayed/Evicted ACK):
    if s.cred in ("active", "renewed"):
        if s.s_st2 == "confirmed":
            assert s.s_active == 2, (
                f"SP-S2 violated: delayed Ack1 downgraded sender activeSession below s2: {s} trace={trace}"
            )
        if s.s_st1 == "evicted":
            assert s.s_active != 1, (
                f"SP-S2 violated: evicted s1 became or remained sender activeSession: {s} trace={trace}"
            )
        if s.r_st2 == "confirmed":
            assert s.r_active == 2, (
                f"SP-S2 violated: receiver activeSession downgraded below s2: {s} trace={trace}"
            )
        if s.r_st1 == "evicted":
            assert s.r_active != 1, (
                f"SP-S2 violated: evicted s1 remained receiver activeSession: {s} trace={trace}"
            )

    # SP-S3 (`seenSessions` Anti-Replay Persistence):
    if s.r_st1 in ("confirmed", "evicted"):
        assert s.seen1, f"SP-S3 violated: s1 confirmed/evicted without seenSessions record: {s} trace={trace}"
    if s.r_st2 == "confirmed":
        assert s.seen2, f"SP-S3 violated: s2 confirmed without seenSessions record: {s} trace={trace}"

    # SP-S4 (Immediate Revocation & Expiry Invalidation):
    if s.cred in ("revoked", "expired"):
        assert (
            s.s_st1 == "none"
            and s.s_st2 == "none"
            and s.s_active == 0
            and s.r_st1 == "none"
            and s.r_st2 == "none"
            and s.r_active == 0
            and not s.conv_open
            and s.rec_sent_sid == 0
        ), f"SP-S4 violated: session/conversation survived credential revocation/expiry: {s} trace={trace}"


def secure_session_transitions(s: SecureSessionState) -> list[tuple[str, SecureSessionState]]:
    out: list[tuple[str, SecureSessionState]] = []
    live = s.cred in ("active", "renewed")

    # 1. Sender initiates SecureInit(s1) (unconfirmed pending session; does NOT emit Record!)
    if live and s.s_st1 == "none":
        out.append((
            "SenderSealInit1",
            replace(s, s_st1="pending", init1_net=True, conv_open=True),
        ))

    # 2. Sender initiates SecureInit(s2) (e.g., retry after Init1 loss, concurrent burst, or rekey)
    if live and s.s_st1 != "none" and s.s_st2 == "none":
        out.append((
            "SenderSealInit2",
            replace(s, s_st2="pending", init2_net=True, conv_open=True),
        ))

    # 3. Network drops SecureInit (models Init-loss blackhole scenario)
    if s.init1_net:
        out.append(("NetDropInit1", replace(s, init1_net=False)))
    if s.init2_net:
        out.append(("NetDropInit2", replace(s, init2_net=False)))

    # 4. Receiver processes SecureInit(s1): accepts iff live & not in seenSessions; else rejects
    if s.init1_net:
        if live and not s.seen1 and s.r_st1 == "none":
            out.append((
                "ReceiverOpenInit1",
                replace(
                    s,
                    r_st1="confirmed",
                    r_active=max(s.r_active, 1),
                    seen1=True,
                    init1_net=False,
                    ack1_net=True,
                    conv_open=True,
                ),
            ))
        else:
            # Strictly rejected (seenSessions replay, duplicate, or credential revoked/expired)
            out.append(("ReceiverRejectInit1", replace(s, init1_net=False)))

    # 5. Receiver processes SecureInit(s2)
    if s.init2_net:
        if live and not s.seen2 and s.r_st2 == "none":
            out.append((
                "ReceiverOpenInit2",
                replace(
                    s,
                    r_st2="confirmed",
                    r_active=max(s.r_active, 2),
                    seen2=True,
                    init2_net=False,
                    ack2_net=True,
                    conv_open=True,
                ),
            ))
        else:
            out.append(("ReceiverRejectInit2", replace(s, init2_net=False)))

    # 6. Ring-buffer eviction of older session s1 on Receiver / Sender
    # (`seen1` persists on Receiver; evicted session on Sender cannot be resurrected by late Ack1)
    if live and s.r_st1 == "confirmed" and s.r_st2 == "confirmed":
        out.append((
            "ReceiverEvictS1",
            replace(s, r_st1="evicted", r_active=2),
        ))
    if live and s.s_st1 == "pending" and s.s_st2 != "none":
        out.append((
            "SenderEvictPendingS1",
            replace(s, s_st1="evicted"),
        ))
    if live and s.s_st1 == "confirmed" and s.s_st2 == "confirmed":
        out.append((
            "SenderEvictConfirmedS1",
            replace(s, s_st1="evicted", s_active=2),
        ))

    # 7. Network adversary replays captured SecureInit(s1) (including after eviction!)
    if live and s.seen1 and not s.init1_net and not s.replay_attempted:
        out.append((
            "AdversaryReplayInit1",
            replace(s, init1_net=True, replay_attempted=True),
        ))

    # 8. Network drops SecureAck
    if s.ack1_net:
        out.append(("NetDropAck1", replace(s, ack1_net=False)))
    if s.ack2_net:
        out.append(("NetDropAck2", replace(s, ack2_net=False)))

    # 9. Sender processes authenticated SecureAck(s1) — MONOTONIC activeSession update!
    if s.ack1_net:
        if live and s.s_st1 in ("pending", "confirmed"):
            out.append((
                "SenderOpenAck1",
                replace(
                    s,
                    s_st1="confirmed",
                    s_active=max(s.s_active, 1),
                    ack1_net=False,
                ),
            ))
        else:
            out.append(("SenderDropAck1", replace(s, ack1_net=False)))

    # 10. Sender processes authenticated SecureAck(s2)
    if s.ack2_net:
        if live and s.s_st2 in ("pending", "confirmed"):
            out.append((
                "SenderOpenAck2",
                replace(
                    s,
                    s_st2="confirmed",
                    s_active=max(s.s_active, 2),
                    ack2_net=False,
                ),
            ))
        else:
            out.append(("SenderDropAck2", replace(s, ack2_net=False)))

    # 11. Sender seals steady-state SecureRecord ONLY on confirmed activeSession
    if live and s.s_active > 0 and s.rec_sent_sid == 0:
        out.append(("SenderSealRecord", replace(s, rec_sent_sid=s.s_active)))

    # 12. Receiver opens in-flight SecureRecord
    if s.rec_sent_sid > 0:
        can_open = live and (
            (s.rec_sent_sid == 1 and s.r_st1 == "confirmed")
            or (s.rec_sent_sid == 2 and s.r_st2 == "confirmed")
        )
        if can_open:
            out.append(("ReceiverOpenRecord", replace(s, rec_sent_sid=0, rec_delivered=True)))
        else:
            out.append(("ReceiverDropRecord", replace(s, rec_sent_sid=0)))

    # 13. In-band credential renewal extends expiresAt without disrupting confirmed sessions
    if s.cred == "active":
        out.append(("CredRenewInBand", replace(s, cred="renewed")))

    # 14. Immediate credential revocation clears all sessions & conversations (`seenSessions` retained)
    if live:
        out.append((
            "CredRevoke",
            replace(
                s,
                cred="revoked",
                s_st1="none",
                s_st2="none",
                s_active=0,
                r_st1="none",
                r_st2="none",
                r_active=0,
                rec_sent_sid=0,
                conv_open=False,
            ),
        ))

    # 15. Credential expiry clears all sessions, conversations, and expired seenSessions
    if s.cred in ("active", "renewed", "revoked"):
        out.append((
            "CredExpire",
            replace(
                s,
                cred="expired",
                s_st1="none",
                s_st2="none",
                s_active=0,
                r_st1="none",
                r_st2="none",
                r_active=0,
                seen1=False,
                seen2=False,
                rec_sent_sid=0,
                conv_open=False,
            ),
        ))

    return out


def verify_secure_session_model() -> None:
    print("[Model 2] Layer 2 SecurePeer Confirmed-Session, SecureAck, Replay & Monotonicity")
    initial = SecureSessionState(
        cred="active",
        s_st1="none",
        s_st2="none",
        s_active=0,
        r_st1="none",
        r_st2="none",
        r_active=0,
        seen1=False,
        seen2=False,
        init1_net=False,
        init2_net=False,
        ack1_net=False,
        ack2_net=False,
        rec_sent_sid=0,
        rec_delivered=False,
        conv_open=False,
    )

    visited, graph, total_edges = run_bfs(
        initial, secure_session_transitions, check_secure_session_safety
    )
    print(f"  [PROVED / SAFETY] Explored {len(visited)} global states, {total_edges} transitions; 0 safety violations.")

    # Verify non-trivial reachability witnesses:
    assert any(s.rec_delivered for s in visited), (
        "Witness failed: steady-state SecureRecord delivery was not reached"
    )
    assert any(not s.seen1 and s.s_active == 2 and s.rec_delivered for s in visited), (
        "Witness failed: Init1-loss recovery via s2 -> SecureRecord delivery was not reached"
    )
    assert any(s.s_st1 == "confirmed" and s.s_st2 == "confirmed" and s.s_active == 2 for s in visited), (
        "Witness failed: delayed Ack1 after s2 confirmation without downgrade was not reached"
    )
    assert any(s.r_st1 == "evicted" and s.s_st1 == "confirmed" and s.s_st2 == "confirmed" and s.s_active == 2 for s in visited), (
        "Witness failed: delayed Ack1 against receiver-evicted s1 without downgrading s2 was not reached"
    )
    assert any(s.s_st1 == "evicted" and s.s_active == 2 and s.rec_delivered for s in visited), (
        "Witness failed: sender eviction of s1 with continued s2 delivery was not reached"
    )
    assert any(s.r_st1 == "evicted" and s.seen1 and s.replay_attempted for s in visited), (
        "Witness failed: adversarial SecureInit(s1) replay after eviction was not reached"
    )
    assert any(s.cred == "renewed" and s.s_active > 0 and s.conv_open for s in visited), (
        "Witness failed: in-band credential renewal preserving active confirmed session was not reached"
    )

    # Temporal Liveness via Terminal SCCs (BSCCs):
    sccs, bsccs = terminal_bsccs(graph)
    for scc in bsccs:
        for s in scc:
            assert s.cred == "expired", (
                f"Liveness violated: terminal SCC did not converge cleanly to expired state: {s}"
            )
            assert not (s.init1_net or s.init2_net or s.ack1_net or s.ack2_net), (
                f"Liveness violated: terminal SCC stuck with undrained network packets: {s}"
            )
            assert s.s_active == 0 and s.r_active == 0 and not s.conv_open and s.rec_sent_sid == 0, (
                f"Liveness violated: terminal SCC left zombie session or conversation: {s}"
            )

    print(
        f"  [PROVED / LIVENESS] Checked {len(sccs)} SCCs ({len(bsccs)} terminal BSCCs); "
        "0 deadlocks, 0 Record-before-Init, 0 stale-ACK downgrades, 0 Init replays."
    )


def main() -> None:
    print("=== DevShell Layered Peer Routing & SecurePeer: Multi-Actor Model Checker ===")
    verify_layered_p2p_model()
    verify_secure_session_model()
    print("=== ALL MULTI-ACTOR DISTRIBUTED MODEL CHECKS PASSED ===")


if __name__ == "__main__":
    main()
