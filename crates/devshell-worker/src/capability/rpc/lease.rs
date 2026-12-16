use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::capability::rpc::error::RpcError;
use crate::capability::rpc::request::RpcOwner;

pub const DEFAULT_OPERATION_LEASE_TTL_MS: u64 = 30_000;
const MAX_LEASE_TTL_MS: u64 = 24 * 60 * 60 * 1000;

type CleanupFn = Box<dyn FnOnce() + Send>;

struct LeaseEntry {
    owner: Option<RpcOwner>,
    expires_at: Instant,
    revoked: bool,
    on_expire: Vec<(u64, CleanupFn)>,
}

#[derive(Default)]
struct LeaseState {
    next_registration_id: u64,
    active: HashMap<String, LeaseEntry>,
    revoked_or_expired: HashSet<String>,
}

impl LeaseState {
    fn allocate_registration_id(&mut self) -> u64 {
        self.next_registration_id = self.next_registration_id.wrapping_add(1).max(1);
        self.next_registration_id
    }

    fn drain_expired(&mut self, now: Instant) -> Vec<CleanupFn> {
        let ids: Vec<String> = self
            .active
            .iter()
            .filter_map(|(id, e)| (e.revoked || now >= e.expires_at).then(|| id.clone()))
            .collect();
        let mut cbs = Vec::new();
        for id in ids {
            if let Some(mut e) = self.active.remove(&id) {
                e.revoked = true;
                cbs.extend(e.on_expire.into_iter().map(|(_, cb)| cb));
                self.revoked_or_expired.insert(id);
            }
        }
        cbs
    }
}

struct LeaseInner {
    state: Mutex<LeaseState>,
    wake: Condvar,
    shutdown: Arc<AtomicBool>,
}

pub struct OperationLeaseRegistry {
    inner: Arc<LeaseInner>,
}

impl OperationLeaseRegistry {
    pub fn new(shutdown: Arc<AtomicBool>) -> Arc<Self> {
        let inner = Arc::new(LeaseInner {
            state: Mutex::new(LeaseState::default()),
            wake: Condvar::new(),
            shutdown,
        });
        let bg = Arc::clone(&inner);
        std::thread::spawn(move || reaper_loop(bg));
        Arc::new(Self { inner })
    }

    pub fn shutdown(&self) {
        let _guard = self.inner.state.lock();
        self.inner.shutdown.store(true, Ordering::SeqCst);
        self.inner.wake.notify_all();
    }

    fn with_live<T>(
        &self,
        lease_id: &str,
        ttl_ms: u64,
        op: impl FnOnce(&mut LeaseState, Instant, u64) -> Result<T, RpcError>,
    ) -> Result<T, RpcError> {
        if lease_id.trim().is_empty() {
            return Err(RpcError::new(
                "rpc.invalidParams",
                "leaseId must not be empty",
            ));
        }
        if ttl_ms == 0 {
            return Err(RpcError::new(
                "rpc.invalidParams",
                "ttlMs must be greater than zero",
            ));
        }
        let ttl_ms = ttl_ms.min(MAX_LEASE_TTL_MS);
        let expired = {
            let mut s = self.inner.state.lock().map_err(|_| {
                RpcError::new("worker.leaseRegistryFailed", "Lease registry lock poisoned.")
            })?;
            if s.revoked_or_expired.contains(lease_id) {
                return Err(expired_error());
            }
            let now = Instant::now();
            if s.active
                .get(lease_id)
                .is_some_and(|e| e.revoked || now >= e.expires_at)
            {
                let cbs = s
                    .active
                    .remove(lease_id)
                    .map(|e| e.on_expire.into_iter().map(|(_, cb)| cb).collect())
                    .unwrap_or_default();
                s.revoked_or_expired.insert(lease_id.to_string());
                cbs
            } else {
                return op(&mut s, now, ttl_ms);
            }
        };
        run_callbacks(expired);
        Err(expired_error())
    }

