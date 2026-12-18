use std::path::{Path, PathBuf};

use crate::instance::sandbox::path::FilesystemCapability;

#[derive(Clone, Debug, Eq, PartialEq)]
pub enum SecurityMode {
    Disabled,
    Workspace,
}

#[derive(Clone, Debug, PartialEq)]
pub struct SecurityError {
    pub code: String,
    pub message: String,
    pub details: Option<serde_json::Value>,
}

impl SecurityError {
    pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
            details: None,
        }
    }
}

pub trait SecurityPolicy: Send + Sync {
    fn check_capability(&self, capability: FilesystemCapability) -> Result<(), SecurityError>;

    /// Explicit read-only allowlist for Worker-managed immutable real directories
    /// (such as committed directory Artifacts). Never consulted for writes.
    fn is_read_only_allowed_path(&self, _canonical: &Path) -> bool {
        false
    }
}

#[derive(Default)]
pub struct DisabledSecurityPolicy;

impl SecurityPolicy for DisabledSecurityPolicy {
    fn check_capability(&self, _capability: FilesystemCapability) -> Result<(), SecurityError> {
        Ok(())
    }
}

#[derive(Default)]
pub struct WorkspaceSecurityPolicy {
    read_only_roots: Vec<PathBuf>,
}

impl WorkspaceSecurityPolicy {
    pub fn with_read_only_roots(roots: Vec<PathBuf>) -> Self {
        let read_only_roots = roots
            .into_iter()
            .map(|root| std::fs::canonicalize(&root).unwrap_or(root))
            .collect();
        Self { read_only_roots }
    }
}

impl SecurityPolicy for WorkspaceSecurityPolicy {
    fn check_capability(&self, capability: FilesystemCapability) -> Result<(), SecurityError> {
        match capability {
            FilesystemCapability::AbsoluteRead | FilesystemCapability::AbsoluteWrite => {
                Err(SecurityError::new(
                    "security.denied",
                    "absolute filesystem access is denied in workspace security mode",
                ))
            }
            FilesystemCapability::WorkspaceRead
            | FilesystemCapability::WorkspaceWrite
            | FilesystemCapability::ProcessExecute => Ok(()),
        }
    }

    fn is_read_only_allowed_path(&self, canonical: &Path) -> bool {
        self.read_only_roots
            .iter()
            .any(|root| canonical == root || canonical.starts_with(root))
    }
}

pub fn build_security_policy(mode: SecurityMode) -> std::sync::Arc<dyn SecurityPolicy> {
    build_security_policy_with_read_only_roots(mode, Vec::new())
}

pub fn build_security_policy_with_read_only_roots(
    mode: SecurityMode,
    read_only_roots: Vec<PathBuf>,
) -> std::sync::Arc<dyn SecurityPolicy> {
    match mode {
        SecurityMode::Disabled => std::sync::Arc::new(DisabledSecurityPolicy),
        SecurityMode::Workspace => std::sync::Arc::new(
            WorkspaceSecurityPolicy::with_read_only_roots(read_only_roots),
        ),
    }
}
