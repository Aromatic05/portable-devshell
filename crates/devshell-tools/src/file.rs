pub mod edit;
pub mod model;
#[cfg(unix)]
pub mod observation;
pub mod read;
pub mod search;
pub mod state;

use std::collections::HashMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, Weak};

use devshell_worker_core::instance::sandbox::path::{
    FilesystemCapability, PathNamespace, RequestedPath, ResolvedEntry, ResolvedPath,
    create_parent_directories as create_sandbox_parent_directories, normalize_requested_path,
    parse_requested_path, resolve_create_candidate, resolve_create_target, resolve_entry,
    resolve_existing_target,
};
use crate::{ToolCall, ToolError};

pub struct FileToolState {
    pub(crate) glob_cursors: Mutex<state::CursorStore<search::glob::GlobContinuation>>,
    pub(crate) grep_cursors: Mutex<state::CursorStore<search::grep::GrepContinuation>>,
    pub context_snapshots: Mutex<state::ContextSnapshotStore>,
    snapshot_ordinal: AtomicU64,
    write_locks: Mutex<HashMap<PathBuf, Weak<Mutex<()>>>>,
}
impl FileToolState {
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            glob_cursors: Mutex::new(state::CursorStore::default()),
            grep_cursors: Mutex::new(state::CursorStore::default()),
            context_snapshots: Mutex::new(state::ContextSnapshotStore::default()),
            snapshot_ordinal: AtomicU64::new(1),
            write_locks: Mutex::new(HashMap::new()),
        })
    }

    pub fn next_snapshot_ordinal(&self) -> u64 {
        self.snapshot_ordinal.fetch_add(1, Ordering::Relaxed)
    }

    pub fn write_lock(&self, path: &Path) -> Arc<Mutex<()>> {
        let mut locks = self.write_locks.lock().unwrap();
        locks.retain(|_, lock| lock.strong_count() > 0);
        if let Some(lock) = locks.get(path).and_then(Weak::upgrade) {
            return lock;
        }
        let lock = Arc::new(Mutex::new(()));
        locks.insert(path.to_path_buf(), Arc::downgrade(&lock));
        lock
    }
}

pub fn requested_path(call: &ToolCall, raw: &str) -> Result<RequestedPath, ToolError> {
    if call.stateless {
        if !Path::new(raw).is_absolute() {
            return Err(ToolError::new(
                "file.invalidPath",
                "stateless mode requires an absolute Worker path",
            ));
        }
        return Ok(parse_requested_path(raw)?);
    }
    Ok(parse_requested_path(&normalize_requested_path(raw)?)?)
}

pub fn resolve_existing(
    call: &ToolCall,
    raw: &str,
    write: bool,
) -> Result<(RequestedPath, ResolvedPath), ToolError> {
    let requested = requested_path(call, raw)?;
    if write || requested.namespace != PathNamespace::Absolute {
        authorize(call, requested.namespace, write)?;
        let resolved = resolve_existing_target(&call.workspace, &requested)?;
        return Ok((requested, resolved));
    }
    let auth_error = authorize(call, requested.namespace, false).err();
    let resolved = match resolve_existing_target(&call.workspace, &requested) {
        Ok(resolved) => resolved,
        Err(err) => {
            if let Some(denied) = auth_error {
                return Err(denied);
            }
            return Err(err.into());
        }
    };
    if let Some(denied) = auth_error
        && !call.policy.is_read_only_allowed_path(&resolved.canonical)
    {
        return Err(denied);
    }
    Ok((requested, resolved))
}
pub fn resolve_create(
    call: &ToolCall,
    raw: &str,
) -> Result<(RequestedPath, ResolvedPath), ToolError> {
    let requested = requested_path(call, raw)?;
    authorize(call, requested.namespace, true)?;
    let resolved = resolve_create_target(&call.workspace, &requested)?;
    Ok((requested, resolved))
}

pub fn resolve_create_plan(
    call: &ToolCall,
    raw: &str,
) -> Result<(RequestedPath, PathBuf), ToolError> {
    let requested = requested_path(call, raw)?;
    authorize(call, requested.namespace, true)?;
    let canonical = resolve_create_candidate(&call.workspace, &requested)?;
    Ok((requested, canonical))
}

pub fn create_parent_directories(
    call: &ToolCall,
    requested: &RequestedPath,
) -> Result<(), ToolError> {
    authorize(call, requested.namespace, true)?;
    create_sandbox_parent_directories(&call.workspace, requested).map_err(ToolError::from)
}

pub fn resolve_info(
    call: &ToolCall,
    raw: &str,
) -> Result<(RequestedPath, ResolvedEntry), ToolError> {
    let requested = requested_path(call, raw)?;
    if requested.namespace != PathNamespace::Absolute {
        authorize(call, requested.namespace, false)?;
        let entry = resolve_entry(&call.workspace, &requested)?;
        return Ok((requested, entry));
    }
    let auth_error = authorize(call, requested.namespace, false).err();
    let entry = match resolve_entry(&call.workspace, &requested) {
        Ok(entry) => entry,
        Err(err) => {
            if let Some(denied) = auth_error {
                return Err(denied);
            }
            return Err(err.into());
        }
    };
    if let Some(denied) = auth_error {
        let allowed = match &entry {
            ResolvedEntry::Existing { target, .. } => std::fs::canonicalize(target.path())
                .ok()
                .is_some_and(|canonical| call.policy.is_read_only_allowed_path(&canonical)),
            ResolvedEntry::Missing => false,
        };
        if !allowed {
            return Err(denied);
        }
    }
    Ok((requested, entry))
}

pub fn authorize(call: &ToolCall, namespace: PathNamespace, write: bool) -> Result<(), ToolError> {
    let capability = match (namespace, write) {
        (PathNamespace::Workspace, false) => FilesystemCapability::WorkspaceRead,
        (PathNamespace::Workspace, true) => FilesystemCapability::WorkspaceWrite,
        (PathNamespace::Absolute, false) => FilesystemCapability::AbsoluteRead,
        (PathNamespace::Absolute, true) => FilesystemCapability::AbsoluteWrite,
    };
    call.policy.check_capability(capability).map_err(|error| {
        ToolError::new(error.code, error.message)
            .with_details(error.details.unwrap_or(serde_json::Value::Null))
    })
}

#[cfg(test)]
mod tests;
