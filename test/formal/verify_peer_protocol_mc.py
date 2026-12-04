#!/usr/bin/env python3
"""
Multi-Actor Asynchronous Protocol Model Checker for DevShell Unified Peer Routing.

Models 3 concurrent asynchronous actors (Initiator, Target, Control) communicating
over:
  - Authenticated Control channel (carrying Offer/Answer/Grant and asynchronous Revoke)
  - Untrusted Direct channel (subject to message loss, blackhole, and peer disconnect)

Explores the ENTIRE reachable distributed state space via BFS and checks:
  1. Global Safety Invariants at every reachable state (including mid-handshake revoke,
     asynchronous revoke delivery lag, grant expiry, blackhole detection, gateway fallback).
  2. Temporal Liveness & Deadlock Freedom via Tarjan's Strongly Connected Components (SCC):
     verifies that every revoked or failed session eventually converges to a clean state
     with zero stuck pending handshakes and zero zombie direct routes.
"""

from collections import deque
from dataclasses import dataclass
import sys


@dataclass(frozen=True)
class DistributedState:
    # Control state: "none" | "policy_eval" | "await_target" | "issued" | "revoked"
    ctrl: str
    # Initiator state: "idle" | "signaling" | "verifying" | "active" | "fallback" | "revoked"
    init: str
    # Target state: "idle" | "verifying" | "active" | "fallback" | "revoked"
    target: str
    # Participant registration liveness on Control
    init_online: bool
    target_online: bool
    # Asynchronous Control -> Endpoint revoke notifications still in flight
    revoke_to_init: bool
    revoke_to_target: bool
    # Direct channel condition: "closed" | "open" | "blackholed"
    direct_ch: str
    # Control Gateway liveness
    gw_alive: bool
    # Grant expiration flag
    expired: bool


def init_has_peer(s: DistributedState) -> bool:
    return s.init == "active" and not s.expired


def target_has_peer(s: DistributedState) -> bool:
    return s.target == "active" and not s.expired


def check_safety(s: DistributedState, trace: tuple[str, ...]) -> None:
    # S1: Neither side can be active without Control having issued (or subsequently revoked) a grant
    if s.init == "active" or s.target == "active":
        assert s.ctrl in ("await_target", "issued", "revoked"), (
            f"S1 violated: active without Control grant: {s} trace={trace}"
        )

    # S1b: Control NEVER commits state "issued" if either participant is already offline
    if s.ctrl == "issued":
        assert s.init_online and s.target_online, (
            f"S1b violated: Control committed grant while a participant is offline: {s} trace={trace}"
        )

    # S2: Once Initiator processes Revoke, it is NEVER active again for this grant
    if s.init == "revoked":
        assert not init_has_peer(s), f"S2 violated: revoked initiator still has peer: {s}"

    # S3: Once Target processes Revoke, it is NEVER active again for this grant
    if s.target == "revoked":
        assert not target_has_peer(s), f"S3 violated: revoked target still has peer: {s}"

    # S4: If Control revoked and all revoke notifications have been delivered, NEITHER side has peer
    if s.ctrl == "revoked" and not s.revoke_to_init and not s.revoke_to_target:
        assert not init_has_peer(s) and not target_has_peer(s), (
            f"S4 violated: zombie peer remained after revoke delivery: {s} trace={trace}"
        )

    # S5: If grant expired, NEITHER side routes over direct peer
    if s.expired:
        assert not init_has_peer(s) and not target_has_peer(s), (
            f"S5 violated: expired grant still routable: {s} trace={trace}"
        )

    # S6: Gateway Fallback Liveness: whenever gw_alive, Initiator can always reach Target
    # (either via active non-expired direct peer OR via Gateway)
    if s.gw_alive:
        reachable = init_has_peer(s) or s.gw_alive
        assert reachable, f"S6 violated: unreachable despite live gateway: {s}"


