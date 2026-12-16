use std::collections::{HashMap, HashSet};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use crate::capability::rpc::error::RpcError;
use crate::capability::rpc::request::{RpcOwner, RpcRequestContext};

pub const DEFAULT_OPERATION_LEASE_TTL_MS: u64 = 30_000;
const MAX_LEASE_TTL_MS: u64 = 24 * 60 * 60 * 1000;

type CleanupFn = Box<dyn FnOnce() + Send>;

#[derive(Clone, Debug)]
pub struct ResourceLeaseBinding { pub lease_id: String, pub registration_id: u64, pub owner: Option<RpcOwner> }
pub type ResourceLeaseBindings = Arc<Mutex<HashMap<String, ResourceLeaseBinding>>>;

pub fn new_resource_lease_bindings() -> ResourceLeaseBindings { Arc::new(Mutex::new(HashMap::new())) }

pub fn resolve_lease_params(id: Option<String>, ttl: Option<u64>, ctx: Option<&RpcRequestContext>) -> (Option<String>, u64) {
    (id.or_else(|| ctx.and_then(|c| c.operation_lease_id.clone())), ttl.or_else(|| ctx.and_then(|c| c.lease_ttl_ms)).unwrap_or(DEFAULT_OPERATION_LEASE_TTL_MS))
}

pub fn lookup_owned_binding(bindings: &ResourceLeaseBindings, id: &str, owner: Option<&RpcOwner>) -> Result<Option<ResourceLeaseBinding>, RpcError> {
    let bound = bindings.lock().map_err(|_| poison_error())?.get(id).cloned();
    if bound.as_ref().is_some_and(|b| b.owner.as_ref() != owner) { return Err(permission_denied_error()); }
    Ok(bound)
}

fn remove_binding(bindings: &ResourceLeaseBindings, id: &str, reg_id: u64) {
    if let Ok(mut map) = bindings.lock() && map.get(id).is_some_and(|b| b.registration_id == reg_id) { map.remove(id); }
}

struct LeaseEntry { owner: Option<RpcOwner>, expires_at: Instant, revoked: bool, on_expire: Vec<(u64, CleanupFn)> }

#[derive(Default)]
struct LeaseState { next_registration_id: u64, active: HashMap<String, LeaseEntry>, revoked_or_expired: HashSet<String> }