    pub fn ensure_registerable(
        &self,
        lease_id: &str,
        ttl_ms: u64,
        owner: Option<&RpcOwner>,
    ) -> Result<(), RpcError> {
        self.with_live(lease_id, ttl_ms, |s, _, _| {
            if let Some(entry) = s.active.get(lease_id)
                && entry.owner.as_ref() != owner
            {
                return Err(permission_denied_error());
            }
            Ok(())
        })
    }

    pub fn register(
        &self,
        lease_id: &str,
        ttl_ms: u64,
        owner: Option<&RpcOwner>,
        on_expire: impl FnOnce() + Send + 'static,
    ) -> Result<u64, RpcError> {
        self.with_live(lease_id, ttl_ms, |s, now, ttl_ms| {
            if let Some(entry) = s.active.get(lease_id)
                && entry.owner.as_ref() != owner
            {
                return Err(permission_denied_error());
            }
            let reg_id = s.allocate_registration_id();
            let candidate = now + Duration::from_millis(ttl_ms);
            if let Some(entry) = s.active.get_mut(lease_id) {
                entry.on_expire.push((reg_id, Box::new(on_expire)));
                if candidate > entry.expires_at {
                    entry.expires_at = candidate;
                    self.inner.wake.notify_one();
                }
            } else {
                s.active.insert(
                    lease_id.to_string(),
                    LeaseEntry {
                        owner: owner.cloned(),
                        expires_at: candidate,
                        revoked: false,
                        on_expire: vec![(reg_id, Box::new(on_expire))],
                    },
                );
                self.inner.wake.notify_one();
            }
            Ok(reg_id)
        })
    }

    pub fn renew(
        &self,
        lease_id: &str,
        ttl_ms: u64,
        owner: Option<&RpcOwner>,
    ) -> Result<u64, RpcError> {
        self.with_live(lease_id, ttl_ms, |s, now, ttl_ms| {
            let entry = s.active.get_mut(lease_id).ok_or_else(expired_error)?;
            if entry.owner.as_ref() != owner {
                return Err(permission_denied_error());
            }
            entry.expires_at = now + Duration::from_millis(ttl_ms);
            self.inner.wake.notify_one();
            Ok(now_ms().saturating_add(ttl_ms))
        })
    }

    pub fn revoke(&self, lease_id: &str, owner: Option<&RpcOwner>) -> Result<bool, RpcError> {
        if lease_id.trim().is_empty() {
            return Err(RpcError::new(
                "rpc.invalidParams",
                "leaseId must not be empty",
            ));
        }
        let cbs = {
            let mut s = self.inner.state.lock().map_err(|_| {
                RpcError::new("worker.leaseRegistryFailed", "Lease registry lock poisoned.")
            })?;
            let Some(entry) = s.active.get(lease_id) else {
                return Ok(false);
            };
            if entry.owner.as_ref() != owner {
                return Err(permission_denied_error());
            }
            let mut entry = s.active.remove(lease_id).expect("checked active lease");
            entry.revoked = true;
            s.revoked_or_expired.insert(lease_id.to_string());
            self.inner.wake.notify_one();
            entry
                .on_expire
                .into_iter()
                .map(|(_, cb)| cb)
                .collect::<Vec<_>>()
        };
        run_callbacks(cbs);
        Ok(true)
    }

    pub fn is_valid(&self, lease_id: &str, owner: Option<&RpcOwner>) -> bool {
        self.inner.state.lock().ok().is_some_and(|s| {
            s.active.get(lease_id).is_some_and(|e| {
                e.owner.as_ref() == owner && !e.revoked && Instant::now() < e.expires_at
            })
        })
    }