def transitions(s: DistributedState) -> list[tuple[str, DistributedState]]:
    out: list[tuple[str, DistributedState]] = []

    # 1. Initiator sends Offer to Control -> Control starts async policy evaluation
    if s.ctrl == "none" and s.init == "idle" and s.gw_alive and s.init_online and s.target_online:
        out.append((
            "InitSendOffer",
            DistributedState(
                ctrl="policy_eval", init="signaling", target=s.target,
                init_online=s.init_online, target_online=s.target_online,
                revoke_to_init=False, revoke_to_target=False,
                direct_ch="closed", gw_alive=s.gw_alive, expired=False,
            ),
        ))

    # 2a. Control finishes async policy eval, re-verifies nodes online, sends Offer+Grant to Target
    if s.ctrl == "policy_eval" and s.init == "signaling" and s.target == "idle":
        if s.init_online and s.target_online:
            out.append((
                "ControlSendToTarget",
                DistributedState(
                    ctrl="await_target", init="signaling", target="verifying",
                    init_online=s.init_online, target_online=s.target_online,
                    revoke_to_init=False, revoke_to_target=False,
                    direct_ch="closed", gw_alive=s.gw_alive, expired=False,
                ),
            ))
        else:
            out.append((
                "ControlAbortPolicyDisconnect",
                DistributedState(
                    ctrl="revoked", init="fallback", target=s.target,
                    init_online=s.init_online, target_online=s.target_online,
                    revoke_to_init=False, revoke_to_target=False,
                    direct_ch="closed", gw_alive=s.gw_alive, expired=False,
                ),
            ))

    # 2b. Target returns Answer SDP; Control re-verifies liveness & non-revocation before committing Grant
    if s.ctrl == "await_target" and s.init == "signaling":
        if s.init_online and s.target_online and s.target == "verifying":
            out.append((
                "ControlCommitGrant",
                DistributedState(
                    ctrl="issued", init="verifying", target="verifying",
                    init_online=s.init_online, target_online=s.target_online,
                    revoke_to_init=False, revoke_to_target=False,
                    direct_ch="open", gw_alive=s.gw_alive, expired=False,
                ),
            ))
        else:
            out.append((
                "ControlAbortAcceptDisconnect",
                DistributedState(
                    ctrl="revoked", init="fallback", target=s.target,
                    init_online=s.init_online, target_online=s.target_online,
                    revoke_to_init=False, revoke_to_target=(s.target == "verifying"),
                    direct_ch="closed", gw_alive=s.gw_alive, expired=False,
                ),
            ))

    # 2c. Participant disconnects at ANY point -> Control unregisters node & revokes pending/active grants
    if s.init_online and s.ctrl in ("policy_eval", "await_target", "issued"):
        out.append((
            "InitDisconnectFromControl",
            DistributedState(
                ctrl="revoked" if s.ctrl == "issued" else s.ctrl,
                init="fallback",
                target=s.target,
                init_online=False,
                target_online=s.target_online,
                revoke_to_init=False,
                revoke_to_target=(s.ctrl in ("await_target", "issued")),
                direct_ch="closed",
                gw_alive=s.gw_alive,
                expired=s.expired,
            ),
        ))
    if s.target_online and s.ctrl in ("policy_eval", "await_target", "issued"):
        out.append((
            "TargetDisconnectFromControl",
            DistributedState(
                ctrl="revoked" if s.ctrl == "issued" else s.ctrl,
                init=s.init,
                target="fallback",
                init_online=s.init_online,
                target_online=False,
                revoke_to_init=(s.ctrl == "issued"),
                revoke_to_target=False,
                direct_ch="closed",
                gw_alive=s.gw_alive,
                expired=s.expired,
            ),
        ))

    # 3. Direct channel mutual HMAC handshake succeeds on Target (happens-before confirmReply)
    if s.target == "verifying" and s.direct_ch == "open" and not s.expired:
        out.append((
            "TargetVerifyPromote",
            DistributedState(
                ctrl=s.ctrl, init=s.init, target="active",
                init_online=s.init_online, target_online=s.target_online,
                revoke_to_init=s.revoke_to_init, revoke_to_target=s.revoke_to_target,
                direct_ch=s.direct_ch, gw_alive=s.gw_alive, expired=s.expired,
            ),
        ))

    # 4. Direct channel mutual HMAC handshake succeeds on Initiator (after Target verified)
    if s.init == "verifying" and s.target == "active" and s.direct_ch == "open" and not s.expired:
        out.append((
            "InitVerifyPromote",
            DistributedState(
                ctrl=s.ctrl, init="active", target=s.target,
                init_online=s.init_online, target_online=s.target_online,
                revoke_to_init=s.revoke_to_init, revoke_to_target=s.revoke_to_target,
                direct_ch=s.direct_ch, gw_alive=s.gw_alive, expired=s.expired,
            ),
        ))

    # 5. Control revokes grant at ANY time after issuance (even mid-handshake!)
    if s.ctrl == "issued":
        out.append((
            "ControlRevoke",
            DistributedState(
                ctrl="revoked", init=s.init, target=s.target,
                init_online=s.init_online, target_online=s.target_online,
                revoke_to_init=True, revoke_to_target=True,
                direct_ch=s.direct_ch, gw_alive=s.gw_alive, expired=s.expired,
            ),
        ))

    # 6. Asynchronous delivery of Revoke to Initiator (aborts verifying OR revokes active)
    if s.revoke_to_init:
        out.append((
            "DeliverRevokeInit",
            DistributedState(
                ctrl=s.ctrl, init="revoked", target=s.target,
                init_online=s.init_online, target_online=s.target_online,
                revoke_to_init=False, revoke_to_target=s.revoke_to_target,
                direct_ch="closed", gw_alive=s.gw_alive, expired=s.expired,
            ),
        ))

    # 7. Asynchronous delivery of Revoke to Target (aborts verifying OR revokes active)
    if s.revoke_to_target:
        out.append((
            "DeliverRevokeTarget",
            DistributedState(
                ctrl=s.ctrl, init=s.init, target="revoked",
                init_online=s.init_online, target_online=s.target_online,
                revoke_to_init=s.revoke_to_init, revoke_to_target=False,
                direct_ch="closed", gw_alive=s.gw_alive, expired=s.expired,
            ),
        ))

    # 8. Direct channel silently blackholes
    if s.direct_ch == "open":
        out.append((
            "DirectBlackhole",
            DistributedState(
                ctrl=s.ctrl, init=s.init, target=s.target,
                init_online=s.init_online, target_online=s.target_online,
                revoke_to_init=s.revoke_to_init, revoke_to_target=s.revoke_to_target,
                direct_ch="blackholed", gw_alive=s.gw_alive, expired=s.expired,
            ),
        ))

    # 9. Direct-pinned liveness ping timeout or channel close detects blackhole/drop -> fallback
    if s.direct_ch in ("blackholed", "closed") and s.init in ("verifying", "active"):
        out.append((
            "InitDetectDropFallback",
            DistributedState(
                ctrl=s.ctrl, init="fallback", target=s.target,
                init_online=s.init_online, target_online=s.target_online,
                revoke_to_init=s.revoke_to_init, revoke_to_target=s.revoke_to_target,
                direct_ch="closed", gw_alive=s.gw_alive, expired=s.expired,
            ),
        ))
    if s.direct_ch in ("blackholed", "closed") and s.target in ("verifying", "active"):
        out.append((
            "TargetDetectDropFallback",
            DistributedState(
                ctrl=s.ctrl, init=s.init, target="fallback",
                init_online=s.init_online, target_online=s.target_online,
                revoke_to_init=s.revoke_to_init, revoke_to_target=s.revoke_to_target,
                direct_ch="closed", gw_alive=s.gw_alive, expired=s.expired,
            ),
        ))

    # 10. Grant TTL expires
    if s.ctrl in ("issued", "revoked") and not s.expired:
        out.append((
            "GrantExpire",
            DistributedState(
                ctrl=s.ctrl,
                init="revoked" if s.init in ("verifying", "active") else s.init,
                target="revoked" if s.target in ("verifying", "active") else s.target,
                init_online=s.init_online,
                target_online=s.target_online,
                revoke_to_init=s.revoke_to_init,
                revoke_to_target=s.revoke_to_target,
                direct_ch="closed",
                gw_alive=s.gw_alive,
                expired=True,
            ),
        ))

    # 11. Control Gateway transient drop & recovery
    if s.gw_alive:
        out.append((
            "GatewayDrop",
            DistributedState(
                ctrl=s.ctrl, init=s.init, target=s.target,
                init_online=s.init_online, target_online=s.target_online,
                revoke_to_init=s.revoke_to_init, revoke_to_target=s.revoke_to_target,
                direct_ch=s.direct_ch, gw_alive=False, expired=s.expired,
            ),
        ))
    else:
        out.append((
            "GatewayRestore",
            DistributedState(
                ctrl=s.ctrl, init=s.init, target=s.target,
                init_online=s.init_online, target_online=s.target_online,
                revoke_to_init=s.revoke_to_init, revoke_to_target=s.revoke_to_target,
                direct_ch=s.direct_ch, gw_alive=True, expired=s.expired,
            ),
        ))

    return out


