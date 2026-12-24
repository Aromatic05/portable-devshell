use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::time::{Duration, Instant};

use serde_json::json;

use super::OperationLeaseRegistry;
use crate::capability::rpc::control::host::lifecycle::operation_lease::{
    renew_handler, revoke_handler,
};
use crate::capability::rpc::request::{RpcOwner, RpcRequest};

fn new_registry() -> Arc<OperationLeaseRegistry> {
    OperationLeaseRegistry::new(Arc::new(AtomicBool::new(false)))
}

fn owner(host: &str) -> RpcOwner {
    (
        host.into(),
        "artifact".into(),
        "artifact".into(),
        host.into(),
    )
}

fn req(method: &str, params: serde_json::Value, who: Option<&RpcOwner>) -> RpcRequest {
    let mut r = RpcRequest::request("r", method, params);
    r.owner = who.cloned();
    r
}

#[test]
fn expiry_revoke_and_tombstone_non_eviction() {
    let leases = new_registry();
    let expired = Arc::new(AtomicBool::new(false));
    let flag = Arc::clone(&expired);
    leases
        .register("short", 30, None, move || {
            flag.store(true, Ordering::SeqCst)
        })
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < deadline && !expired.load(Ordering::SeqCst) {
        std::thread::sleep(Duration::from_millis(5));
    }
    assert!(expired.load(Ordering::SeqCst) && !leases.is_valid("short", None));
    assert_eq!(
        leases.renew("short", 5_000, None).unwrap_err().code,
        "worker.leaseExpired"
    );
    assert_eq!(
        leases
            .register("short", 5_000, None, || {})
            .unwrap_err()
            .code,
        "worker.leaseExpired"
    );

    let calls = Arc::new(AtomicUsize::new(0));
    let counter = Arc::clone(&calls);
    leases
        .register("revoked", 60_000, None, move || {
            counter.fetch_add(1, Ordering::SeqCst);
        })
        .unwrap();
    let (renew_rpc, revoke_rpc) = (
        renew_handler(Arc::clone(&leases)),
        revoke_handler(Arc::clone(&leases)),
    );
    assert!(
        renew_rpc
            .handle(&req(
                "worker.operationLease.renew",
                json!({"leaseId": "revoked", "ttlMs": 60_000}),
                None
            ))
            .unwrap()["expiresAtMs"]
            .as_u64()
            .unwrap()
            > 0
    );
    assert_eq!(
        revoke_rpc
            .handle(&req(
                "worker.operationLease.revoke",
                json!({"leaseId": "revoked"}),
                None
            ))
            .unwrap()["revoked"],
        true
    );
    assert_eq!(calls.load(Ordering::SeqCst), 1);
    assert_eq!(
        renew_rpc
            .handle(&req(
                "worker.operationLease.renew",
                json!({"leaseId": "revoked", "ttlMs": 60_000}),
                None
            ))
            .unwrap_err()
            .code,
        "worker.leaseExpired"
    );
    assert_eq!(
        leases.renew("unknown", 5_000, None).unwrap_err().code,
        "worker.leaseExpired"
    );

    for i in 0..5_000 {
        assert!(!leases.revoke(&format!("unknown-{i}"), None).unwrap());
    }
    assert_eq!(
        leases
            .register("revoked", 5_000, None, || {})
            .unwrap_err()
            .code,
        "worker.leaseExpired"
    );
    let reg = leases.register("unknown-0", 60_000, None, || {}).unwrap();
    assert!(leases.release_registration("unknown-0", None, reg).unwrap());
}

#[test]
fn owner_isolation_and_partial_registration_release() {
    let leases = new_registry();
    let (peer_a, peer_b) = (owner("peer-a"), owner("peer-b"));
    let (c1, c2) = (
        Arc::new(AtomicBool::new(false)),
        Arc::new(AtomicBool::new(false)),
    );
    let (f1, f2) = (Arc::clone(&c1), Arc::clone(&c2));
    let reg_a1 = leases
        .register("a-lease", 60_000, Some(&peer_a), move || {
            f1.store(true, Ordering::SeqCst)
        })
        .unwrap();
    let reg_a2 = leases
        .register("a-lease", 60_000, Some(&peer_a), move || {
            f2.store(true, Ordering::SeqCst)
        })
        .unwrap();
    let reg_ctrl = leases.register("ctrl-lease", 60_000, None, || {}).unwrap();
    assert_ne!(reg_a1, reg_a2);

    assert!(
        !leases.is_valid("a-lease", Some(&peer_b)) && !leases.is_valid("ctrl-lease", Some(&peer_b))
    );
    assert_eq!(
        leases
            .ensure_registerable("ctrl-lease", 5_000, Some(&peer_b))
            .unwrap_err()
            .code,
        "permission_denied"
    );
    assert_eq!(
        leases
            .register("a-lease", 5_000, Some(&peer_b), || {})
            .unwrap_err()
            .code,
        "permission_denied"
    );
    assert_eq!(
        leases
            .renew("a-lease", 5_000, Some(&peer_b))
            .unwrap_err()
            .code,
        "permission_denied"
    );
    assert_eq!(
        leases.revoke("a-lease", Some(&peer_b)).unwrap_err().code,
        "permission_denied"
    );
    assert_eq!(
        leases
            .release_registration("a-lease", Some(&peer_b), reg_a1)
            .unwrap_err()
            .code,
        "permission_denied"
    );
    assert_eq!(
        leases
            .release_registration("ctrl-lease", Some(&peer_a), reg_ctrl)
            .unwrap_err()
            .code,
        "permission_denied"
    );
    assert_eq!(
        renew_handler(Arc::clone(&leases))
            .handle(&req(
                "worker.operationLease.renew",
                json!({"leaseId": "a-lease", "ttlMs": 60_000}),
                Some(&peer_b)
            ))
            .unwrap_err()
            .code,
        "permission_denied"
    );
    assert_eq!(
        revoke_handler(Arc::clone(&leases))
            .handle(&req(
                "worker.operationLease.revoke",
                json!({"leaseId": "ctrl-lease"}),
                Some(&peer_b)
            ))
            .unwrap_err()
            .code,
        "permission_denied"
    );

    assert!(
        leases
            .release_registration("a-lease", Some(&peer_a), reg_a1)
            .unwrap()
    );
    assert!(
        leases.is_valid("a-lease", Some(&peer_a))
            && leases.revoke("a-lease", Some(&peer_a)).unwrap()
    );
    assert!(!c1.load(Ordering::SeqCst) && c2.load(Ordering::SeqCst));
    assert!(
        leases
            .release_registration("ctrl-lease", None, reg_ctrl)
            .unwrap()
            && !leases.is_valid("ctrl-lease", None)
    );
    leases.shutdown();
}

