use super::super::protocol::{
    MAX_INPUT_BYTES, SpawnInput, TerminalLease, invalid, serialize, validate_dimensions,
    validate_terminal_name,
};
use super::super::resource::{ManagedProcess, SpawnSpec};
use super::Host;
use crate::capability::rpc::error::RpcError;
use crate::capability::rpc::lease::{OperationLeaseRegistry, ResourceLeaseBindings};
use crate::instance::sandbox::path::{
    FilesystemCapability, PathNamespace, normalize_requested_path, parse_requested_path,
    resolve_existing_target,
};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet, VecDeque};
use std::path::Path;
use std::sync::Arc;
use std::time::{Duration, Instant};
use uuid::Uuid;

const MAX_RESOURCES: usize = 64;

#[derive(Default)]
pub(super) struct Registry {
    pub(super) processes: BTreeMap<String, Arc<ManagedProcess>>,
    pub(super) order: VecDeque<String>,
    reserved: BTreeSet<String>,
    retiring: bool,
    // Named references transfer from a creating ToolCall to a committed Wait.
    wait_pins: BTreeMap<String, String>,
}

struct SpawnReservation<'a> {
    host: &'a Host,
    id: Option<String>,
}

impl SpawnReservation<'_> {
    fn disarm(&mut self) {
        self.id = None;
    }
}

impl Drop for SpawnReservation<'_> {
    fn drop(&mut self) {
        if let Some(id) = self.id.take() {
            let mut registry = self
                .host
                .registry
                .lock()
                .unwrap_or_else(|poisoned| poisoned.into_inner());
            if registry.reserved.remove(&id) {
                self.host.reserved_changed.notify_all();
            }
        }
    }
}

impl Host {
    pub(super) fn spawn(
        &self,
        mut input: SpawnInput,
        lease: Option<TerminalLease>,
    ) -> Result<(Value, Arc<ManagedProcess>), RpcError> {
        if let Some(lease) = &lease {
            if !input.tty || !input.interactive || input.id.is_some() {
                return Err(invalid("leased terminal requires a new interactive PTY"));
            }
            self.leases
                .ensure_registerable(&lease.lease_id, lease.ttl_ms, lease.owner.as_ref())?;
        }
        if input.command.trim().is_empty() && !input.interactive {
            return Err(invalid("command is required"));
        }
        if let Some(name) = input.name.as_deref() {
            validate_terminal_name(name).map_err(invalid)?;
        }
        if input
            .stdin
            .as_ref()
            .is_some_and(|text| text.len() > MAX_INPUT_BYTES)
        {
            return Err(invalid("initial stdin exceeds the input limit"));
        }
        self.policy
            .check_capability(FilesystemCapability::ProcessExecute)
            .map_err(crate::tool::ToolError::from)?;
        let workspace = match input.workspace.as_ref() {
            Some(path) if path.is_absolute() => path.canonicalize().map_err(io_error)?,
            Some(_) => return Err(invalid("workspace must be absolute")),
            None => {
                if !Path::new(&input.cwd).is_absolute() {
                    return Err(invalid("cwd must be absolute without a workspace"));
                }
                self.instance_root.clone()
            }
        };
        let raw = normalize_requested_path(&input.cwd)?;
        let requested = parse_requested_path(&raw)?;
        let (read, write) = match requested.namespace {
            PathNamespace::Workspace => (
                FilesystemCapability::WorkspaceRead,
                FilesystemCapability::WorkspaceWrite,
            ),
            PathNamespace::Absolute => (
                FilesystemCapability::AbsoluteRead,
                FilesystemCapability::AbsoluteWrite,
            ),
        };
        self.policy
            .check_capability(read)
            .and_then(|_| self.policy.check_capability(write))
            .map_err(crate::tool::ToolError::from)?;
        let cwd = resolve_existing_target(&workspace, &requested)?;
        if !cwd.metadata().map_err(io_error)?.is_dir() {
            return Err(invalid("cwd must be a directory"));
        }
        if input.interactive && !input.tty {
            return Err(invalid("interactive shell requires tty"));
        }
        if input.persistent && !input.interactive {
            return Err(invalid("persistent process requires interactive shell"));
        }
        let dimensions = if input.tty {
            let cols = input.cols.unwrap_or(80);
            let rows = input.rows.unwrap_or(24);
            validate_dimensions(cols, rows)?;
            Some((cols, rows))
        } else {
            if input.cols.is_some() || input.rows.is_some() {
                return Err(invalid("terminal dimensions require tty"));
            }
            None
        };
        if !input.prepared_env
            && let Some(execution) = self.execution.as_ref()
        {
            let mut env = execution
                .environment(cwd.access_path())
                .map_err(|error| RpcError::new("execution.providerFailed", error))?;
            env.append(&mut input.env);
            input.env = env;
        }

        let id = input
            .id
            .unwrap_or_else(|| format!("process-{}", Uuid::new_v4()));
        if !id
            .strip_prefix("process-")
            .is_some_and(|id| Uuid::parse_str(id).is_ok())
        {
            return Err(invalid("invalid process id"));
        }

        // Reserve the process ID and slot under the registry lock, then release
        // the lock before spawning OS processes, PTYs, and reader/writer threads.
        let mut evicted_ids = Vec::new();
        let reservation = (|| -> Result<SpawnReservation<'_>, RpcError> {
            let mut registry = self.registry.lock().map_err(lock_error)?;
            if registry.retiring {
                return Err(RpcError::new(
                    "process.retiring",
                    "process host is retiring",
                ));
            }
            if registry.processes.contains_key(&id) || registry.reserved.contains(&id) {
                return Err(RpcError::new(
                    "process.duplicateId",
                    "process id already exists",
                ));
            }
            while registry.processes.len() + registry.reserved.len() >= MAX_RESOURCES {
                // Live persistent terminals stay in "running" state across shell
                // respawns, so they are protected automatically. Once explicitly
                // closed (or permanently failed), their slot becomes reclaimable.
                let Some(index) = registry.order.iter().position(|existing| {
                    let process = &registry.processes[existing];
                    // A retained RPC owns an Arc until its caller finishes
                    // observing the task, including across capture pages.
                    Arc::strong_count(process) == 1
                        && !registry.wait_pins.values().any(|task| task == existing)
                        && process.descriptor().state != "running"
                }) else {
                    return Err(RpcError::new(
                        "process.resourceLimit",
                        "all process slots are active or retained",
                    ));
                };
                let evicted = registry
                    .order
                    .remove(index)
                    .expect("finished process index");
                registry.processes.remove(&evicted);
                evicted_ids.push(evicted);
            }
            registry.reserved.insert(id.clone());
            Ok(SpawnReservation {
                host: self,
                id: Some(id.clone()),
            })
        })();
        for evicted in evicted_ids {
            self.unbind_terminal_lease(&evicted);
        }
        let mut reservation = reservation?;

