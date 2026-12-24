use super::super::output::CaptureBudget;
use super::super::protocol::{
    self, CAP_TERMINAL_LEASE_OWNER, Handshake, PROTOCOL_VERSION, execution_identity,
};
use super::super::shell::ShellRuntime;
use super::{Host, Registry};
use crate::capability::execution::ExecutionConfig;
use crate::instance::InstanceName;
use crate::instance::sandbox::build_security_policy;
use crate::instance::storage::{InstanceLock, InstancePaths, ensure_dir, ensure_file_mode};
use crate::transport::endpoint::channel::{EndpointPaths, LocalIpcListener};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;
use uuid::Uuid;

const ORPHAN_CHECK_INTERVAL: Duration = Duration::from_millis(500);

#[cfg(unix)]
#[derive(Clone, Copy, Eq, PartialEq)]
struct FileIdentity {
    dev: u64,
    ino: u64,
}

#[cfg(unix)]
fn file_identity(path: &Path) -> Option<FileIdentity> {
    use std::os::unix::fs::MetadataExt;
    let metadata = std::fs::symlink_metadata(path).ok()?;
    Some(FileIdentity {
        dev: metadata.dev(),
        ino: metadata.ino(),
    })
}

pub(crate) fn endpoint(paths: &EndpointPaths) -> PathBuf {
    #[cfg(unix)]
    {
        paths.instance_runtime_dir.join("process.sock")
    }
    #[cfg(windows)]
    {
        PathBuf::from(format!("{}-process", paths.socket_file.display()))
    }
}

struct EndpointGuard {
    path: PathBuf,
    #[cfg(unix)]
    expected_identity: Option<FileIdentity>,
}

impl Drop for EndpointGuard {
    fn drop(&mut self) {
        #[cfg(unix)]
        if self.expected_identity.is_some() && file_identity(&self.path) != self.expected_identity {
            return;
        }
        let _ = crate::daemon::process::remove_ipc_endpoint_if_exists(&self.path);
    }
}

#[cfg(unix)]
fn host_bindings_orphaned(
    lock_path: &Path,
    lock_identity: Option<FileIdentity>,
    endpoint_path: &Path,
    endpoint_identity: Option<FileIdentity>,
) -> bool {
    (lock_identity.is_some() && file_identity(lock_path) != lock_identity)
        || (endpoint_identity.is_some() && file_identity(endpoint_path) != endpoint_identity)
}

#[cfg(not(unix))]
fn host_bindings_orphaned(lock_path: &Path) -> bool {
    !lock_path.exists()
}

pub(crate) fn serve(instance: &InstanceName) -> Result<(), String> {
    let paths = InstancePaths::resolve(instance)?;
    let endpoints = EndpointPaths::resolve(instance)?;
    ensure_dir(&paths.state_dir, 0o700)?;
    ensure_dir(&endpoints.instance_runtime_dir, 0o700)?;
    let lock_path = protocol::ownership_lock(&paths);
    let _lock = InstanceLock::acquire_path(&lock_path, true)?
        .ok_or_else(|| "process host already owns this instance".to_string())?;
    #[cfg(unix)]
    let lock_identity = file_identity(&lock_path);
    let endpoint = endpoint(&endpoints);
    crate::daemon::process::remove_ipc_endpoint_if_exists(&endpoint)?;
    let listener = LocalIpcListener::bind_private(&endpoint).map_err(|error| error.to_string())?;
    #[cfg(unix)]
    let endpoint_identity = file_identity(&endpoint);
    let _endpoint = EndpointGuard {
        path: endpoint.clone(),
        #[cfg(unix)]
        expected_identity: endpoint_identity,
    };
    ensure_file_mode(&endpoint, 0o600)?;
    #[cfg(unix)]
    listener
        .set_nonblocking(true)
        .map_err(|error| format!("failed to set Process Host listener nonblocking: {error}"))?;

    let security_mode = crate::daemon::process::read_security_mode_from_env();
    let host = Arc::new(Host {
        registry: Mutex::new(Registry::default()),
        leases: super::OperationLeaseRegistry::new(Arc::new(AtomicBool::new(false))),
        terminal_leases: crate::capability::rpc::lease::new_resource_lease_bindings(),
        reserved_changed: Condvar::new(),
        shell: ShellRuntime::detect().map_err(|error| error.message)?,
        execution: ExecutionConfig::from_env()?,
        policy: build_security_policy(security_mode.clone()),
        instance_root: paths.instance_root,
        endpoint,
        stopped: AtomicBool::new(false),
        capture_root: paths.state_dir.clone(),
        capture_budget: Arc::new(CaptureBudget::default()),
        handshake: Handshake {
            version: PROTOCOL_VERSION,
            pid: std::process::id(),
            instance: instance.as_str().to_owned(),
            generation: Uuid::new_v4().to_string(),
            execution_identity: execution_identity(&security_mode)?,
            capabilities: vec![CAP_TERMINAL_LEASE_OWNER.to_owned()],
        },
    });
    while !host.stopped.load(Ordering::Acquire) {
        match listener.accept_timeout(ORPHAN_CHECK_INTERVAL) {
            Ok(Some(channel)) => {
                if host.stopped.load(Ordering::Acquire) {
                    break;
                }
                channel.set_nonblocking(false).map_err(|error| {
                    format!("failed to set accepted Process Host stream blocking: {error}")
                })?;
                let host = Arc::clone(&host);
                std::thread::spawn(move || {
                    if let Err(error) = host.handle(channel) {
                        eprintln!("process host connection: {error}");
                    }
                });
            }
            Ok(None) => {
                #[cfg(unix)]
                let orphaned = host_bindings_orphaned(
                    &lock_path,
                    lock_identity,
                    &host.endpoint,
                    endpoint_identity,
                );
                #[cfg(not(unix))]
                let orphaned = host_bindings_orphaned(&lock_path);
                if orphaned {
                    let _ = host.retire();
                    host.stopped.store(true, Ordering::Release);
                    break;
                }
            }
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(error) => return Err(error.to_string()),
        }
    }
    Ok(())
}
