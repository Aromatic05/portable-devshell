use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex, MutexGuard};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::json;

use crate::capability::rpc::error::RpcError;
use crate::capability::rpc::request::{RpcOwner, RpcRequestContext};
use crate::capability::terminal::TerminalManager;

pub const DEFAULT_OPERATION_LEASE_TTL_MS: u64 = 30_000;
const MAX_LEASE_TTL_MS: u64 = 24 * 60 * 60 * 1000;
const MAX_REVOKED_OR_EXPIRED_TOMBSTONES: usize = 4096;

type CleanupFn = Box<dyn FnOnce() + Send>;

#[derive(Clone, Debug)]
pub struct ResourceLeaseBinding {
    pub lease_id: String,
    pub registration_id: u64,
    pub owner: Option<RpcOwner>,
}
pub type ResourceLeaseBindings = Arc<Mutex<HashMap<String, ResourceLeaseBinding>>>;

pub fn new_resource_lease_bindings() -> ResourceLeaseBindings {
    Arc::new(Mutex::new(HashMap::new()))
}

pub fn resolve_lease_params(
    id: Option<String>,
    ttl: Option<u64>,
    ctx: Option<&RpcRequestContext>,
) -> (Option<String>, u64) {
    (
        id.or_else(|| ctx.and_then(|c| c.operation_lease_id.clone())),
        ttl.or_else(|| ctx.and_then(|c| c.lease_ttl_ms))
            .unwrap_or(DEFAULT_OPERATION_LEASE_TTL_MS),
    )
}

/// Normalize a transport `RpcOwner` `(source_host, source_port, dest_port, credential_id)`
/// to peer-credential scope `(source_host, "", "", credential_id)` so leases created on
/// one port (e.g. `artifact` or `terminal`) can be renewed/revoked from another port
/// (e.g. `core`) by the same authenticated peer while preserving the 4-tuple Process Host
/// wire shape.
pub fn lease_owner(owner: Option<&RpcOwner>) -> Option<RpcOwner> {
    owner.map(|(host, _, _, credential_id)| {
        (
            host.clone(),
            String::new(),
            String::new(),
            credential_id.clone(),
        )
    })
}

pub(crate) fn same_lease_owner(left: Option<&RpcOwner>, right: Option<&RpcOwner>) -> bool {
    match (left, right) {
        (Some(a), Some(b)) => a.0 == b.0 && a.3 == b.3,
        (None, None) => true,
        _ => false,
    }
}

pub fn lookup_owned_binding(
    bindings: &ResourceLeaseBindings,
    id: &str,
    owner: Option<&RpcOwner>,
) -> Result<Option<ResourceLeaseBinding>, RpcError> {
    let bound = bindings
        .lock()
        .map_err(|_| poison_error())?
        .get(id)
        .cloned();
    if bound
        .as_ref()
        .is_some_and(|b| !same_lease_owner(b.owner.as_ref(), owner))
    {
        return Err(permission_denied_error());
    }
    Ok(bound)
}

fn remove_binding(bindings: &ResourceLeaseBindings, id: &str, reg_id: u64) {
    if let Ok(mut map) = bindings.lock()
        && map.get(id).is_some_and(|b| b.registration_id == reg_id)
    {
        map.remove(id);
    }
}

struct LeaseEntry {
    owner: Option<RpcOwner>,
    expires_at: Instant,
    revoked: bool,
    on_expire: Vec<(u64, CleanupFn)>,
}

struct InFlightSpawn {
    owner: Option<RpcOwner>,
    count: usize,
    revoked: bool,
}

#[derive(Default)]
struct LeaseState {
    next_registration_id: u64,
    active: HashMap<String, LeaseEntry>,
    in_flight_spawns: HashMap<String, InFlightSpawn>,
    revoked_or_expired: HashSet<String>,
    revoked_or_expired_order: VecDeque<String>,
}

impl LeaseState {
    fn record_tombstone(&mut self, lease_id: &str) {
        if self.revoked_or_expired.insert(lease_id.to_string()) {
            self.revoked_or_expired_order
                .push_back(lease_id.to_string());
            while self.revoked_or_expired_order.len() > MAX_REVOKED_OR_EXPIRED_TOMBSTONES {
                if let Some(oldest) = self.revoked_or_expired_order.pop_front() {
                    self.revoked_or_expired.remove(&oldest);
                }
            }
        }
    }