        let process = ManagedProcess::spawn(
            id.clone(),
            SpawnSpec {
                shell: &self.shell,
                command: &input.command,
                cwd: &cwd,
                env: &input.env,
                execution: self.execution.as_ref(),
                dimensions,
                interactive: input.interactive,
                persistent: input.persistent,
                name: input.name,
                stdin: input.stdin,
                keep_stdin: input.keep_stdin,
                workspace: input.workspace.map(|_| workspace),
                timeout_ms: input.timeout_ms,
                capture_root: &self.capture_root,
                capture_budget: Arc::clone(&self.capture_budget),
            },
        )?;
        // Bind before publishing the PTY, even if the opening Worker disconnected.
        let leased = lease.is_some();
        if let Some(lease) = lease {
            // A registration must not pin a finished process in the bounded registry.
            let weak = Arc::downgrade(&process);
            self.leases.bind_resource(
                &self.terminal_leases,
                id.clone(),
                &lease.lease_id,
                lease.ttl_ms,
                lease.owner.as_ref(),
                move || {
                    if let Some(process) = weak.upgrade()
                        && let Err(error) = process.kill()
                    {
                        eprintln!("terminal lease expiry: [{}] {}", error.code, error.message);
                    }
                },
                || {
                    let _ = process.kill();
                },
            )?;
            let (leases, bindings, term_id) = (
                Arc::clone(&self.leases),
                Arc::clone(&self.terminal_leases),
                id.clone(),
            );
            process.set_on_exit(move || unbind_terminal_lease(&leases, &bindings, &term_id));
        }
        let descriptor = match serialize(process.descriptor()) {
            Ok(value) => value,
            Err(error) => {
                if leased {
                    self.unbind_terminal_lease(&id);
                }
                let _ = process.kill();
                return Err(error);
            }
        };

