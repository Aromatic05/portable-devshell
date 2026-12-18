use std::collections::BTreeMap;
use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::Value;

use crate::instance::InstanceName;
use crate::rpc::error::RpcError;

pub const WORKSPACE_ENV: &str = "DEVSHELL_MODEL_WORKSPACE";
pub const MAX_TERMINAL_NAME_LEN: usize = 64;
pub const MIN_TERMINAL_DIMENSION: u16 = 1;
pub const MAX_TERMINAL_DIMENSION: u16 = 1000;

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureBounds {
    pub source_bytes: usize,
    pub stored_bytes: usize,
    pub truncated: bool,
}

#[derive(Clone, Deserialize, Serialize)]
pub struct CaptureSnapshot {
    pub stdout: CaptureBounds,
    pub stderr: CaptureBounds,
}

pub fn validate_terminal_name(name: &str) -> Result<(), &'static str> {
    let bytes = name.as_bytes();
    if bytes.is_empty()
        || bytes.len() > MAX_TERMINAL_NAME_LEN
        || !bytes[0].is_ascii_alphanumeric()
        || !bytes[1..]
            .iter()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
    {
        return Err(
            "name must be 1-64 ASCII alphanumeric or ._- characters starting with alphanumeric",
        );
    }
    Ok(())
}

pub fn validate_terminal_dimensions(cols: u16, rows: u16) -> Result<(), &'static str> {
    if !(MIN_TERMINAL_DIMENSION..=MAX_TERMINAL_DIMENSION).contains(&cols) {
        return Err("cols must be between 1 and 1000");
    }
    if !(MIN_TERMINAL_DIMENSION..=MAX_TERMINAL_DIMENSION).contains(&rows) {
        return Err("rows must be between 1 and 1000");
    }
    Ok(())
}

pub type ProcessHostLease = Box<dyn Send>;

pub trait ProcessHostClientApi: Send + Sync {
    fn call_rpc(&self, method: &str, value: Value, timeout: Duration) -> Result<Value, RpcError>;
    fn call_retained_rpc(
        &self,
        method: &str,
        value: Value,
        timeout: Duration,
    ) -> Result<(Value, ProcessHostLease), RpcError>;
    fn list(&self) -> Result<Value, String>;
}

pub trait ProcessHostFactory: Send + Sync {
    fn ensure(&self, instance: &InstanceName) -> Result<Arc<dyn ProcessHostClientApi>, String>;
    fn connect(
        &self,
        instance: &InstanceName,
    ) -> Result<Option<Arc<dyn ProcessHostClientApi>>, String>;
}

pub type ResolvedExecutionEnv =
    Result<Option<BTreeMap<String, Option<String>>>, (&'static str, String)>;

pub trait ExecutionEnvResolver: Send + Sync {
    fn resolve_env(&self, cwd: &Path) -> ResolvedExecutionEnv;
}