    fn expire_lease(&mut self, lease_id: &str) -> Vec<CleanupFn> {
        let cbs = self
            .active
            .remove(lease_id)
            .map(|mut e| {
                e.revoked = true;
                e.on_expire.into_iter().map(|(_, cb)| cb).collect()
            })
            .unwrap_or_default();
        if let Some(in_flight) = self.in_flight_spawns.get_mut(lease_id) {
            in_flight.revoked = true;
        }
        self.record_tombstone(lease_id);
        cbs
    }

    fn drain_expired(&mut self, now: Instant) -> Vec<CleanupFn> {
        let ids: Vec<String> = self
            .active
            .iter()
            .filter_map(|(id, e)| (e.revoked || now >= e.expires_at).then(|| id.clone()))
            .collect();
        let mut cbs = Vec::new();
        for id in ids {
            cbs.extend(self.expire_lease(&id));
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
    terminals: Option<TerminalManager>,
}

impl OperationLeaseRegistry {
    pub fn new(shutdown: Arc<AtomicBool>) -> Arc<Self> {
        Self::start(shutdown, None)
    }

    pub(crate) fn start(
        shutdown: Arc<AtomicBool>,
        terminals: Option<TerminalManager>,
    ) -> Arc<Self> {
        let inner = Arc::new(LeaseInner {
            state: Mutex::new(LeaseState::default()),
            wake: Condvar::new(),
            shutdown,
        });
        let bg = Arc::clone(&inner);
        std::thread::spawn(move || reaper_loop(bg));
        Arc::new(Self { inner, terminals })
    }
    pub fn shutdown(&self) {
        let _guard = self.inner.state.lock();
        self.inner.shutdown.store(true, Ordering::SeqCst);
        self.inner.wake.notify_all();
    }
    fn lock(&self) -> Result<MutexGuard<'_, LeaseState>, RpcError> {
        self.inner.state.lock().map_err(|_| poison_error())
    }

    fn expire_local(&self, lease_id: &str) {
        let cbs = match self.inner.state.lock() {
            Ok(mut s) => {
                let cbs = s.expire_lease(lease_id);
                self.inner.wake.notify_one();
                cbs
            }
            Err(_) => return,
        };
        run_callbacks(cbs);
    }

    fn with_live<T>(
        &self,
        lease_id: &str,
        ttl_ms: u64,
        owner: Option<&RpcOwner>,
        op: impl FnOnce(&mut LeaseState, Instant, u64) -> Result<T, RpcError>,
    ) -> Result<T, RpcError> {
        validate_lease_id(lease_id)?;
        if ttl_ms == 0 {
            return Err(RpcError::new(
                "rpc.invalidParams",
                "ttlMs must be greater than zero",
            ));
        }
        let ttl_ms = ttl_ms.min(MAX_LEASE_TTL_MS);
        let expired = {
            let mut s = self.lock()?;
            if s.revoked_or_expired.contains(lease_id) {
                return Err(expired_error());
            }
            let now = Instant::now();
            if s.active
                .get(lease_id)
                .is_some_and(|e| e.revoked || now >= e.expires_at)
            {
                let cbs = s.expire_lease(lease_id);
                self.inner.wake.notify_one();
                cbs
            } else if s
                .active
                .get(lease_id)
                .is_some_and(|e| !same_lease_owner(e.owner.as_ref(), owner))
                || s.in_flight_spawns
                    .get(lease_id)
                    .is_some_and(|f| !same_lease_owner(f.owner.as_ref(), owner))
            {
                return Err(permission_denied_error());
            } else if s.in_flight_spawns.get(lease_id).is_some_and(|f| f.revoked) {
                return Err(expired_error());
            } else {
                return op(&mut s, now, ttl_ms);
            }
        };
        run_callbacks(expired);
        Err(expired_error())
    }

    // A lease can span both registries. Prepare state under lock, run Host IPC
    // without holding the mutex, then commit or roll back under a fresh lock.
    pub fn spawn_terminal<T>(
        &self,
        id: &str,
        ttl_ms: u64,
        owner: Option<&RpcOwner>,
        spawn: impl FnOnce(u64) -> Result<T, RpcError>,
    ) -> Result<T, RpcError> {
        let effective_ttl = self.with_live(id, ttl_ms, owner, |s, now, ttl_ms| {
            let entry = s
                .in_flight_spawns
                .entry(id.to_string())
                .or_insert_with(|| InFlightSpawn {
                    owner: lease_owner(owner),
                    count: 0,
                    revoked: false,
                });
            entry.count += 1;
            Ok(s.active.get(id).map_or(ttl_ms, |entry| {
                ttl_ms.max(entry.expires_at.duration_since(now).as_millis() as u64)
            }))
        })?;

        struct InFlightGuard<'a> {
            inner: &'a LeaseInner,
            lease_id: String,
            completed: bool,
        }
        impl Drop for InFlightGuard<'_> {
            fn drop(&mut self) {
                if self.completed {
                    return;
                }
                if let Ok(mut s) = self.inner.state.lock()
                    && let Some(entry) = s.in_flight_spawns.get_mut(&self.lease_id)
                {
                    entry.count = entry.count.saturating_sub(1);
                    if entry.count == 0 {
                        s.in_flight_spawns.remove(&self.lease_id);
                    }
                }
            }
        }