        let retired = {
            let mut registry = match self.registry.lock() {
                Ok(guard) => guard,
                Err(poisoned) => {
                    if leased {
                        self.unbind_terminal_lease(&id);
                    }
                    let _ = process.kill();
                    return Err(lock_error(poisoned));
                }
            };
            if registry.retiring {
                true
            } else {
                registry.reserved.remove(&id);
                reservation.disarm();
                registry.order.push_back(id.clone());
                registry.processes.insert(id.clone(), Arc::clone(&process));
                self.reserved_changed.notify_all();
                false
            }
        };
        if retired {
            if leased {
                self.unbind_terminal_lease(&id);
            }
            let _ = process.kill();
            let _ = process.wait_done(Duration::from_secs(5));
            drop(reservation);
            return Err(RpcError::new(
                "process.retiring",
                "process host is retiring",
            ));
        }
        Ok((descriptor, process))
    }

    pub(super) fn unbind_terminal_lease(&self, id: &str) {
        unbind_terminal_lease(&self.leases, &self.terminal_leases, id);
    }

    pub(super) fn require(&self, id: &str) -> Result<Arc<ManagedProcess>, RpcError> {
        self.registry
            .lock()
            .map_err(lock_error)?
            .processes
            .get(id)
            .cloned()
            .ok_or_else(|| RpcError::new("process.notFound", format!("unknown process {id}")))
    }

    pub(super) fn pin_wait(&self, owner: String, id: String) -> Result<Value, RpcError> {
        let mut registry = self.registry.lock().map_err(lock_error)?;
        if !registry.processes.contains_key(&id) {
            return Err(RpcError::new(
                "process.notFound",
                format!("unknown process {id}"),
            ));
        }
        if registry
            .wait_pins
            .get(&owner)
            .is_some_and(|existing| existing != &id)
        {
            return Err(invalid("wait owner already holds another task"));
        }
        registry.wait_pins.insert(owner, id);
        Ok(serde_json::json!({"retained": true}))
    }

    pub(super) fn confirm_wait(&self, owner: &str, id: &str) -> Result<Value, RpcError> {
        let registry = self.registry.lock().map_err(lock_error)?;
        Ok(serde_json::json!({
            "retained": registry.wait_pins.get(owner).is_some_and(|task| task == id)
        }))
    }

    pub(super) fn reconcile_wait(&self, owners: Vec<String>) -> Result<Value, RpcError> {
        let mut registry = self.registry.lock().map_err(lock_error)?;
        let owners: std::collections::BTreeSet<_> = owners.into_iter().collect();
        registry.wait_pins.retain(|owner, _| owners.contains(owner));
        Ok(serde_json::json!({"reconciled": true}))
    }

    pub(super) fn retire(&self) -> Result<(), RpcError> {
        let processes = {
            let mut registry = self.registry.lock().map_err(lock_error)?;
            registry.retiring = true;
            registry.processes.values().cloned().collect::<Vec<_>>()
        };
        for process in &processes {
            process.kill()?;
        }
        let deadline = Instant::now() + Duration::from_secs(10);
        for process in processes {
            if !process.wait_done(deadline.saturating_duration_since(Instant::now()))? {
                return Err(RpcError::new(
                    "process.retireTimeout",
                    "a process has not finished draining",
                ));
            }
        }
        let registry = self.registry.lock().map_err(lock_error)?;
        let (registry, _) = self
            .reserved_changed
            .wait_timeout_while(
                registry,
                deadline.saturating_duration_since(Instant::now()),
                |registry| !registry.reserved.is_empty(),
            )
            .map_err(lock_error)?;
        if !registry.reserved.is_empty() {
            return Err(RpcError::new(
                "process.retireTimeout",
                "an in-flight process spawn has not finished draining",
            ));
        }
        Ok(())
    }
}

pub(super) fn lock_error<T>(_: std::sync::PoisonError<T>) -> RpcError {
    RpcError::new("process.internal", "process registry lock poisoned")
}

pub(super) fn io_error(error: std::io::Error) -> RpcError {
    RpcError::new("process.ioFailed", error.to_string())
}

fn unbind_terminal_lease(
    leases: &OperationLeaseRegistry,
    bindings: &ResourceLeaseBindings,
    id: &str,
) {
    let binding = bindings.lock().ok().and_then(|map| map.get(id).cloned());
    if let Some(binding) = binding {
        leases.unbind_resource(bindings, id, &binding);
    }
}