    pub fn release_registration(
        &self,
        lease_id: &str,
        owner: Option<&RpcOwner>,
        registration_id: u64,
    ) -> Result<bool, RpcError> {
        let mut s = self.inner.state.lock().map_err(|_| {
            RpcError::new("worker.leaseRegistryFailed", "Lease registry lock poisoned.")
        })?;
        let Some(entry) = s.active.get_mut(lease_id) else {
            return Ok(false);
        };
        if entry.owner.as_ref() != owner {
            return Err(permission_denied_error());
        }
        let before = entry.on_expire.len();
        entry.on_expire.retain(|(id, _)| *id != registration_id);
        let removed = entry.on_expire.len() != before;
        if entry.on_expire.is_empty() {
            s.active.remove(lease_id);
            self.inner.wake.notify_one();
        }
        Ok(removed)
    }
}

impl Drop for OperationLeaseRegistry {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn reaper_loop(inner: Arc<LeaseInner>) {
    loop {
        let cbs = {
            let Ok(mut s) = inner.state.lock() else {
                return;
            };
            loop {
                if inner.shutdown.load(Ordering::SeqCst) {
                    return;
                }
                let now = Instant::now();
                let expired = s.drain_expired(now);
                if !expired.is_empty() {
                    break expired;
                }
                let next = match s.active.values().map(|e| e.expires_at).min() {
                    Some(dl) => inner
                        .wake
                        .wait_timeout(s, dl.saturating_duration_since(now))
                        .ok()
                        .map(|r| r.0),
                    None => inner.wake.wait(s).ok(),
                };
                let Some(ns) = next else { return };
                s = ns;
            }
        };
        run_callbacks(cbs);
    }
}

fn run_callbacks(callbacks: Vec<CleanupFn>) {
    for cb in callbacks {
        let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(cb));
    }
}

fn expired_error() -> RpcError {
    RpcError::new(
        "worker.leaseExpired",
        "Operation lease has expired or been revoked.",
    )
}