        let mut in_flight_guard = InFlightGuard {
            inner: &self.inner,
            lease_id: id.to_string(),
            completed: false,
        };

        let result = match spawn(effective_ttl) {
            Ok(result) => result,
            Err(err) => {
                if err.code == "worker.leaseExpired" {
                    self.expire_local(id);
                }
                return Err(err);
            }
        };

        let commit = {
            let mut s = self.lock()?;
            let in_flight_revoked = s
                .in_flight_spawns
                .get_mut(id)
                .map(|entry| {
                    let revoked = entry.revoked;
                    entry.count = entry.count.saturating_sub(1);
                    (revoked, entry.count == 0)
                })
                .map(|(revoked, remove)| {
                    if remove {
                        s.in_flight_spawns.remove(id);
                    }
                    revoked
                })
                .unwrap_or(false);
            in_flight_guard.completed = true;

            let now = Instant::now();
            if in_flight_revoked || s.revoked_or_expired.contains(id) {
                s.record_tombstone(id);
                Err((expired_error(), Vec::new()))
            } else if s
                .active
                .get(id)
                .is_some_and(|e| e.revoked || now >= e.expires_at)
            {
                let cbs = s.expire_lease(id);
                self.inner.wake.notify_one();
                Err((expired_error(), cbs))
            } else if s
                .active
                .get(id)
                .is_some_and(|e| !same_lease_owner(e.owner.as_ref(), owner))
            {
                Err((permission_denied_error(), Vec::new()))
            } else {
                if let Some(entry) = s.active.get_mut(id) {
                    let deadline = now + Duration::from_millis(effective_ttl);
                    if deadline > entry.expires_at {
                        entry.expires_at = deadline;
                        self.inner.wake.notify_one();
                    }
                }
                Ok(())
            }
        };