impl LeaseState {
    fn drain_expired(&mut self, now: Instant) -> Vec<CleanupFn> {
        let ids: Vec<String> = self.active.iter().filter_map(|(id, e)| (e.revoked || now >= e.expires_at).then(|| id.clone())).collect();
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

struct LeaseInner { state: Mutex<LeaseState>, wake: Condvar, shutdown: Arc<AtomicBool> }
pub struct OperationLeaseRegistry { inner: Arc<LeaseInner> }

impl OperationLeaseRegistry {
    pub fn new(shutdown: Arc<AtomicBool>) -> Arc<Self> {
        let inner = Arc::new(LeaseInner { state: Mutex::new(LeaseState::default()), wake: Condvar::new(), shutdown });
        let bg = Arc::clone(&inner);
        std::thread::spawn(move || reaper_loop(bg));
        Arc::new(Self { inner })
    }
    pub fn shutdown(&self) {
        let _guard = self.inner.state.lock();
        self.inner.shutdown.store(true, Ordering::SeqCst);
        self.inner.wake.notify_all();
    }
    fn lock(&self) -> Result<MutexGuard<'_, LeaseState>, RpcError> { self.inner.state.lock().map_err(|_| poison_error()) }

    fn with_live<T>(&self, lease_id: &str, ttl_ms: u64, owner: Option<&RpcOwner>, op: impl FnOnce(&mut LeaseState, Instant, u64) -> Result<T, RpcError>) -> Result<T, RpcError> {
        validate_lease_id(lease_id)?;
        if ttl_ms == 0 { return Err(RpcError::new("rpc.invalidParams", "ttlMs must be greater than zero")); }
        let ttl_ms = ttl_ms.min(MAX_LEASE_TTL_MS);
        let expired = {
            let mut s = self.lock()?;
            if s.revoked_or_expired.contains(lease_id) { return Err(expired_error()); }
            let now = Instant::now();
            if s.active.get(lease_id).is_some_and(|e| e.revoked || now >= e.expires_at) {
                let cbs = s.active.remove(lease_id).map(|e| e.on_expire.into_iter().map(|(_, cb)| cb).collect()).unwrap_or_default();
                s.revoked_or_expired.insert(lease_id.to_string());
                cbs
            } else if s.active.get(lease_id).is_some_and(|e| e.owner.as_ref() != owner) {
                return Err(permission_denied_error());
            } else {
                return op(&mut s, now, ttl_ms);
            }
        };
        run_callbacks(expired);
        Err(expired_error())
    }

    pub fn ensure_registerable(&self, lease_id: &str, ttl_ms: u64, owner: Option<&RpcOwner>) -> Result<(), RpcError> {
        self.with_live(lease_id, ttl_ms, owner, |_, _, _| Ok(()))
    }

    pub fn register(&self, lease_id: &str, ttl_ms: u64, owner: Option<&RpcOwner>, on_expire: impl FnOnce() + Send + 'static) -> Result<u64, RpcError> {
        self.with_live(lease_id, ttl_ms, owner, |s, now, ttl_ms| {
            s.next_registration_id = s.next_registration_id.wrapping_add(1).max(1);
            let reg_id = s.next_registration_id;
            let candidate = now + Duration::from_millis(ttl_ms);
            if let Some(entry) = s.active.get_mut(lease_id) {
                entry.on_expire.push((reg_id, Box::new(on_expire)));
                if candidate > entry.expires_at {
                    entry.expires_at = candidate;
                    self.inner.wake.notify_one();
                }
            } else {
                s.active.insert(lease_id.to_string(), LeaseEntry {
                    owner: owner.cloned(), expires_at: candidate, revoked: false, on_expire: vec![(reg_id, Box::new(on_expire))],
                });
                self.inner.wake.notify_one();
            }
            Ok(reg_id)
        })
    }

    pub fn renew(&self, lease_id: &str, ttl_ms: u64, owner: Option<&RpcOwner>) -> Result<u64, RpcError> {
        self.with_live(lease_id, ttl_ms, owner, |s, now, ttl_ms| {
            let entry = s.active.get_mut(lease_id).ok_or_else(expired_error)?;
            entry.expires_at = now + Duration::from_millis(ttl_ms);
            self.inner.wake.notify_one();
            Ok(now_ms().saturating_add(ttl_ms))
        })
    }

    pub fn revoke(&self, lease_id: &str, owner: Option<&RpcOwner>) -> Result<bool, RpcError> {
        validate_lease_id(lease_id)?;
        let cbs = {
            let mut s = self.lock()?;
            let Some(entry) = s.active.get(lease_id) else { return Ok(false); };
            if entry.owner.as_ref() != owner { return Err(permission_denied_error()); }
            let mut entry = s.active.remove(lease_id).expect("checked active lease");
            entry.revoked = true;
            s.revoked_or_expired.insert(lease_id.to_string());
            self.inner.wake.notify_one();
            entry.on_expire.into_iter().map(|(_, cb)| cb).collect()
        };
        run_callbacks(cbs);
        Ok(true)
    }

    pub fn is_valid(&self, lease_id: &str, owner: Option<&RpcOwner>) -> bool {
        self.inner.state.lock().ok().is_some_and(|s| {
            s.active.get(lease_id).is_some_and(|e| e.owner.as_ref() == owner && !e.revoked && Instant::now() < e.expires_at)
        })
    }

    pub fn release_registration(&self, lease_id: &str, owner: Option<&RpcOwner>, registration_id: u64) -> Result<bool, RpcError> {
        let mut s = self.lock()?;
        let Some(entry) = s.active.get_mut(lease_id) else { return Ok(false); };
        if entry.owner.as_ref() != owner { return Err(permission_denied_error()); }
        let before = entry.on_expire.len();
        entry.on_expire.retain(|(id, _)| *id != registration_id);
        let removed = entry.on_expire.len() != before;
        if entry.on_expire.is_empty() {
            s.active.remove(lease_id);
            self.inner.wake.notify_one();
        }
        Ok(removed)
    }

    pub fn bind_resource(&self, bindings: &ResourceLeaseBindings, resource_id: String, lease_id: &str, ttl_ms: u64, owner: Option<&RpcOwner>, on_expire: impl FnOnce() + Send + 'static, on_rollback: impl FnOnce()) -> Result<(), RpcError> {
        let (cb_bindings, cb_id) = (Arc::clone(bindings), resource_id.clone());
        let registration_id = match self.register(lease_id, ttl_ms, owner, move || {
            if let Ok(mut map) = cb_bindings.lock() { map.remove(&cb_id); }
            on_expire();
        }) {
            Ok(id) => id,
            Err(error) => { on_rollback(); return Err(error); }
        };
        let binding = ResourceLeaseBinding { lease_id: lease_id.to_string(), registration_id, owner: owner.cloned() };
        if bindings.lock().map(|mut m| m.insert(resource_id.clone(), binding)).is_err() {
            let _ = self.release_registration(lease_id, owner, registration_id);
            on_rollback();
            return Err(poison_error());
        }
        if !self.is_valid(lease_id, owner) {
            remove_binding(bindings, &resource_id, registration_id);
            on_rollback();
            return Err(expired_error());
        }
        Ok(())
    }

    pub fn unbind_resource(&self, bindings: &ResourceLeaseBindings, resource_id: &str, binding: &ResourceLeaseBinding) {
        remove_binding(bindings, resource_id, binding.registration_id);
        let _ = self.release_registration(&binding.lease_id, binding.owner.as_ref(), binding.registration_id);
    }
}

impl Drop for OperationLeaseRegistry { fn drop(&mut self) { self.shutdown(); } }

fn reaper_loop(inner: Arc<LeaseInner>) {
    loop {
        let cbs = {
            let Ok(mut s) = inner.state.lock() else { return; };
            loop {
                if inner.shutdown.load(Ordering::SeqCst) { return; }
                let now = Instant::now();
                let expired = s.drain_expired(now);
                if !expired.is_empty() { break expired; }
                let next = match s.active.values().map(|e| e.expires_at).min() {
                    Some(dl) => inner.wake.wait_timeout(s, dl.saturating_duration_since(now)).ok().map(|r| r.0),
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
    for cb in callbacks { let _ = std::panic::catch_unwind(std::panic::AssertUnwindSafe(cb)); }
}

fn validate_lease_id(lease_id: &str) -> Result<(), RpcError> {
    if lease_id.trim().is_empty() { Err(RpcError::new("rpc.invalidParams", "leaseId must not be empty")) } else { Ok(()) }
}

fn poison_error() -> RpcError { RpcError::new("worker.leaseRegistryFailed", "Lease registry lock poisoned.") }
fn expired_error() -> RpcError { RpcError::new("worker.leaseExpired", "Operation lease has expired or been revoked.") }
fn permission_denied_error() -> RpcError { RpcError::new("permission_denied", "Operation lease is owned by another caller.") }
fn now_ms() -> u64 { SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default().as_millis() as u64 }

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
    use std::time::{Duration, Instant};

    use serde_json::json;

    use super::OperationLeaseRegistry;
    use crate::capability::rpc::control::host::lifecycle::operation_lease::{renew_handler, revoke_handler};
    use crate::capability::rpc::request::{RpcOwner, RpcRequest};

    fn new_registry() -> Arc<OperationLeaseRegistry> {
        OperationLeaseRegistry::new(Arc::new(AtomicBool::new(false)))
    }

    fn owner(host: &str) -> RpcOwner { (host.into(), "artifact".into(), "artifact".into(), host.into()) }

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
        leases.register("short", 30, None, move || flag.store(true, Ordering::SeqCst)).unwrap();
        let deadline = Instant::now() + Duration::from_secs(2);
        while Instant::now() < deadline && !expired.load(Ordering::SeqCst) { std::thread::sleep(Duration::from_millis(5)); }
        assert!(expired.load(Ordering::SeqCst) && !leases.is_valid("short", None));
        assert_eq!(leases.renew("short", 5_000, None).unwrap_err().code, "worker.leaseExpired");
        assert_eq!(leases.register("short", 5_000, None, || {}).unwrap_err().code, "worker.leaseExpired");

        let calls = Arc::new(AtomicUsize::new(0));
        let counter = Arc::clone(&calls);
        leases.register("revoked", 60_000, None, move || { counter.fetch_add(1, Ordering::SeqCst); }).unwrap();
        let (renew_rpc, revoke_rpc) = (renew_handler(Arc::clone(&leases)), revoke_handler(Arc::clone(&leases)));
        assert!(renew_rpc.handle(&req("worker.operationLease.renew", json!({"leaseId": "revoked", "ttlMs": 60_000}), None)).unwrap()["expiresAtMs"].as_u64().unwrap() > 0);
        assert_eq!(revoke_rpc.handle(&req("worker.operationLease.revoke", json!({"leaseId": "revoked"}), None)).unwrap()["revoked"], true);
        assert_eq!(calls.load(Ordering::SeqCst), 1);
        assert_eq!(renew_rpc.handle(&req("worker.operationLease.renew", json!({"leaseId": "revoked", "ttlMs": 60_000}), None)).unwrap_err().code, "worker.leaseExpired");
        assert_eq!(leases.renew("unknown", 5_000, None).unwrap_err().code, "worker.leaseExpired");

        for i in 0..5_000 { assert!(!leases.revoke(&format!("unknown-{i}"), None).unwrap()); }
        assert_eq!(leases.register("revoked", 5_000, None, || {}).unwrap_err().code, "worker.leaseExpired");
        let reg = leases.register("unknown-0", 60_000, None, || {}).unwrap();
        assert!(leases.release_registration("unknown-0", None, reg).unwrap());
    }

    #[test]
    fn owner_isolation_and_partial_registration_release() {
        let leases = new_registry();
        let (peer_a, peer_b) = (owner("peer-a"), owner("peer-b"));
        let (c1, c2) = (Arc::new(AtomicBool::new(false)), Arc::new(AtomicBool::new(false)));
        let (f1, f2) = (Arc::clone(&c1), Arc::clone(&c2));
        let reg_a1 = leases.register("a-lease", 60_000, Some(&peer_a), move || f1.store(true, Ordering::SeqCst)).unwrap();
        let reg_a2 = leases.register("a-lease", 60_000, Some(&peer_a), move || f2.store(true, Ordering::SeqCst)).unwrap();
        let reg_ctrl = leases.register("ctrl-lease", 60_000, None, || {}).unwrap();
        assert_ne!(reg_a1, reg_a2);

        assert!(!leases.is_valid("a-lease", Some(&peer_b)) && !leases.is_valid("ctrl-lease", Some(&peer_b)));
        assert_eq!(leases.ensure_registerable("ctrl-lease", 5_000, Some(&peer_b)).unwrap_err().code, "permission_denied");
        assert_eq!(leases.register("a-lease", 5_000, Some(&peer_b), || {}).unwrap_err().code, "permission_denied");
        assert_eq!(leases.renew("a-lease", 5_000, Some(&peer_b)).unwrap_err().code, "permission_denied");
        assert_eq!(leases.revoke("a-lease", Some(&peer_b)).unwrap_err().code, "permission_denied");
        assert_eq!(leases.release_registration("a-lease", Some(&peer_b), reg_a1).unwrap_err().code, "permission_denied");
        assert_eq!(leases.release_registration("ctrl-lease", Some(&peer_a), reg_ctrl).unwrap_err().code, "permission_denied");
        assert_eq!(renew_handler(Arc::clone(&leases)).handle(&req("worker.operationLease.renew", json!({"leaseId": "a-lease", "ttlMs": 60_000}), Some(&peer_b))).unwrap_err().code, "permission_denied");
        assert_eq!(revoke_handler(Arc::clone(&leases)).handle(&req("worker.operationLease.revoke", json!({"leaseId": "ctrl-lease"}), Some(&peer_b))).unwrap_err().code, "permission_denied");

        assert!(leases.release_registration("a-lease", Some(&peer_a), reg_a1).unwrap());
        assert!(leases.is_valid("a-lease", Some(&peer_a)) && leases.revoke("a-lease", Some(&peer_a)).unwrap());
        assert!(!c1.load(Ordering::SeqCst) && c2.load(Ordering::SeqCst));
        assert!(leases.release_registration("ctrl-lease", None, reg_ctrl).unwrap() && !leases.is_valid("ctrl-lease", None));
        leases.shutdown();
    }
}
