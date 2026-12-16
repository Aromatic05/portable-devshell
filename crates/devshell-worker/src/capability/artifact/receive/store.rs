use std::collections::HashSet;
use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Component, Path, PathBuf};
use std::sync::{Arc, Mutex};

#[cfg(test)]
use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde::{Deserialize, Serialize};
use tempfile::Builder;
use uuid::Uuid;

use crate::capability::artifact::payload::{ArtifactPayloadDescriptor, ArtifactPayloadType};
use crate::capability::artifact::storage;
use crate::instance::sandbox::SecurityPolicy;
use crate::instance::sandbox::path::{
    FilesystemCapability, PathNamespace, ResolvedDirectory, ResolvedPath, ResolvedTarget,
    parse_requested_path, resolve_create_target,
};
use crate::tool::ToolError;

const METADATA_VERSION: u32 = 1;
const MAX_ACTIVE_RECEIVES: usize = 256;

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArtifactReceiveBeginInput {
    pub descriptor: ArtifactPayloadDescriptor,
    #[serde(default)]
    pub overwrite: bool,
    pub target_path: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactReceiveBeginResult {
    pub receive_id: String,
    pub next_offset_bytes: u64,
    #[cfg(test)]
    #[serde(skip)]
    pub temporary_path: PathBuf,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactReceiveWriteResult {
    pub receive_id: String,
    pub next_offset_bytes: u64,
    pub received_bytes: usize,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactReceiveFinishResult {
    pub receive_id: String,
    pub target_path: String,
    pub bytes: usize,
    pub blake3: String,
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
enum ArtifactReceivePhase {
    Receiving,
    Verifying,
    Committing,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ArtifactReceiveMetadata {
    version: u32,
    receive_id: String,
    descriptor: ArtifactPayloadDescriptor,
    overwrite: bool,
    target_path: PathBuf,
    #[serde(default)]
    workspace: Option<PathBuf>,
    #[serde(default)]
    requested_target_path: Option<String>,
    temporary_path: PathBuf,
    staged_path: Option<PathBuf>,
    backup_path: Option<PathBuf>,
    received_bytes: usize,
    phase: ArtifactReceivePhase,
}

#[derive(Clone, Debug)]
struct RestoredManifestEntry {
    entry_type: RestoredEntryType,
    relative_path: String,
    mode: u32,
    size: u64,
    modified_at_seconds: u64,
    content_blake3: Option<String>,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
enum RestoredEntryType {
    Directory,
    File,
}

pub struct ArtifactReceiveStore {
    root: PathBuf,
    guard: Mutex<ArtifactReceiveStoreState>,
}

struct ArtifactReceiveStoreState {
    active_receives: usize,
}

impl ArtifactReceiveStore {
    pub fn new(root: PathBuf) -> Result<Arc<Self>, ToolError> {
        crate::instance::storage::ensure_dir(&root, 0o700)
            .map_err(|error| ToolError::new("artifact.storageFailed", error))?;
        let store = Arc::new(Self {
            root,
            guard: Mutex::new(ArtifactReceiveStoreState { active_receives: 0 }),
        });
        {
            let _guard = store.lock()?;
            store.recover_locked()?;
        }
        Ok(store)
    }

    fn lock(&self) -> Result<std::sync::MutexGuard<'_, ArtifactReceiveStoreState>, ToolError> {
        self.guard
            .lock()
            .map_err(|_| ToolError::new("artifact.storageFailed", "receive lock poisoned"))
    }

    pub fn begin(
        &self,
        cancellation: &crate::tool::ToolCancellation,
        workspace: &Path,
        policy: &dyn SecurityPolicy,
        input: ArtifactReceiveBeginInput,
    ) -> Result<ArtifactReceiveBeginResult, ToolError> {
        cancellation.check()?;
        validate_descriptor(&input.descriptor)?;
        let requested = parse_requested_path(&input.target_path)?;
        let capability = match requested.namespace {
            PathNamespace::Workspace => FilesystemCapability::WorkspaceWrite,
            PathNamespace::Absolute => FilesystemCapability::AbsoluteWrite,
        };
        policy
            .check_capability(capability)
            .map_err(ToolError::from)?;
        let resolved_target = resolve_create_target(workspace, &requested)?;
        let target = resolved_target
            .target()
            .map_err(|error| ToolError::new("artifact.receiveFailed", error.to_string()))?;
        reject_symlink_target(&target)?;
        if target
            .metadata(false)
            .map_err(|error| ToolError::new("artifact.receiveFailed", error.to_string()))?
            .is_some()
            && !input.overwrite
        {
            return Err(ToolError::new(
                "artifact.targetExists",
                "artifact destination already exists",
            ));
        }
        let canonical_workspace = workspace
            .canonicalize()
            .map_err(|error| ToolError::new("artifact.receiveFailed", error.to_string()))?;

        let mut state = self.lock()?;
        if state.active_receives >= MAX_ACTIVE_RECEIVES {
            return Err(ToolError::new(
                "artifact.quotaExceeded",
                "artifact receive count limit exceeded",
            ));
        }
        let receive_id = Uuid::new_v4().to_string();
        let temporary = Builder::new()
            .prefix(&format!(".devshell-receive-{receive_id}-"))
            .suffix(".payload")
            .tempfile_in(&self.root)
            .map_err(|error| ToolError::new("artifact.receiveFailed", error.to_string()))?;
        let (_, temporary_path) = temporary
            .keep()
            .map_err(|error| ToolError::new("artifact.receiveFailed", error.error.to_string()))?;
        let metadata = ArtifactReceiveMetadata {
            version: METADATA_VERSION,
            receive_id: receive_id.clone(),
            descriptor: input.descriptor,
            overwrite: input.overwrite,
            target_path: resolved_target.canonical,
            workspace: Some(canonical_workspace),
            requested_target_path: Some(input.target_path),
            temporary_path: temporary_path.clone(),
            staged_path: None,
            backup_path: None,
            received_bytes: 0,
            phase: ArtifactReceivePhase::Receiving,
        };
        if let Err(error) = self.write_metadata(&metadata) {
            let _ = fs::remove_file(&temporary_path);
            return Err(error);
        }
        if let Err(error) = cancellation.check() {
            self.rollback_and_remove_locked(&metadata)?;
            return Err(error);
        }
        state.active_receives = state.active_receives.saturating_add(1);
        Ok(ArtifactReceiveBeginResult {
            receive_id,
            next_offset_bytes: 0,
            #[cfg(test)]
            temporary_path,
        })
    }

    #[cfg(test)]
    pub fn write(
        &self,
        receive_id: &str,
        offset_bytes: u64,
        content: String,
    ) -> Result<ArtifactReceiveWriteResult, ToolError> {
        let bytes = STANDARD.decode(content).map_err(|error| {
            ToolError::new(
                "artifact.payloadInvalid",
                format!("invalid base64 chunk: {error}"),
            )
        })?;
        self.write_bytes(receive_id, offset_bytes, &bytes)
    }

    pub(crate) fn write_bytes(
        &self,
        receive_id: &str,
        offset_bytes: u64,
        bytes: &[u8],
    ) -> Result<ArtifactReceiveWriteResult, ToolError> {
        validate_id(receive_id)?;
        let _guard = self.lock()?;
        let mut metadata = self.load_metadata(receive_id)?;
        if metadata.phase != ArtifactReceivePhase::Receiving {
            return Err(ToolError::new(
                "artifact.receiveStateConflict",
                "artifact receive is not accepting chunks",
            ));
        }
        if offset_bytes != metadata.received_bytes as u64 {
            return Err(ToolError::new(
                "artifact.receiveOffsetMismatch",
                format!(
                    "expected offset {}, received {offset_bytes}",
                    metadata.received_bytes
                ),
            ));
        }
        if metadata.received_bytes.saturating_add(bytes.len()) > metadata.descriptor.payload_bytes {
            return Err(ToolError::new(
                "artifact.payloadInvalid",
                "received payload exceeds declared size",
            ));
        }
        let mut file = OpenOptions::new()
            .write(true)
            .open(&metadata.temporary_path)
            .map_err(|error| ToolError::new("artifact.receiveFailed", error.to_string()))?;
        file.seek(SeekFrom::Start(offset_bytes))
            .map_err(|error| ToolError::new("artifact.receiveFailed", error.to_string()))?;
        file.write_all(bytes)
            .map_err(|error| ToolError::new("artifact.receiveFailed", error.to_string()))?;
        file.sync_data()
            .map_err(|error| ToolError::new("artifact.receiveFailed", error.to_string()))?;
        metadata.received_bytes = metadata.received_bytes.saturating_add(bytes.len());
        self.write_metadata(&metadata)?;
        Ok(ArtifactReceiveWriteResult {
            receive_id: receive_id.to_string(),
            next_offset_bytes: metadata.received_bytes as u64,
            received_bytes: metadata.received_bytes,
        })
    }

    pub(crate) fn received_bytes(&self, receive_id: &str) -> Result<u64, ToolError> {
        validate_id(receive_id)?;
        let _guard = self.lock()?;
        let metadata = self.load_metadata(receive_id)?;
        if metadata.phase != ArtifactReceivePhase::Receiving {
            return Err(ToolError::new(
                "artifact.receiveStateConflict",
                "artifact receive is not accepting direct chunks",
            ));
        }
        Ok(metadata.received_bytes as u64)
    }

    #[cfg(test)]
    pub fn finish(&self, receive_id: &str) -> Result<ArtifactReceiveFinishResult, ToolError> {
        self.finish_cancellable(receive_id, &crate::tool::ToolCancellation::default(), None)
    }

    pub fn finish_cancellable(
        &self,
        receive_id: &str,
        cancellation: &crate::tool::ToolCancellation,
        lease_check: Option<&dyn Fn() -> Result<(), ToolError>>,
    ) -> Result<ArtifactReceiveFinishResult, ToolError> {
        validate_id(receive_id)?;
        let mut state = self.lock()?;
        let mut metadata = self.load_metadata(receive_id)?;
        if metadata.phase != ArtifactReceivePhase::Receiving {
            return Err(ToolError::new(
                "artifact.receiveStateConflict",
                "artifact receive cannot be finished from its current state",
            ));
        }
        if metadata.received_bytes != metadata.descriptor.payload_bytes {
            return Err(ToolError::new(
                "artifact.payloadInvalid",
                format!(
                    "received {} bytes but expected {}",
                    metadata.received_bytes, metadata.descriptor.payload_bytes
                ),
            ));
        }
        if let Err(error) = check_commit_gate(cancellation, lease_check) {
            if self.rollback_and_remove_locked(&metadata).is_ok() {
                state.active_receives = state.active_receives.saturating_sub(1);
            }
            return Err(error);
        }
        metadata.phase = ArtifactReceivePhase::Verifying;
        self.write_metadata(&metadata)?;
        let (bytes, blake3) = hash_file(&metadata.temporary_path)?;
        if bytes != metadata.descriptor.payload_bytes
            || blake3 != metadata.descriptor.payload_blake3
        {
            return Err(ToolError::new(
                "artifact.payloadInvalid",
                "received payload checksum does not match descriptor",
            ));
        }
        if let Err(error) = check_commit_gate(cancellation, lease_check) {
            if self.rollback_and_remove_locked(&metadata).is_ok() {
                state.active_receives = state.active_receives.saturating_sub(1);
            }
            return Err(error);
        }

        let resolved_target = self.rebind_target(&metadata)?;
        let target = resolved_target
            .target()
            .map_err(|error| ToolError::new("artifact.receiveFailed", error.to_string()))?;
        let staged_name = receive_staged_name(&metadata);
        let staged = target
            .sibling(&staged_name)
            .map_err(|error| ToolError::new("artifact.receiveFailed", error.to_string()))?;
        let canonical_staged_path = sibling_path(&metadata.target_path, &staged_name)?;
        metadata.staged_path = Some(canonical_staged_path);
        self.write_metadata(&metadata)?;
        staged
            .remove()
            .map_err(|error| ToolError::new("artifact.receiveFailed", error.to_string()))?;

        match metadata.descriptor.payload_type {
            ArtifactPayloadType::DirectoryArchive => {
                staged
                    .create_dir()
                    .map_err(|error| ToolError::new("artifact.receiveFailed", error.to_string()))?;
                let staged_directory = staged
                    .open_directory()
                    .map_err(|error| ToolError::new("artifact.receiveFailed", error.to_string()))?;
                if let Err(error) = extract_directory(&metadata, &staged_directory) {
                    let _ = staged.remove();
                    return Err(error);
                }
            }
            ArtifactPayloadType::Stdout
            | ArtifactPayloadType::Stderr
            | ArtifactPayloadType::File => copy_payload_file(&metadata.temporary_path, &staged)?,
        }

        if let Err(error) = check_commit_gate(cancellation, lease_check) {
            if self.rollback_and_remove_locked(&metadata).is_ok() {
                state.active_receives = state.active_receives.saturating_sub(1);
            }
            return Err(error);
        }
        if let Err(error) =
            self.commit_locked(&mut metadata, &staged, &target, cancellation, lease_check)
        {
            if is_commit_gate_error(&error) && self.rollback_and_remove_locked(&metadata).is_ok() {
                state.active_receives = state.active_receives.saturating_sub(1);
            }
            return Err(error);
        }
        // Once the irreversible rename/link succeeds, never return cancelled.
        let target_path = metadata.target_path.display().to_string();
        let _ = fs::remove_file(&metadata.temporary_path);
        let _ = fs::remove_file(self.metadata_path(receive_id));
        state.active_receives = state.active_receives.saturating_sub(1);
        Ok(ArtifactReceiveFinishResult {
            receive_id: receive_id.to_string(),
            target_path,
            bytes,
            blake3,
        })
    }

    pub fn abort(&self, receive_id: &str) -> Result<(), ToolError> {
        validate_id(receive_id)?;
        let mut state = self.lock()?;
        let metadata = match self.load_metadata(receive_id) {
            Ok(metadata) => metadata,
            Err(error) if error.code == "artifact.receiveNotFound" => return Ok(()),
            Err(error) => return Err(error),
        };
        self.rollback_and_remove_locked(&metadata)?;
        state.active_receives = state.active_receives.saturating_sub(1);
        Ok(())
    }

    fn commit_locked(
        &self,
        metadata: &mut ArtifactReceiveMetadata,
        source: &ResolvedTarget,
        target: &ResolvedTarget,
        cancellation: &crate::tool::ToolCancellation,
        lease_check: Option<&dyn Fn() -> Result<(), ToolError>>,
    ) -> Result<(), ToolError> {
        reject_symlink_target(target)?;
        let target_metadata = target
            .metadata(false)
            .map_err(|error| ToolError::new("artifact.commitFailed", error.to_string()))?;
        let target_exists = target_metadata.is_some();
        if target_exists && !metadata.overwrite {
            return Err(ToolError::new(
                "artifact.targetExists",
                "artifact destination already exists",
            ));
        }
        metadata.phase = ArtifactReceivePhase::Committing;

        let incoming_directory =
            metadata.descriptor.payload_type == ArtifactPayloadType::DirectoryArchive;
        let direct_file_replace = target_metadata.is_some_and(|metadata| metadata.is_file())
            && metadata.overwrite
            && !incoming_directory;
        if direct_file_replace {
            self.write_metadata(metadata)?;
            check_commit_gate(cancellation, lease_check)?;
            source
                .rename_to(target)
                .map_err(|error| ToolError::new("artifact.commitFailed", error.to_string()))?;
            target
                .sync_parent()
                .map_err(|error| ToolError::new("artifact.commitFailed", error.to_string()))?;
            return Ok(());
        }

        if target_exists {
            let backup_name = format!(".devshell-receive-{}.backup", metadata.receive_id);
            let backup = target
                .sibling(&backup_name)
                .map_err(|error| ToolError::new("artifact.commitFailed", error.to_string()))?;
            backup
                .remove()
                .map_err(|error| ToolError::new("artifact.commitFailed", error.to_string()))?;
            metadata.backup_path = Some(sibling_path(&metadata.target_path, &backup_name)?);
            self.write_metadata(metadata)?;
            check_commit_gate(cancellation, lease_check)?;
            target
                .rename_to(&backup)
                .map_err(|error| ToolError::new("artifact.commitFailed", error.to_string()))?;
            if let Err(error) = check_commit_gate(cancellation, lease_check) {
                if backup.rename_to(target).is_ok() {
                    metadata.backup_path = None;
                }
                return Err(error);
            }
            if let Err(error) = source.rename_to(target) {
                let _ = backup.rename_to(target);
                return Err(ToolError::new("artifact.commitFailed", error.to_string()));
            }
            target
                .sync_parent()
                .map_err(|error| ToolError::new("artifact.commitFailed", error.to_string()))?;
            backup
                .remove()
                .map_err(|error| ToolError::new("artifact.commitFailed", error.to_string()))?;
            metadata.backup_path = None;
            return Ok(());
        }

        self.write_metadata(metadata)?;
        check_commit_gate(cancellation, lease_check)?;
        if incoming_directory || metadata.overwrite {
            source
                .rename_to(target)
                .map_err(|error| ToolError::new("artifact.commitFailed", error.to_string()))?;
        } else {
            source.hard_link_to(target).map_err(|error| {
                if error.kind() == std::io::ErrorKind::AlreadyExists {
                    ToolError::new(
                        "artifact.targetExists",
                        "artifact destination already exists",
                    )
                } else {
                    ToolError::new("artifact.commitFailed", error.to_string())
                }
            })?;
            source
                .remove()
                .map_err(|error| ToolError::new("artifact.commitFailed", error.to_string()))?;
        }
        target
            .sync_parent()
            .map_err(|error| ToolError::new("artifact.commitFailed", error.to_string()))
    }

    fn rebind_target(&self, metadata: &ArtifactReceiveMetadata) -> Result<ResolvedPath, ToolError> {
        let workspace = metadata.workspace.as_deref().ok_or_else(|| {
            ToolError::retryable(
                "artifact.targetChanged",
                "artifact destination cannot be safely rebound",
            )
        })?;
        let raw = metadata.requested_target_path.as_deref().ok_or_else(|| {
            ToolError::retryable(
                "artifact.targetChanged",
                "artifact destination cannot be safely rebound",
            )
        })?;
        let requested = parse_requested_path(raw)
            .map_err(|error| ToolError::retryable("artifact.targetChanged", error.message))?;
        let resolved = resolve_create_target(workspace, &requested)
            .map_err(|error| ToolError::retryable("artifact.targetChanged", error.message))?;
        if resolved.canonical != metadata.target_path {
            return Err(ToolError::retryable(
                "artifact.targetChanged",
                "artifact destination changed after the receive began",
            ));
        }
        Ok(resolved)
    }

    fn recover_locked(&self) -> Result<(), ToolError> {
        for path in storage::json_files(&self.root)? {
            let metadata = fs::read(&path)
                .ok()
                .and_then(|bytes| serde_json::from_slice::<ArtifactReceiveMetadata>(&bytes).ok());
            let Some(metadata) = metadata else {
                let _ = fs::remove_file(&path);
                continue;
            };
            self.rollback_and_remove_locked(&metadata)?;
        }
        Ok(())
    }

    fn rollback_and_remove_locked(
        &self,
        metadata: &ArtifactReceiveMetadata,
    ) -> Result<(), ToolError> {
        let rebound = match (&metadata.workspace, &metadata.requested_target_path) {
            (Some(_), Some(_)) => match self.rebind_target(metadata) {
                Ok(resolved) => resolved,
                Err(_)
                    if metadata.phase != ArtifactReceivePhase::Committing
                        && metadata.backup_path.is_none()
                        && metadata.staged_path.is_none() =>
                {
                    let _ = fs::remove_file(&metadata.temporary_path);
                    let _ = fs::remove_file(self.metadata_path(&metadata.receive_id));
                    return Ok(());
                }
                Err(error) => {
                    return Err(ToolError::new(
                        "artifact.recoveryFailed",
                        format!(
                            "artifact destination cannot be safely rebound; recovery state was preserved: {}",
                            error.message,
                        ),
                    ));
                }
            },
            _ => {
                return Err(ToolError::new(
                    "artifact.recoveryFailed",
                    "artifact recovery metadata is incomplete; recovery state was preserved",
                ));
            }
        };
        let target = rebound
            .target()
            .map_err(|error| ToolError::new("artifact.recoveryFailed", error.to_string()))?;
        if metadata.backup_path.is_some() {
            let backup = target
                .sibling(&format!(".devshell-receive-{}.backup", metadata.receive_id))
                .map_err(|error| ToolError::new("artifact.recoveryFailed", error.to_string()))?;
            let target_exists = target
                .metadata(false)
                .map_err(|error| ToolError::new("artifact.recoveryFailed", error.to_string()))?
                .is_some();
            let backup_exists = backup
                .metadata(false)
                .map_err(|error| ToolError::new("artifact.recoveryFailed", error.to_string()))?
                .is_some();
            if backup_exists && !target_exists {
                backup.rename_to(&target).map_err(|error| {
                    ToolError::new("artifact.recoveryFailed", error.to_string())
                })?;
            } else if backup_exists && target_exists {
                backup.remove().map_err(|error| {
                    ToolError::new("artifact.recoveryFailed", error.to_string())
                })?;
            }
        }
        if metadata.staged_path.is_some() {
            let staged = target
                .sibling(&receive_staged_name(metadata))
                .map_err(|error| ToolError::new("artifact.recoveryFailed", error.to_string()))?;
            staged
                .remove()
                .map_err(|error| ToolError::new("artifact.recoveryFailed", error.to_string()))?;
        }
        let _ = fs::remove_file(&metadata.temporary_path);
        let _ = fs::remove_file(self.metadata_path(&metadata.receive_id));
        Ok(())
    }

    fn load_metadata(&self, receive_id: &str) -> Result<ArtifactReceiveMetadata, ToolError> {
        storage::read_json(
            &self.metadata_path(receive_id),
            "artifact.receiveNotFound",
            "artifact receive is unavailable",
            "artifact receive metadata is invalid",
            |metadata: &ArtifactReceiveMetadata| {
                metadata.version == METADATA_VERSION && metadata.receive_id == receive_id
            },
        )
    }

    fn write_metadata(&self, metadata: &ArtifactReceiveMetadata) -> Result<(), ToolError> {
        storage::write_json(
            &self.root,
            &self.metadata_path(&metadata.receive_id),
            "receive-metadata-",
            metadata,
        )
    }

    fn metadata_path(&self, receive_id: &str) -> PathBuf {
        self.root.join(format!("{receive_id}.json"))
    }
}

fn check_commit_gate(
    cancellation: &crate::tool::ToolCancellation,
    lease_check: Option<&dyn Fn() -> Result<(), ToolError>>,
) -> Result<(), ToolError> {
    cancellation.check()?;
    if let Some(check) = lease_check {
        check()?;
    }
    Ok(())
}

fn is_commit_gate_error(error: &ToolError) -> bool {
    matches!(error.code.as_str(), "tool.cancelled" | "artifact.leaseExpired")
}

fn extract_directory(
    metadata: &ArtifactReceiveMetadata,
    staged: &ResolvedDirectory,
) -> Result<(), ToolError> {
    let file = File::open(&metadata.temporary_path)
        .map_err(|error| ToolError::new("artifact.receiveFailed", error.to_string()))?;
    let decoder = zstd::stream::read::Decoder::new(file)
        .map_err(|error| ToolError::new("artifact.payloadInvalid", error.to_string()))?;
    let mut archive = tar::Archive::new(decoder);
    let mut entries = Vec::new();
    let mut seen = HashSet::new();
    let mut logical_bytes = 0usize;
    let mut directory_metadata = Vec::new();

    for entry in archive
        .entries()
        .map_err(|error| ToolError::new("artifact.payloadInvalid", error.to_string()))?
    {
        let mut entry =
            entry.map_err(|error| ToolError::new("artifact.payloadInvalid", error.to_string()))?;
        let entry_type = entry.header().entry_type();
        let restored_type = if entry_type.is_dir() {
            RestoredEntryType::Directory
        } else if entry_type.is_file() {
            RestoredEntryType::File
        } else {
            return Err(ToolError::new(
                "artifact.directoryUnsafe",
                "directory archive contains unsupported entry type",
            ));
        };
        let path = entry
            .path()
            .map_err(|error| ToolError::new("artifact.payloadInvalid", error.to_string()))?
            .into_owned();
        validate_archive_path(&path)?;
        let relative_path = path
            .to_str()
            .ok_or_else(|| {
                ToolError::new(
                    "artifact.directoryUnsafe",
                    "archive contains non-UTF-8 path",
                )
            })?
            .replace(std::path::MAIN_SEPARATOR, "/");
        if !seen.insert(relative_path.clone()) {
            return Err(ToolError::new(
                "artifact.directoryUnsafe",
                format!("archive contains duplicate entry: {relative_path}"),
            ));
        }
        let mode = entry
            .header()
            .mode()
            .map_err(|error| ToolError::new("artifact.payloadInvalid", error.to_string()))?
            & 0o777;
        let modified_at_seconds = entry
            .header()
            .mtime()
            .map_err(|error| ToolError::new("artifact.payloadInvalid", error.to_string()))?;
        let size = entry
            .header()
            .size()
            .map_err(|error| ToolError::new("artifact.payloadInvalid", error.to_string()))?;
        if restored_type == RestoredEntryType::Directory {
            if size != 0 {
                return Err(ToolError::new(
                    "artifact.payloadInvalid",
                    "directory archive entry has non-zero size",
                ));
            }
            staged
                .create_dir_all(&path)
                .map_err(|error| ToolError::new("artifact.receiveFailed", error.to_string()))?;
            directory_metadata.push((
                path.clone(),
                mode,
                modified_at_seconds,
                relative_path.clone(),
            ));
            entries.push(RestoredManifestEntry {
                entry_type: restored_type,
                relative_path,
                mode,
                size,
                modified_at_seconds,
                content_blake3: None,
            });
            continue;
        }

        if let Some(parent) = path.parent() {
            staged
                .create_dir_all(parent)
                .map_err(|error| ToolError::new("artifact.receiveFailed", error.to_string()))?;
        }
        let mut output = staged
            .create_file_new(&path)
            .map_err(|error| ToolError::new("artifact.receiveFailed", error.to_string()))?;
        let mut hasher = blake3::Hasher::new();
        let mut written = 0u64;
        let mut buffer = [0u8; 64 * 1024];
        loop {
            let count = entry
                .read(&mut buffer)
                .map_err(|error| ToolError::new("artifact.payloadInvalid", error.to_string()))?;
            if count == 0 {
                break;
            }
            output
                .write_all(&buffer[..count])
                .map_err(|error| ToolError::new("artifact.receiveFailed", error.to_string()))?;
            hasher.update(&buffer[..count]);
            written = written.saturating_add(count as u64);
        }
        if written != size {
            return Err(ToolError::new(
                "artifact.payloadInvalid",
                format!("archive entry size mismatch: {relative_path}"),
            ));
        }
        output
            .sync_all()
            .map_err(|error| ToolError::new("artifact.receiveFailed", error.to_string()))?;
        drop(output);
        staged.set_permissions(&path, mode).map_err(|error| {
            ToolError::new(
                "artifact.receiveFailed",
                format!("failed to set mode for {}: {error}", path.display()),
            )
        })?;
        staged
            .set_modified_time(&path, modified_at_seconds as i64)
            .map_err(|error| {
                ToolError::new(
                    "artifact.receiveFailed",
                    format!("failed to set mtime for {}: {error}", path.display()),
                )
            })?;
        logical_bytes = logical_bytes.saturating_add(size as usize);
        entries.push(RestoredManifestEntry {
            entry_type: restored_type,
            relative_path,
            mode,
            size,
            modified_at_seconds,
            content_blake3: Some(hasher.finalize().to_hex().to_string()),
        });
    }

    directory_metadata.sort_by(|left, right| {
        right
            .3
            .matches('/')
            .count()
            .cmp(&left.3.matches('/').count())
    });
    for (path, mode, modified_at_seconds, _) in directory_metadata {
        staged.set_permissions(&path, mode).map_err(|error| {
            ToolError::new(
                "artifact.receiveFailed",
                format!(
                    "failed to set directory mode for {}: {error}",
                    path.display()
                ),
            )
        })?;
        staged
            .set_modified_time(&path, modified_at_seconds as i64)
            .map_err(|error| {
                ToolError::new(
                    "artifact.receiveFailed",
                    format!(
                        "failed to set directory mtime for {}: {error}",
                        path.display()
                    ),
                )
            })?;
    }

    entries.sort_by(|left, right| {
        left.relative_path
            .as_bytes()
            .cmp(right.relative_path.as_bytes())
    });
    let manifest_blake3 = hash_manifest(&entries);
    let descriptor = &metadata.descriptor;
    if descriptor.entry_count != Some(entries.len())
        || descriptor.logical_bytes != Some(logical_bytes)
        || descriptor.manifest_blake3.as_deref() != Some(manifest_blake3.as_str())
    {
        return Err(ToolError::new(
            "artifact.payloadInvalid",
            "restored directory manifest does not match descriptor",
        ));
    }
    sync_tree(staged)?;
    Ok(())
}

fn hash_manifest(entries: &[RestoredManifestEntry]) -> String {
    let mut hasher = blake3::Hasher::new();
    for entry in entries {
        hasher.update(&[match entry.entry_type {
            RestoredEntryType::Directory => 0,
            RestoredEntryType::File => 1,
        }]);
        let path = entry.relative_path.as_bytes();
        hasher.update(&(path.len() as u64).to_be_bytes());
        hasher.update(path);
        hasher.update(&entry.mode.to_be_bytes());
        hasher.update(&entry.size.to_be_bytes());
        hasher.update(&entry.modified_at_seconds.to_be_bytes());
        match &entry.content_blake3 {
            Some(value) => {
                hasher.update(&(value.len() as u64).to_be_bytes());
                hasher.update(value.as_bytes());
            }
            None => {
                hasher.update(&0u64.to_be_bytes());
            }
        }
    }
    hasher.finalize().to_hex().to_string()
}

fn hash_file(path: &Path) -> Result<(usize, String), ToolError> {
    let mut file = File::open(path)
        .map_err(|error| ToolError::new("artifact.receiveFailed", error.to_string()))?;
    let mut hasher = blake3::Hasher::new();
    let mut bytes = 0usize;
    let mut buffer = [0u8; 64 * 1024];
    loop {
        let count = file
            .read(&mut buffer)
            .map_err(|error| ToolError::new("artifact.receiveFailed", error.to_string()))?;
        if count == 0 {
            break;
        }
        hasher.update(&buffer[..count]);
        bytes = bytes.saturating_add(count);
    }
    Ok((bytes, hasher.finalize().to_hex().to_string()))
}

fn copy_payload_file(source: &Path, target: &ResolvedTarget) -> Result<(), ToolError> {
    let mut input = File::open(source)
        .map_err(|error| ToolError::new("artifact.receiveFailed", error.to_string()))?;
    let mut output = target
        .create_file_new()
        .map_err(|error| ToolError::new("artifact.receiveFailed", error.to_string()))?;
    std::io::copy(&mut input, &mut output)
        .map_err(|error| ToolError::new("artifact.receiveFailed", error.to_string()))?;
    output
        .sync_all()
        .map_err(|error| ToolError::new("artifact.receiveFailed", error.to_string()))
}

fn validate_descriptor(descriptor: &ArtifactPayloadDescriptor) -> Result<(), ToolError> {
    if descriptor.name.is_empty()
        || descriptor.media_type.is_empty()
        || descriptor.payload_blake3.len() != 64
        || !descriptor
            .payload_blake3
            .bytes()
            .all(|byte| byte.is_ascii_hexdigit())
    {
        return Err(ToolError::new(
            "artifact.payloadInvalid",
            "artifact payload descriptor is invalid",
        ));
    }
    if descriptor.payload_type == ArtifactPayloadType::DirectoryArchive
        && (descriptor.entry_count.is_none()
            || descriptor.logical_bytes.is_none()
            || descriptor
                .manifest_blake3
                .as_deref()
                .is_none_or(|value| value.len() != 64))
    {
        return Err(ToolError::new(
            "artifact.payloadInvalid",
            "directory payload descriptor is incomplete",
        ));
    }
    Ok(())
}

fn reject_symlink_target(target: &ResolvedTarget) -> Result<(), ToolError> {
    if target
        .metadata(false)
        .map_err(|error| ToolError::new("artifact.receiveFailed", error.to_string()))?
        .is_some_and(|metadata| metadata.is_symlink())
    {
        return Err(ToolError::new(
            "artifact.directoryUnsafe",
            "artifact destination must not be a symbolic link",
        ));
    }
    Ok(())
}

fn validate_archive_path(path: &Path) -> Result<(), ToolError> {
    if path.as_os_str().is_empty()
        || path.is_absolute()
        || path
            .components()
            .any(|component| !matches!(component, Component::Normal(_)))
    {
        return Err(ToolError::new(
            "artifact.directoryUnsafe",
            "directory archive contains an unsafe path",
        ));
    }
    Ok(())
}

fn validate_id(value: &str) -> Result<(), ToolError> {
    storage::validate_uuid(value, "artifact.invalidReceiveId", "receiveId is invalid")
}

fn receive_staged_name(metadata: &ArtifactReceiveMetadata) -> String {
    format!(
        ".devshell-receive-{}.{}",
        metadata.receive_id,
        if metadata.descriptor.payload_type == ArtifactPayloadType::DirectoryArchive {
            "dir"
        } else {
            "file"
        }
    )
}

fn sibling_path(target: &Path, name: &str) -> Result<PathBuf, ToolError> {
    target
        .parent()
        .map(|parent| parent.join(name))
        .ok_or_else(|| ToolError::new("artifact.invalidTarget", "target has no parent"))
}

fn sync_tree(root: &ResolvedDirectory) -> Result<(), ToolError> {
    for name in root
        .entries()
        .map_err(|error| ToolError::new("artifact.receiveFailed", error.to_string()))?
    {
        let relative = PathBuf::from(&name);
        let metadata = root
            .metadata(&relative, false)
            .map_err(|error| ToolError::new("artifact.receiveFailed", error.to_string()))?;
        if metadata.is_dir() {
            let directory = root
                .open_directory(&relative)
                .map_err(|error| ToolError::new("artifact.receiveFailed", error.to_string()))?;
            sync_tree(&directory)?;
        } else if metadata.is_file() {
            #[cfg(unix)]
            root.open_file(&relative)
                .and_then(|file| file.sync_all())
                .map_err(|error| ToolError::new("artifact.receiveFailed", error.to_string()))?;
        }
    }
    root.sync_all()
        .map_err(|error| ToolError::new("artifact.receiveFailed", error.to_string()))
}

#[cfg(test)]
mod recovery_tests {
    use std::fs;
    #[cfg(unix)]
    use std::os::unix::fs::symlink;

    use base64::{Engine as _, engine::general_purpose::STANDARD};

    use super::{
        ArtifactReceiveBeginInput, ArtifactReceivePhase, ArtifactReceiveStore, MAX_ACTIVE_RECEIVES,
        sibling_path,
    };
    use crate::capability::artifact::payload::{ArtifactPayloadDescriptor, ArtifactPayloadType};
    use crate::instance::sandbox::policy::DisabledSecurityPolicy;

    #[test]
    fn active_receive_count_is_bounded_and_abort_releases_capacity() {
        let root = crate::testing::temp_dir();
        let workspace = root.path().join("workspace");
        fs::create_dir(&workspace).unwrap();
        let store = ArtifactReceiveStore::new(root.path().join("receives")).unwrap();
        store.lock().unwrap().active_receives = MAX_ACTIVE_RECEIVES - 1;
        let input = |target_path: &str| ArtifactReceiveBeginInput {
            descriptor: ArtifactPayloadDescriptor {
                payload_type: ArtifactPayloadType::File,
                name: "empty.bin".to_string(),
                media_type: "application/octet-stream".to_string(),
                payload_bytes: 0,
                payload_blake3: blake3::hash(b"").to_hex().to_string(),
                logical_bytes: None,
                entry_count: None,
                manifest_blake3: None,
            },
            overwrite: false,
            target_path: target_path.to_string(),
        };

        let admitted = store
            .begin(
                &crate::tool::ToolCancellation::default(),
                &workspace,
                &DisabledSecurityPolicy,
                input("./admitted.bin"),
            )
            .unwrap();
        let error = store
            .begin(
                &crate::tool::ToolCancellation::default(),
                &workspace,
                &DisabledSecurityPolicy,
                input("./rejected.bin"),
            )
            .unwrap_err();
        assert_eq!(error.code, "artifact.quotaExceeded");

        store.abort(&admitted.receive_id).unwrap();
        let reopened = store
            .begin(
                &crate::tool::ToolCancellation::default(),
                &workspace,
                &DisabledSecurityPolicy,
                input("./reopened.bin"),
            )
            .unwrap();
        store.abort(&reopened.receive_id).unwrap();
    }

    #[test]
    fn startup_restores_backup_when_commit_was_interrupted() {
        let root = crate::testing::temp_dir();
        let workspace = root.path().join("workspace");
        fs::create_dir(&workspace).unwrap();
        let target = workspace.join("result.bin");
        fs::write(&target, b"original").unwrap();
        let receive_root = root.path().join("receives");
        let bytes = b"replacement";
        let store = ArtifactReceiveStore::new(receive_root.clone()).unwrap();
        let begun = store
            .begin(
                &crate::tool::ToolCancellation::default(),
                &workspace,
                &DisabledSecurityPolicy,
                ArtifactReceiveBeginInput {
                    descriptor: ArtifactPayloadDescriptor {
                        payload_type: ArtifactPayloadType::File,
                        name: "result.bin".to_string(),
                        media_type: "application/octet-stream".to_string(),
                        payload_bytes: bytes.len(),
                        payload_blake3: blake3::hash(bytes).to_hex().to_string(),
                        logical_bytes: None,
                        entry_count: None,
                        manifest_blake3: None,
                    },
                    overwrite: true,
                    target_path: "./result.bin".to_string(),
                },
            )
            .unwrap();
        store
            .write(&begun.receive_id, 0, STANDARD.encode(bytes))
            .unwrap();

        let mut metadata = store.load_metadata(&begun.receive_id).unwrap();
        let backup = sibling_path(
            &metadata.target_path,
            &format!(".devshell-receive-{}.backup", begun.receive_id),
        )
        .unwrap();
        metadata.phase = ArtifactReceivePhase::Committing;
        metadata.backup_path = Some(backup.clone());
        store.write_metadata(&metadata).unwrap();
        fs::rename(&target, &backup).unwrap();
        assert!(!target.exists());
        drop(store);

        drop(ArtifactReceiveStore::new(receive_root).unwrap());
        assert_eq!(fs::read(&target).unwrap(), b"original");
        assert!(!backup.exists());
        assert!(!begun.temporary_path.exists());
    }

    #[cfg(unix)]
    #[test]
    fn startup_preserves_commit_recovery_state_when_the_workspace_was_rebound() {
        let root = crate::testing::temp_dir();
        let outside = crate::testing::temp_dir();
        let workspace = root.path().join("workspace");
        fs::create_dir(&workspace).unwrap();
        let target = workspace.join("result.bin");
        fs::write(&target, b"original").unwrap();
        let receive_root = root.path().join("receives");
        let store = ArtifactReceiveStore::new(receive_root.clone()).unwrap();
        let begun = store
            .begin(
                &crate::tool::ToolCancellation::default(),
                &workspace,
                &DisabledSecurityPolicy,
                ArtifactReceiveBeginInput {
                    descriptor: ArtifactPayloadDescriptor {
                        payload_type: ArtifactPayloadType::File,
                        name: "result.bin".to_string(),
                        media_type: "application/octet-stream".to_string(),
                        payload_bytes: 0,
                        payload_blake3: blake3::hash(b"").to_hex().to_string(),
                        logical_bytes: None,
                        entry_count: None,
                        manifest_blake3: None,
                    },
                    overwrite: true,
                    target_path: "./result.bin".to_string(),
                },
            )
            .unwrap();
        let mut metadata = store.load_metadata(&begun.receive_id).unwrap();
        let backup = sibling_path(
            &metadata.target_path,
            &format!(".devshell-receive-{}.backup", begun.receive_id),
        )
        .unwrap();
        metadata.phase = ArtifactReceivePhase::Committing;
        metadata.backup_path = Some(backup.clone());
        store.write_metadata(&metadata).unwrap();
        fs::rename(&target, &backup).unwrap();
        drop(store);

        let moved_workspace = root.path().join("workspace-old");
        fs::rename(&workspace, &moved_workspace).unwrap();
        symlink(outside.path(), &workspace).unwrap();
        let moved_backup = moved_workspace.join(backup.file_name().unwrap());

        let error = match ArtifactReceiveStore::new(receive_root.clone()) {
            Ok(_) => panic!("rebound commit recovery must not be discarded"),
            Err(error) => error,
        };
        assert_eq!(error.code, "artifact.recoveryFailed");
        assert!(moved_backup.exists());
        assert!(
            receive_root
                .join(format!("{}.json", begun.receive_id))
                .exists()
        );
    }

    #[cfg(unix)]
    #[test]
    fn finish_rejects_a_workspace_target_rebound_to_an_outside_directory() {
        let root = crate::testing::temp_dir();
        let outside = crate::testing::temp_dir();
        let workspace = root.path().join("workspace");
        fs::create_dir_all(workspace.join("safe")).unwrap();
        let bytes = b"received";
        let store = ArtifactReceiveStore::new(root.path().join("receives")).unwrap();
        let begun = store
            .begin(
                &crate::tool::ToolCancellation::default(),
                &workspace,
                &DisabledSecurityPolicy,
                ArtifactReceiveBeginInput {
                    descriptor: ArtifactPayloadDescriptor {
                        payload_type: ArtifactPayloadType::File,
                        name: "result.bin".to_string(),
                        media_type: "application/octet-stream".to_string(),
                        payload_bytes: bytes.len(),
                        payload_blake3: blake3::hash(bytes).to_hex().to_string(),
                        logical_bytes: None,
                        entry_count: None,
                        manifest_blake3: None,
                    },
                    overwrite: false,
                    target_path: "./safe/result.bin".to_string(),
                },
            )
            .unwrap();
        store
            .write(&begun.receive_id, 0, STANDARD.encode(bytes))
            .unwrap();

        fs::rename(workspace.join("safe"), workspace.join("safe-old")).unwrap();
        symlink(outside.path(), workspace.join("safe")).unwrap();

        let error = store.finish(&begun.receive_id).unwrap_err();
        assert_eq!(error.code, "artifact.targetChanged");
        assert!(!outside.path().join("result.bin").exists());
        assert!(!workspace.join("safe-old/result.bin").exists());
        store.abort(&begun.receive_id).unwrap();
    }

    #[test]
    fn finish_aborts_and_cleans_staged_and_temp_files_when_cancelled_right_before_rename() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let root = crate::testing::temp_dir();
        let workspace = root.path().join("workspace");
        fs::create_dir(&workspace).unwrap();
        let target = workspace.join("result.bin");
        fs::write(&target, b"original-content").unwrap();
        let receive_root = root.path().join("receives");
        let store = ArtifactReceiveStore::new(receive_root.clone()).unwrap();
        let replacement = b"replacement-content";
        let begun = store
            .begin(
                &crate::tool::ToolCancellation::default(),
                &workspace,
                &DisabledSecurityPolicy,
                ArtifactReceiveBeginInput {
                    descriptor: ArtifactPayloadDescriptor {
                        payload_type: ArtifactPayloadType::File,
                        name: "result.bin".to_string(),
                        media_type: "application/octet-stream".to_string(),
                        payload_bytes: replacement.len(),
                        payload_blake3: blake3::hash(replacement).to_hex().to_string(),
                        logical_bytes: None,
                        entry_count: None,
                        manifest_blake3: None,
                    },
                    overwrite: true,
                    target_path: "./result.bin".to_string(),
                },
            )
            .unwrap();
        store
            .write(&begun.receive_id, 0, STANDARD.encode(replacement))
            .unwrap();

        // Pass pre-verify, pre-stage, and pre-commit gates, then fail right
        // before the irreversible rename inside commit_locked.
        let checks = AtomicUsize::new(0);
        let cancellation = crate::tool::ToolCancellation::default();
        let lease_check = || {
            if checks.fetch_add(1, Ordering::SeqCst) >= 3 {
                Err(crate::tool::ToolError::new(
                    "artifact.leaseExpired",
                    "Operation lease expired right before rename.",
                ))
            } else {
                Ok(())
            }
        };
        let error = store
            .finish_cancellable(&begun.receive_id, &cancellation, Some(&lease_check))
            .unwrap_err();
        assert_eq!(error.code, "artifact.leaseExpired");
        assert_eq!(checks.load(Ordering::SeqCst), 4);
        assert_eq!(fs::read(&target).unwrap(), b"original-content");
        assert_eq!(fs::read_dir(&receive_root).unwrap().count(), 0);
        let workspace_entries: Vec<String> = fs::read_dir(&workspace)
            .unwrap()
            .map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(workspace_entries, vec!["result.bin".to_string()]);
    }

    #[test]
    fn finish_commits_cleanly_when_lease_is_renewed_and_valid() {
        use std::sync::Arc;
        use std::sync::atomic::AtomicBool;
        use crate::capability::rpc::lease::OperationLeaseRegistry;

        let root = crate::testing::temp_dir();
        let workspace = root.path().join("workspace");
        fs::create_dir(&workspace).unwrap();
        let receive_root = root.path().join("receives");
        let store = ArtifactReceiveStore::new(receive_root.clone()).unwrap();
        let payload = b"committed-under-valid-lease";
        let begun = store
            .begin(
                &crate::tool::ToolCancellation::default(),
                &workspace,
                &DisabledSecurityPolicy,
                ArtifactReceiveBeginInput {
                    descriptor: ArtifactPayloadDescriptor {
                        payload_type: ArtifactPayloadType::File,
                        name: "committed.bin".to_string(),
                        media_type: "application/octet-stream".to_string(),
                        payload_bytes: payload.len(),
                        payload_blake3: blake3::hash(payload).to_hex().to_string(),
                        logical_bytes: None,
                        entry_count: None,
                        manifest_blake3: None,
                    },
                    overwrite: false,
                    target_path: "./committed.bin".to_string(),
                },
            )
            .unwrap();
        store
            .write(&begun.receive_id, 0, STANDARD.encode(payload))
            .unwrap();

        let leases = OperationLeaseRegistry::new(Arc::new(AtomicBool::new(false)));
        let reg_id = leases.register("lease-valid", 80, None, || {}).unwrap();
        leases.renew("lease-valid", 30_000, None).unwrap();
        let lease_check = || {
            if leases.is_valid("lease-valid", None) {
                Ok(())
            } else {
                Err(crate::tool::ToolError::new(
                    "artifact.leaseExpired",
                    "Operation lease expired.",
                ))
            }
        };
        let finished = store
            .finish_cancellable(
                &begun.receive_id,
                &crate::tool::ToolCancellation::default(),
                Some(&lease_check),
            )
            .unwrap();
        leases
            .release_registration("lease-valid", None, reg_id)
            .unwrap();

        assert_eq!(finished.bytes, payload.len());
        assert_eq!(fs::read(workspace.join("committed.bin")).unwrap(), payload);
        assert_eq!(fs::read_dir(&receive_root).unwrap().count(), 0);
    }

    #[test]
    fn overwrite_non_file_commit_restores_backup_when_second_gate_fails() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let root = crate::testing::temp_dir();
        let workspace = root.path().join("workspace");
        fs::create_dir_all(workspace.join("target_dir")).unwrap();
        fs::write(workspace.join("target_dir/keep.txt"), b"keep-me").unwrap();
        let receive_root = root.path().join("receives");
        let store = ArtifactReceiveStore::new(receive_root.clone()).unwrap();
        let payload = b"file-replacing-dir";
        let begun = store
            .begin(
                &crate::tool::ToolCancellation::default(),
                &workspace,
                &DisabledSecurityPolicy,
                ArtifactReceiveBeginInput {
                    descriptor: ArtifactPayloadDescriptor {
                        payload_type: ArtifactPayloadType::File,
                        name: "target_dir".to_string(),
                        media_type: "application/octet-stream".to_string(),
                        payload_bytes: payload.len(),
                        payload_blake3: blake3::hash(payload).to_hex().to_string(),
                        logical_bytes: None,
                        entry_count: None,
                        manifest_blake3: None,
                    },
                    overwrite: true,
                    target_path: "./target_dir".to_string(),
                },
            )
            .unwrap();
        store
            .write(&begun.receive_id, 0, STANDARD.encode(payload))
            .unwrap();

        // Checks 0..=3 pass (including pre-backup gate); check 4 fails after target moved to backup.
        let checks = AtomicUsize::new(0);
        let lease_check = || {
            if checks.fetch_add(1, Ordering::SeqCst) >= 4 {
                Err(crate::tool::ToolError::new(
                    "artifact.leaseExpired",
                    "Lease expired after moving target to backup.",
                ))
            } else {
                Ok(())
            }
        };
        let err = store
            .finish_cancellable(
                &begun.receive_id,
                &crate::tool::ToolCancellation::default(),
                Some(&lease_check),
            )
            .unwrap_err();
        assert_eq!(err.code, "artifact.leaseExpired");
        assert_eq!(checks.load(Ordering::SeqCst), 5);
        assert_eq!(
            fs::read(workspace.join("target_dir/keep.txt")).unwrap(),
            b"keep-me"
        );
        assert_eq!(fs::read_dir(&receive_root).unwrap().count(), 0);
        assert_eq!(store.lock().unwrap().active_receives, 0);
    }

    #[cfg(unix)]
    #[test]
    fn overwrite_non_file_commit_preserves_backup_metadata_and_quota_when_restore_fails() {
        use std::sync::atomic::{AtomicUsize, Ordering};

        let root = crate::testing::temp_dir();
        let outside = crate::testing::temp_dir();
        let workspace = root.path().join("workspace");
        let moved_workspace = root.path().join("workspace-old");
        fs::create_dir_all(workspace.join("target_dir")).unwrap();
        fs::write(workspace.join("target_dir/keep.txt"), b"precious").unwrap();
        let receive_root = root.path().join("receives");
        let store = ArtifactReceiveStore::new(receive_root.clone()).unwrap();
        let payload = b"file-replacing-dir";
        let begun = store
            .begin(
                &crate::tool::ToolCancellation::default(),
                &workspace,
                &DisabledSecurityPolicy,
                ArtifactReceiveBeginInput {
                    descriptor: ArtifactPayloadDescriptor {
                        payload_type: ArtifactPayloadType::File,
                        name: "target_dir".to_string(),
                        media_type: "application/octet-stream".to_string(),
                        payload_bytes: payload.len(),
                        payload_blake3: blake3::hash(payload).to_hex().to_string(),
                        logical_bytes: None,
                        entry_count: None,
                        manifest_blake3: None,
                    },
                    overwrite: true,
                    target_path: "./target_dir".to_string(),
                },
            )
            .unwrap();
        store
            .write(&begun.receive_id, 0, STANDARD.encode(payload))
            .unwrap();

        let checks = AtomicUsize::new(0);
        let ws_clone = workspace.clone();
        let moved_clone = moved_workspace.clone();
        let outside_path = outside.path().to_path_buf();
        let lease_check = || {
            if checks.fetch_add(1, Ordering::SeqCst) >= 4 {
                // Target has been moved to backup. Block backup.rename_to(target) with a
                // non-empty directory at target, and rebind workspace so rollback fails safely.
                fs::create_dir_all(ws_clone.join("target_dir/blocker")).unwrap();
                fs::rename(&ws_clone, &moved_clone).unwrap();
                symlink(&outside_path, &ws_clone).unwrap();
                Err(crate::tool::ToolError::new(
                    "artifact.leaseExpired",
                    "Lease expired after moving target to backup.",
                ))
            } else {
                Ok(())
            }
        };
        let err = store
            .finish_cancellable(
                &begun.receive_id,
                &crate::tool::ToolCancellation::default(),
                Some(&lease_check),
            )
            .unwrap_err();
        assert_eq!(err.code, "artifact.leaseExpired");

        // Recovery metadata and backup must be preserved, and active_receives must NOT decrement.
        let backup_name = format!(".devshell-receive-{}.backup", begun.receive_id);
        assert_eq!(
            fs::read(moved_workspace.join(&backup_name).join("keep.txt")).unwrap(),
            b"precious"
        );
        assert!(
            receive_root
                .join(format!("{}.json", begun.receive_id))
                .exists()
        );
        assert_eq!(store.lock().unwrap().active_receives, 1);
    }
}