        match commit {
            Ok(()) => Ok(result),
            Err((err, cbs)) => {
                run_callbacks(cbs);
                if err.code == "worker.leaseExpired"
                    && let Some(manager) = self.terminals.clone()
                {
                    let _ = Self::revoke_terminals(&manager, id, owner);
                }
                Err(err)
            }
        }
    }

    pub fn update_terminal_lease(
        &self,
        id: &str,
        ttl_ms: u64,
        owner: Option<&RpcOwner>,
        extend: bool,
    ) -> Result<Option<u64>, RpcError> {
        self.with_live(id, ttl_ms, owner, |s, now, ttl_ms| {
            let Some(entry) = s.active.get_mut(id) else {
                return Ok(None);
            };
            let deadline = now + Duration::from_millis(ttl_ms);
            entry.expires_at = if extend {
                entry.expires_at.max(deadline)
            } else {
                deadline
            };
            self.inner.wake.notify_one();
            Ok(Some(entry.expires_at.duration_since(now).as_millis() as u64))
        })
    }

    fn sync_terminals(
        &self,
        manager: &TerminalManager,
        id: &str,
        ttl_ms: u64,
        owner: Option<&RpcOwner>,
        extend: bool,
    ) -> Result<Option<u64>, RpcError> {
        let result = manager
            .lease_rpc::<serde_json::Value>(
                "process.v1.terminalLeaseUpdate",
                json!({
                    "lease": { "leaseId": id, "ttlMs": ttl_ms, "owner": lease_owner(owner) },
                    "extend": extend,
                }),
            )
            .map(|value| {
                value.and_then(|v| {
                    v.as_u64()
                        .or_else(|| v.get("remainingMs").and_then(serde_json::Value::as_u64))
                })
            });
        if let Err(ref err) = result
            && err.code == "worker.leaseExpired"
        {
            self.expire_local(id);
        }
        result
    }

    fn revoke_terminals(
        manager: &TerminalManager,
        lease_id: &str,
        owner: Option<&RpcOwner>,
    ) -> Result<bool, RpcError> {
        Ok(manager
            .lease_rpc(
                "process.v1.terminalLeaseRevoke",
                json!({ "leaseId": lease_id, "owner": lease_owner(owner) }),
            )?
            .unwrap_or(false))
    }

    pub fn ensure_registerable(
        &self,
        lease_id: &str,
        ttl_ms: u64,
        owner: Option<&RpcOwner>,
    ) -> Result<(), RpcError> {
        self.with_live(lease_id, ttl_ms, owner, |_, _, _| Ok(()))
    }

    pub fn register(
        &self,
        lease_id: &str,
        ttl_ms: u64,
        owner: Option<&RpcOwner>,
        on_expire: impl FnOnce() + Send + 'static,
    ) -> Result<u64, RpcError> {
        let shared = if let Some(manager) = self.terminals.clone() {
            let ttl_ms = self.with_live(lease_id, ttl_ms, owner, |_, _, ttl_ms| Ok(ttl_ms))?;
            self.sync_terminals(&manager, lease_id, ttl_ms, owner, true)?
        } else {
            None
        };
        let result = self.with_live(lease_id, ttl_ms, owner, |s, now, ttl_ms| {
            s.next_registration_id = s.next_registration_id.wrapping_add(1).max(1);
            let reg_id = s.next_registration_id;
            let candidate = now + Duration::from_millis(shared.unwrap_or(ttl_ms));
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
                        owner: lease_owner(owner),
                        expires_at: candidate,
                        revoked: false,
                        on_expire: vec![(reg_id, Box::new(on_expire))],
                    },
                );
                self.inner.wake.notify_one();
            }
            Ok(reg_id)
        });
        if let Err(ref err) = result
            && err.code == "worker.leaseExpired"
            && shared.is_some()
            && let Some(manager) = self.terminals.clone()
        {
            let _ = Self::revoke_terminals(&manager, lease_id, owner);
        }
        result
    }

    pub fn renew(
        &self,
        lease_id: &str,
        ttl_ms: u64,
        owner: Option<&RpcOwner>,
    ) -> Result<u64, RpcError> {
        let hosted = if let Some(manager) = self.terminals.clone() {
            let ttl_ms = self.with_live(lease_id, ttl_ms, owner, |_, _, ttl_ms| Ok(ttl_ms))?;
            self.sync_terminals(&manager, lease_id, ttl_ms, owner, false)?
        } else {
            None
        };
        let result = self.with_live(lease_id, ttl_ms, owner, |s, now, ttl_ms| {
            if let Some(entry) = s.active.get_mut(lease_id) {
                entry.expires_at = now + Duration::from_millis(ttl_ms);
                self.inner.wake.notify_one();
            } else if hosted.is_none() {
                return Err(expired_error());
            }
            Ok(now_ms().saturating_add(ttl_ms))
        });
        if let Err(ref err) = result
            && err.code == "worker.leaseExpired"
            && hosted.is_some()
            && let Some(manager) = self.terminals.clone()
        {
            let _ = Self::revoke_terminals(&manager, lease_id, owner);
        }
        result
    }

    pub fn revoke(&self, lease_id: &str, owner: Option<&RpcOwner>) -> Result<bool, RpcError> {
        validate_lease_id(lease_id)?;
        let (local_revoked, cbs) = {
            let mut s = self.lock()?;
            if s.active
                .get(lease_id)
                .is_some_and(|e| !same_lease_owner(e.owner.as_ref(), owner))
                || s.in_flight_spawns
                    .get(lease_id)
                    .is_some_and(|f| !same_lease_owner(f.owner.as_ref(), owner))
            {
                return Err(permission_denied_error());
            }
            let in_flight_revoked = if let Some(in_flight) = s.in_flight_spawns.get_mut(lease_id) {
                let first = !in_flight.revoked;
                in_flight.revoked = true;
                first
            } else {
                false
            };
            if let Some(mut entry) = s.active.remove(lease_id) {
                entry.revoked = true;
                s.record_tombstone(lease_id);
                self.inner.wake.notify_one();
                (
                    true,
                    entry.on_expire.into_iter().map(|(_, cb)| cb).collect(),
                )
            } else if in_flight_revoked {
                s.record_tombstone(lease_id);
                (true, Vec::new())
            } else {
                (false, Vec::new())
            }
        };
        run_callbacks(cbs);
        let hosted = match self.terminals.clone() {
            Some(manager) => match Self::revoke_terminals(&manager, lease_id, owner) {
                Ok(hosted) => hosted,
                Err(err) => {
                    if err.code != "permission_denied" {
                        self.expire_local(lease_id);
                    }
                    return Err(err);
                }
            },
            None => false,
        };
        if hosted {
            self.expire_local(lease_id);
        }
        Ok(local_revoked || hosted)
    }

    pub fn is_valid(&self, lease_id: &str, owner: Option<&RpcOwner>) -> bool {
        self.inner.state.lock().ok().is_some_and(|s| {
            s.active.get(lease_id).is_some_and(|e| {
                same_lease_owner(e.owner.as_ref(), owner)
                    && !e.revoked
                    && Instant::now() < e.expires_at
            })
        })
    }

    pub fn release_registration(
        &self,
        lease_id: &str,
        owner: Option<&RpcOwner>,
        registration_id: u64,
    ) -> Result<bool, RpcError> {
        let mut s = self.lock()?;
        let Some(entry) = s.active.get_mut(lease_id) else {
            return Ok(false);
        };
        if !same_lease_owner(entry.owner.as_ref(), owner) {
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

    pub fn bind_resource(
        &self,
        bindings: &ResourceLeaseBindings,
        resource_id: String,
        lease_id: &str,
        ttl_ms: u64,
        owner: Option<&RpcOwner>,
        on_expire: impl FnOnce() + Send + 'static,
        on_rollback: impl FnOnce(),
    ) -> Result<(), RpcError> {
        let (cb_bindings, cb_id) = (Arc::clone(bindings), resource_id.clone());
        let registration_id = match self.register(lease_id, ttl_ms, owner, move || {
            if let Ok(mut map) = cb_bindings.lock() {
                map.remove(&cb_id);
            }
            on_expire();
        }) {
            Ok(id) => id,
            Err(error) => {
                on_rollback();
                return Err(error);
            }
        };
        let binding = ResourceLeaseBinding {
            lease_id: lease_id.to_string(),
            registration_id,
            owner: lease_owner(owner),
        };
        if bindings
            .lock()
            .map(|mut m| m.insert(resource_id.clone(), binding))
            .is_err()
        {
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

    pub fn unbind_resource(
        &self,
        bindings: &ResourceLeaseBindings,
        resource_id: &str,
        binding: &ResourceLeaseBinding,
    ) {
        remove_binding(bindings, resource_id, binding.registration_id);
        let _ = self.release_registration(
            &binding.lease_id,
            binding.owner.as_ref(),
            binding.registration_id,
        );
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

fn validate_lease_id(lease_id: &str) -> Result<(), RpcError> {
    if lease_id.trim().is_empty() {
        Err(RpcError::new(
            "rpc.invalidParams",
            "leaseId must not be empty",
        ))
    } else {
        Ok(())
    }
}

fn poison_error() -> RpcError {
    RpcError::new(
        "worker.leaseRegistryFailed",
        "Lease registry lock poisoned.",
    )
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
#[path = "lease_tests.rs"]
mod tests;
