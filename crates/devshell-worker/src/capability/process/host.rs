//! Instance-local process ownership and IPC server.
mod dispatch;
pub(super) mod launcher;
mod registry;
mod server;
mod stream;

pub(crate) use server::{endpoint, serve};

use super::output::CaptureBudget;
use super::protocol::Handshake;
use super::shell::ShellRuntime;
use crate::capability::execution::ExecutionConfig;
use crate::capability::rpc::lease::{OperationLeaseRegistry, ResourceLeaseBindings};
use crate::instance::sandbox::SecurityPolicy;
use crate::transport::endpoint::channel::LocalIpcStream;
use registry::Registry;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Condvar, Mutex};
use std::time::Duration;

struct Host {
    registry: Mutex<Registry>,
    leases: Arc<OperationLeaseRegistry>,
    terminal_leases: ResourceLeaseBindings,
    reserved_changed: Condvar,
    shell: ShellRuntime,
    execution: Option<ExecutionConfig>,
    policy: Arc<dyn SecurityPolicy>,
    instance_root: PathBuf,
    endpoint: PathBuf,
    stopped: AtomicBool,
    handshake: Handshake,
    capture_root: PathBuf,
    capture_budget: Arc<CaptureBudget>,
}

impl Host {
    pub(super) fn request_stop(&self) {
        self.stopped.store(true, Ordering::Release);
        // Self-connect to wake the blocking accept loop promptly without polling.
        let _ = LocalIpcStream::connect_with_timeout(&self.endpoint, Duration::from_millis(200));
    }
}