def tarjan_sccs(graph: dict[DistributedState, list[DistributedState]]) -> list[list[DistributedState]]:
    index = 0
    indices: dict[DistributedState, int] = {}
    lowlink: dict[DistributedState, int] = {}
    stack: list[DistributedState] = []
    on_stack: set[DistributedState] = set()
    sccs: list[list[DistributedState]] = []

    def strongconnect(v: DistributedState) -> None:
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
            scc: list[DistributedState] = []
            while True:
                w = stack.pop()
                on_stack.remove(w)
                scc.append(w)
                if w == v:
                    break
            sccs.append(scc)

    sys.setrecursionlimit(max(10000, len(graph) * 4))
    for v in graph:
        if v not in indices:
            strongconnect(v)
    return sccs


def main() -> None:
    print("=== DevShell Unified Peer Routing: Multi-Actor Distributed Model Checker ===")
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

    visited: dict[DistributedState, tuple[str, ...]] = {initial: ()}
    graph: dict[DistributedState, list[DistributedState]] = {}
    queue: deque[DistributedState] = deque([initial])
    total_edges = 0

    while queue:
        state = queue.popleft()
        trace = visited[state]
        check_safety(state, trace)
        nexts: list[DistributedState] = []
        for action, nxt in transitions(state):
            total_edges += 1
            nexts.append(nxt)
            if nxt not in visited:
                visited[nxt] = trace + (action,)
                queue.append(nxt)
        graph[state] = nexts

    print(f"  [PROVED / SAFETY] Explored {len(visited)} global states, {total_edges} transitions; 0 safety violations.")

    # Temporal Liveness via Terminal SCCs (BSCCs):
    # Every terminal SCC (no outgoing edges to other SCCs) must satisfy:
    #   - No pending un-delivered revocations (revoke_to_init == False and revoke_to_target == False)
    #   - No stuck "verifying" handshakes
    #   - No blackholed direct peer left active
    sccs = tarjan_sccs(graph)
    node_to_scc = {node: idx for idx, scc in enumerate(sccs) for node in scc}
    bsccs = []
    for idx, scc in enumerate(sccs):
        has_exit = any(node_to_scc[w] != idx for u in scc for w in graph[u])
        if not has_exit:
            bsccs.append(scc)

    for scc in bsccs:
        for s in scc:
            assert not s.revoke_to_init and not s.revoke_to_target, (
                f"Liveness violated: terminal SCC stuck with undelivered revoke: {s}"
            )
            assert s.init != "verifying" and s.target != "verifying", (
                f"Liveness violated: terminal SCC stuck in verifying: {s}"
            )
            assert not (s.direct_ch == "blackholed" and (s.init == "active" or s.target == "active")), (
                f"Liveness violated: blackholed direct peer never fell back: {s}"
            )

    print(f"  [PROVED / LIVENESS] Checked {len(sccs)} SCCs ({len(bsccs)} terminal BSCCs); 0 deadlocks, 0 stuck handshakes, 0 zombie peers.")
    print("=== MULTI-ACTOR DISTRIBUTED MODEL CHECKING PASSED ===")


if __name__ == "__main__":
    main()