#[test]
fn peer_lease_ownership_matches_across_ports_and_isolates_credentials() {
    let leases = new_registry();
    let artifact_owner: RpcOwner = (
        "peer-a".into(),
        "artifact".into(),
        "artifact".into(),
        "cred-1".into(),
    );
    let core_owner: RpcOwner = (
        "peer-a".into(),
        "core".into(),
        "core".into(),
        "cred-1".into(),
    );
    let different_cred: RpcOwner = (
        "peer-a".into(),
        "core".into(),
        "core".into(),
        "cred-2".into(),
    );
    let different_host: RpcOwner = (
        "peer-b".into(),
        "core".into(),
        "core".into(),
        "cred-1".into(),
    );

    leases
        .register("cross-port", 60_000, Some(&artifact_owner), || {})
        .unwrap();
    assert!(leases.is_valid("cross-port", Some(&core_owner)));
    assert!(
        leases
            .renew("cross-port", 60_000, Some(&core_owner))
            .is_ok()
    );

    for denied in [&different_cred, &different_host] {
        assert!(!leases.is_valid("cross-port", Some(denied)));
        assert_eq!(
            leases
                .renew("cross-port", 60_000, Some(denied))
                .unwrap_err()
                .code,
            "permission_denied"
        );
        assert_eq!(
            leases.revoke("cross-port", Some(denied)).unwrap_err().code,
            "permission_denied"
        );
    }

    assert!(leases.revoke("cross-port", Some(&core_owner)).unwrap());
    leases.shutdown();
}

#[test]
fn revoked_or_expired_tombstone_set_is_bounded_fifo() {
    let leases = new_registry();
    let total = super::MAX_REVOKED_OR_EXPIRED_TOMBSTONES + 64;
    for i in 0..total {
        let id = format!("bounded-lease-{i}");
        leases.register(&id, 60_000, None, || {}).unwrap();
        assert!(leases.revoke(&id, None).unwrap());
    }
    let count = leases.inner.state.lock().unwrap().revoked_or_expired.len();
    assert_eq!(count, super::MAX_REVOKED_OR_EXPIRED_TOMBSTONES);
    // Most recent tombstones remain blocked.
    assert_eq!(
        leases
            .register(&format!("bounded-lease-{}", total - 1), 60_000, None, || {})
            .unwrap_err()
            .code,
        "worker.leaseExpired"
    );
    // Oldest evicted tombstones no longer consume unbounded memory.
    let reg = leases
        .register("bounded-lease-0", 60_000, None, || {})
        .unwrap();
    assert!(
        leases
            .release_registration("bounded-lease-0", None, reg)
            .unwrap()
    );
    leases.shutdown();
}

#[test]
fn spawn_terminal_racing_with_revoke_is_rejected_and_owner_isolated() {
    let leases = new_registry();
    let peer_a = owner("peer-a");
    let peer_b = owner("peer-b");
    let (entered_tx, entered_rx) = std::sync::mpsc::channel();
    let (release_tx, release_rx) = std::sync::mpsc::channel();

    let spawn_leases = Arc::clone(&leases);
    let spawn_owner = peer_a.clone();
    let handle = std::thread::spawn(move || {
        spawn_leases.spawn_terminal("in-flight-lease", 60_000, Some(&spawn_owner), |_ttl| {
            entered_tx.send(()).unwrap();
            release_rx.recv().unwrap();
            Ok::<_, crate::capability::rpc::error::RpcError>(())
        })
    });

    entered_rx.recv().unwrap();

    // Another peer cannot revoke or join an in-flight spawn owned by peer_a.
    assert_eq!(
        leases
            .revoke("in-flight-lease", Some(&peer_b))
            .unwrap_err()
            .code,
        "permission_denied"
    );
    assert_eq!(
        leases
            .register("in-flight-lease", 60_000, Some(&peer_b), || {})
            .unwrap_err()
            .code,
        "permission_denied"
    );

    // Owner revoking while spawn is in flight succeeds and tombstones the lease.
    assert!(leases.revoke("in-flight-lease", Some(&peer_a)).unwrap());

    release_tx.send(()).unwrap();
    let spawn_err = handle.join().unwrap().unwrap_err();
    assert_eq!(spawn_err.code, "worker.leaseExpired");

    // In-flight map is cleaned up and lease remains tombstoned.
    assert!(
        leases
            .inner
            .state
            .lock()
            .unwrap()
            .in_flight_spawns
            .is_empty()
    );
    assert_eq!(
        leases
            .register("in-flight-lease", 60_000, Some(&peer_a), || {})
            .unwrap_err()
            .code,
        "worker.leaseExpired"
    );
    leases.shutdown();
}