fn permission_denied_error() -> RpcError {
    RpcError::new(
        "permission_denied",
        "Operation lease is owned by another caller.",
    )
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

#[cfg(test)]
mod tests {
    use std::fs;
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::thread;
    use std::time::{Duration, Instant};

    use base64::{Engine as _, engine::general_purpose::STANDARD};

    use super::OperationLeaseRegistry;
    use crate::capability::artifact::payload::{ArtifactPayloadDescriptor, ArtifactPayloadType};
    use crate::capability::artifact::receive::{ArtifactReceiveBeginInput, ArtifactReceiveStore};
    use crate::capability::rpc::control::host::lifecycle::operation_lease::{
        renew_handler, revoke_handler,
    };
    use crate::capability::rpc::request::{RpcOwner, RpcRequest};
    use crate::instance::sandbox::policy::DisabledSecurityPolicy;
    use crate::tool::ToolCancellation;

    fn wait_until(timeout: Duration, condition: impl Fn() -> bool) {
        let deadline = Instant::now() + timeout;
        while Instant::now() < deadline {
            if condition() {
                return;
            }
            thread::sleep(Duration::from_millis(5));
        }
        assert!(condition(), "condition not satisfied before timeout");
    }

    fn owner(host: &str, grant: &str) -> RpcOwner {
        (
            host.to_string(),
            "artifact".to_string(),
            "artifact".to_string(),
            grant.to_string(),
        )
    }

    #[test]
    fn lease_expiry_invokes_abort_cleanup_and_removes_receive_temp_files() {
        let root = crate::testing::temp_dir();
        let workspace = root.path().join("workspace");
        fs::create_dir(&workspace).unwrap();
        let receive_root = root.path().join("receives");
        let store = ArtifactReceiveStore::new(receive_root.clone()).unwrap();
        let payload = b"partial-transfer";
        let begun = store
            .begin(
                &ToolCancellation::default(),
                &workspace,
                &DisabledSecurityPolicy,
                ArtifactReceiveBeginInput {
                    descriptor: ArtifactPayloadDescriptor {
                        payload_type: ArtifactPayloadType::File,
                        name: "payload.bin".to_string(),
                        media_type: "application/octet-stream".to_string(),
                        payload_bytes: payload.len(),
                        payload_blake3: blake3::hash(payload).to_hex().to_string(),
                        logical_bytes: None,
                        entry_count: None,
                        manifest_blake3: None,
                    },
                    overwrite: false,
                    target_path: "./payload.bin".to_string(),
                },
            )
            .unwrap();
        store
            .write(&begun.receive_id, 0, STANDARD.encode(&payload[..4]))
            .unwrap();
        assert!(begun.temporary_path.exists());

        let leases = OperationLeaseRegistry::new(Arc::new(AtomicBool::new(false)));
        let abort_store = Arc::clone(&store);
        let receive_id = begun.receive_id.clone();
        leases
            .register("lease-expire-receive", 40, None, move || {
                let _ = abort_store.abort(&receive_id);
            })
            .unwrap();
        assert!(leases.is_valid("lease-expire-receive", None));

        wait_until(Duration::from_secs(2), || {
            !leases.is_valid("lease-expire-receive", None) && !begun.temporary_path.exists()
        });
        assert_eq!(fs::read_dir(&receive_root).unwrap().count(), 0);
        assert!(!workspace.join("payload.bin").exists());
    }

    #[test]
    fn expired_or_revoked_lease_cannot_be_renewed_or_reused() {
        let leases = OperationLeaseRegistry::new(Arc::new(AtomicBool::new(false)));
        let expired_ran = Arc::new(AtomicBool::new(false));
        let flag = Arc::clone(&expired_ran);
        leases
            .register("lease-short", 30, None, move || {
                flag.store(true, Ordering::SeqCst);
            })
            .unwrap();

        wait_until(Duration::from_secs(2), || {
            expired_ran.load(Ordering::SeqCst)
        });
        assert!(!leases.is_valid("lease-short", None));
        assert_eq!(
            leases.renew("lease-short", 5_000, None).unwrap_err().code,
            "worker.leaseExpired"
        );
        assert_eq!(
            leases
                .register("lease-short", 5_000, None, || {})
                .unwrap_err()
                .code,
            "worker.leaseExpired"
        );

        let revoked_calls = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&revoked_calls);
        leases
            .register("lease-revoked", 60_000, None, move || {
                counter.fetch_add(1, Ordering::SeqCst);
            })
            .unwrap();
        let renew_rpc = renew_handler(Arc::clone(&leases));
        let revoke_rpc = revoke_handler(Arc::clone(&leases));

        let renewed = renew_rpc
            .handle(&RpcRequest::request(
                "r1",
                "worker.operationLease.renew",
                serde_json::json!({ "leaseId": "lease-revoked", "ttlMs": 60_000 }),
            ))
            .unwrap();
        assert_eq!(renewed["leaseId"], "lease-revoked");
        assert!(renewed["expiresAtMs"].as_u64().unwrap() > 0);

        let revoked = revoke_rpc
            .handle(&RpcRequest::request(
                "r2",
                "worker.operationLease.revoke",
                serde_json::json!({ "leaseId": "lease-revoked" }),
            ))
            .unwrap();
        assert_eq!(revoked["revoked"], true);
        assert_eq!(revoked_calls.load(Ordering::SeqCst), 1);
        assert!(!leases.is_valid("lease-revoked", None));

        let renew_err = renew_rpc
            .handle(&RpcRequest::request(
                "r3",
                "worker.operationLease.renew",
                serde_json::json!({ "leaseId": "lease-revoked", "ttlMs": 60_000 }),
            ))
            .unwrap_err();
        assert_eq!(renew_err.code, "worker.leaseExpired");
        assert_eq!(
            leases
                .register("lease-revoked", 5_000, None, || {})
                .unwrap_err()
                .code,
            "worker.leaseExpired"
        );
        assert_eq!(
            leases.renew("lease-unknown", 5_000, None).unwrap_err().code,
            "worker.leaseExpired"
        );
    }

    #[test]
    fn owner_isolation_blocks_cross_peer_register_renew_revoke_and_release() {
        let leases = OperationLeaseRegistry::new(Arc::new(AtomicBool::new(false)));
        let peer_a = owner("peer-a", "grant-a");
        let peer_b = owner("peer-b", "grant-b");

        let control_cleaned = Arc::new(AtomicBool::new(false));
        let control_flag = Arc::clone(&control_cleaned);
        let control_reg = leases
            .register("control-lease", 60_000, None, move || {
                control_flag.store(true, Ordering::SeqCst);
            })
            .unwrap();

        let peer_a_cleaned = Arc::new(AtomicBool::new(false));
        let peer_a_flag = Arc::clone(&peer_a_cleaned);
        let peer_a_reg = leases
            .register("peer-a-lease", 60_000, Some(&peer_a), move || {
                peer_a_flag.store(true, Ordering::SeqCst);
            })
            .unwrap();

        // Peer B cannot inspect, hijack, renew, revoke, or release Control's or Peer A's leases.
        assert!(!leases.is_valid("control-lease", Some(&peer_b)));
        assert!(!leases.is_valid("peer-a-lease", Some(&peer_b)));
        assert_eq!(
            leases
                .ensure_registerable("control-lease", 5_000, Some(&peer_b))
                .unwrap_err()
                .code,
            "permission_denied"
        );
        assert_eq!(
            leases
                .register("peer-a-lease", 5_000, Some(&peer_b), || {})
                .unwrap_err()
                .code,
            "permission_denied"
        );
        assert_eq!(
            leases
                .renew("control-lease", 5_000, Some(&peer_b))
                .unwrap_err()
                .code,
            "permission_denied"
        );
        assert_eq!(
            leases
                .renew("peer-a-lease", 5_000, Some(&peer_b))
                .unwrap_err()
                .code,
            "permission_denied"
        );
        assert_eq!(
            leases
                .revoke("control-lease", Some(&peer_b))
                .unwrap_err()
                .code,
            "permission_denied"
        );
        assert_eq!(
            leases
                .revoke("peer-a-lease", Some(&peer_b))
                .unwrap_err()
                .code,
            "permission_denied"
        );
        assert_eq!(
            leases
                .release_registration("peer-a-lease", Some(&peer_b), peer_a_reg)
                .unwrap_err()
                .code,
            "permission_denied"
        );
        assert_eq!(
            leases
                .release_registration("control-lease", Some(&peer_a), control_reg)
                .unwrap_err()
                .code,
            "permission_denied"
        );

        // RPC handlers enforce request.owner too.
        let renew_rpc = renew_handler(Arc::clone(&leases));
        let revoke_rpc = revoke_handler(Arc::clone(&leases));
        let mut bad_renew = RpcRequest::request(
            "bad-renew",
            "worker.operationLease.renew",
            serde_json::json!({ "leaseId": "peer-a-lease", "ttlMs": 60_000 }),
        );
        bad_renew.owner = Some(peer_b.clone());
        assert_eq!(
            renew_rpc.handle(&bad_renew).unwrap_err().code,
            "permission_denied"
        );
        let mut bad_revoke = RpcRequest::request(
            "bad-revoke",
            "worker.operationLease.revoke",
            serde_json::json!({ "leaseId": "control-lease" }),
        );
        bad_revoke.owner = Some(peer_b);
        assert_eq!(
            revoke_rpc.handle(&bad_revoke).unwrap_err().code,
            "permission_denied"
        );

        // Both original leases remain active and untouched.
        assert!(leases.is_valid("control-lease", None));
        assert!(leases.is_valid("peer-a-lease", Some(&peer_a)));
        assert!(!control_cleaned.load(Ordering::SeqCst));
        assert!(!peer_a_cleaned.load(Ordering::SeqCst));

        // Rightful owners can renew and revoke their own leases.
        let mut ok_revoke = RpcRequest::request(
            "ok-revoke",
            "artifact.operationLease.revoke",
            serde_json::json!({ "leaseId": "peer-a-lease" }),
        );
        ok_revoke.owner = Some(peer_a.clone());
        assert_eq!(revoke_rpc.handle(&ok_revoke).unwrap()["revoked"], true);
        assert!(peer_a_cleaned.load(Ordering::SeqCst));
        assert!(leases.is_valid("control-lease", None));
        assert!(leases.revoke("control-lease", None).unwrap());
        assert!(control_cleaned.load(Ordering::SeqCst));
    }

    #[test]
    fn release_registration_removes_only_target_resource_callback() {
        let leases = OperationLeaseRegistry::new(Arc::new(AtomicBool::new(false)));
        let resource_one_cleaned = Arc::new(AtomicBool::new(false));
        let resource_two_cleaned = Arc::new(AtomicBool::new(false));

        let flag_one = Arc::clone(&resource_one_cleaned);
        let reg_one = leases
            .register("shared-lease", 60_000, None, move || {
                flag_one.store(true, Ordering::SeqCst);
            })
            .unwrap();
        let flag_two = Arc::clone(&resource_two_cleaned);
        let reg_two = leases
            .register("shared-lease", 60_000, None, move || {
                flag_two.store(true, Ordering::SeqCst);
            })
            .unwrap();
        assert_ne!(reg_one, reg_two);

        // Completing resource 1 must NOT drop resource 2's expiry cleanup.
        assert!(
            leases
                .release_registration("shared-lease", None, reg_one)
                .unwrap()
        );
        assert!(leases.is_valid("shared-lease", None));
        assert!(!resource_one_cleaned.load(Ordering::SeqCst));
        assert!(!resource_two_cleaned.load(Ordering::SeqCst));

        // Revoking the shared lease runs ONLY resource 2's cleanup.
        assert!(leases.revoke("shared-lease", None).unwrap());
        assert!(!resource_one_cleaned.load(Ordering::SeqCst));
        assert!(resource_two_cleaned.load(Ordering::SeqCst));
        assert!(!leases.is_valid("shared-lease", None));

        // Releasing the last registration removes the active entry without running callbacks.
        let clean_ran = Arc::new(AtomicBool::new(false));
        let clean_flag = Arc::clone(&clean_ran);
        let reg_clean = leases
            .register("lease-clean", 60_000, None, move || {
                clean_flag.store(true, Ordering::SeqCst);
            })
            .unwrap();
        assert!(
            leases
                .release_registration("lease-clean", None, reg_clean)
                .unwrap()
        );
        assert!(!leases.is_valid("lease-clean", None));
        assert!(!clean_ran.load(Ordering::SeqCst));
    }

    #[test]
    fn unknown_revoke_does_not_pollute_or_evict_tombstones() {
        let leases = OperationLeaseRegistry::new(Arc::new(AtomicBool::new(false)));
        leases.register("real-revoked", 60_000, None, || {}).unwrap();
        assert!(leases.revoke("real-revoked", None).unwrap());

        // Revoking unknown lease IDs returns false and never pollutes or evicts tombstones.
        for i in 0..5_000 {
            let bogus = format!("unknown-lease-{i}");
            assert!(!leases.revoke(&bogus, None).unwrap());
        }

        // The genuinely revoked lease MUST stay tombstoned.
        assert_eq!(
            leases
                .register("real-revoked", 5_000, None, || {})
                .unwrap_err()
                .code,
            "worker.leaseExpired"
        );
        // A previously unknown ID that was never active can still be legitimately registered.
        let reg = leases
            .register("unknown-lease-0", 60_000, None, || {})
            .unwrap();
        assert!(
            leases
                .release_registration("unknown-lease-0", None, reg)
                .unwrap()
        );
    }
}
