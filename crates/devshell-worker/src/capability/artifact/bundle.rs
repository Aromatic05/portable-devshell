use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::io::{Read, Write};
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt as _;
use std::path::{Component, Path, PathBuf};
use std::sync::Mutex;
use std::time::Duration;

use base64::Engine as _;
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use serde::{Deserialize, Serialize};
use uuid::Uuid;

use crate::capability::artifact::storage;
use crate::capability::artifact::unix_time_millis;
use crate::tool::ToolError;

const BUNDLE_METADATA_VERSION: u32 = 1;
const DEFAULT_BUNDLE_TTL_SECS: u64 = 24 * 60 * 60;
const MAX_BUNDLE_TTL_SECS: u64 = 7 * 24 * 60 * 60;
const DEFAULT_MAX_BUNDLE_FILES: usize = 4_096;
const DEFAULT_MAX_FILE_BYTES: u64 = 64 * 1024 * 1024;
const DEFAULT_MAX_BUNDLE_BYTES: u64 = 256 * 1024 * 1024;
const DEFAULT_QUOTA_BYTES: u64 = 1024 * 1024 * 1024;
const DEFAULT_MAX_BUNDLES: usize = 512;

#[derive(Clone, Copy, Debug)]
pub struct ArtifactBundlePolicy {
    pub default_ttl: Duration,
    pub max_ttl: Duration,
    pub max_files: usize,
    pub max_file_bytes: u64,
    pub max_bundle_bytes: u64,
    pub quota_bytes: u64,
    pub max_bundles: usize,
}

impl Default for ArtifactBundlePolicy {
    fn default() -> Self {
        Self {
            default_ttl: Duration::from_secs(DEFAULT_BUNDLE_TTL_SECS),
            max_ttl: Duration::from_secs(MAX_BUNDLE_TTL_SECS),
            max_files: DEFAULT_MAX_BUNDLE_FILES,
            max_file_bytes: DEFAULT_MAX_FILE_BYTES,
            max_bundle_bytes: DEFAULT_MAX_BUNDLE_BYTES,
            quota_bytes: DEFAULT_QUOTA_BYTES,
            max_bundles: DEFAULT_MAX_BUNDLES,
        }
    }
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArtifactDirectoryEntryInput {
    pub path: String,
    #[serde(default)]
    pub utf8: Option<String>,
    #[serde(default)]
    pub base64: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ArtifactDirectoryCommitInput {
    #[serde(default)]
    pub staging_path: Option<String>,
    #[serde(default)]
    pub entries: Option<Vec<ArtifactDirectoryEntryInput>>,
    #[serde(default)]
    pub kind: Option<String>,
    #[serde(default)]
    pub ttl_seconds: Option<u64>,
    #[serde(default)]
    pub remove_staging: bool,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ArtifactDirectoryRecord {
    pub artifact_id: String,
    pub blake3: String,
    pub bytes: u64,
    pub created_at_ms: u128,
    pub expires_at_ms: u128,
    pub file_count: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    pub path: String,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ArtifactBundleMetadata {
    version: u32,
    artifact_id: String,
    blake3: String,
    bytes: u64,
    created_at_ms: u128,
    expires_at_ms: u128,
    file_count: usize,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    kind: Option<String>,
}

/// Manages immutable, real-path read-only directory Artifacts under
/// `<artifacts_dir>/bundles/<artifact-id>/`.
pub struct ArtifactBundleStore {
    root: PathBuf,
    canonical_root: PathBuf,
    meta_dir: PathBuf,
    tmp_dir: PathBuf,
    policy: ArtifactBundlePolicy,
    guard: Mutex<()>,
}

impl ArtifactBundleStore {
    pub fn new(root: PathBuf) -> Result<Self, ToolError> {
        Self::with_policy(root, ArtifactBundlePolicy::default())
    }

    pub fn with_policy(root: PathBuf, policy: ArtifactBundlePolicy) -> Result<Self, ToolError> {
        let meta_dir = root.join(".meta");
        let tmp_dir = root.join(".tmp");
        fs::create_dir_all(&meta_dir)
            .map_err(|error| ToolError::new("artifact.storageFailed", error.to_string()))?;
        fs::create_dir_all(&tmp_dir)
            .map_err(|error| ToolError::new("artifact.storageFailed", error.to_string()))?;
        storage::ensure_private_dir(&root)?;
        storage::ensure_private_dir(&meta_dir)?;
        storage::ensure_private_dir(&tmp_dir)?;
        cleanup_stale_tmp_dirs(&tmp_dir);
        let canonical_root = fs::canonicalize(&root).unwrap_or_else(|_| root.clone());
        Ok(Self {
            root,
            canonical_root,
            meta_dir,
            tmp_dir,
            policy,
            guard: Mutex::new(()),
        })
    }

    pub fn canonical_root(&self) -> &Path {
        &self.canonical_root
    }

    pub fn commit(
        &self,
        input: ArtifactDirectoryCommitInput,
    ) -> Result<ArtifactDirectoryRecord, ToolError> {
        let _lock = self
            .guard
            .lock()
            .map_err(|_| ToolError::new("artifact.storageFailed", "bundle lock poisoned"))?;
        self.prune_expired_locked()?;

        if let Some(kind) = input.kind.as_deref() {
            validate_kind(kind)?;
        }
        let ttl = resolve_ttl(input.ttl_seconds, self.policy)?;
        let artifact_id = format!("dir-{}", Uuid::new_v4().simple());
        let staging_dir = self
            .tmp_dir
            .join(format!("stage-{}", Uuid::new_v4().simple()));
        fs::create_dir_all(&staging_dir)
            .map_err(|error| ToolError::new("artifact.storageFailed", error.to_string()))?;

        let populate_result = match (&input.staging_path, &input.entries) {
            (Some(staging_path), None) => {
                self.populate_from_staging(Path::new(staging_path), &staging_dir)
            }
            (None, Some(entries)) => self.populate_from_entries(entries, &staging_dir),
            _ => Err(ToolError::new(
                "artifact.invalidParams",
                "commitDirectory requires exactly one of stagingPath or entries",
            )),
        };

        let (file_count, total_bytes, manifest_blake3) = match populate_result {
            Ok(stats) => stats,
            Err(error) => {
                let _ = remove_readonly_tree(&staging_dir);
                return Err(error);
            }
        };

        if let Err(error) = set_children_read_only(&staging_dir) {
            let _ = remove_readonly_tree(&staging_dir);
            return Err(error);
        }

        let target_dir = self.root.join(&artifact_id);
        if let Err(error) = fs::rename(&staging_dir, &target_dir) {
            let _ = remove_readonly_tree(&staging_dir);
            return Err(ToolError::new(
                "artifact.storageFailed",
                format!("failed to commit artifact directory: {error}"),
            ));
        }

        if let Err(error) = set_dir_read_only(&target_dir) {
            let _ = remove_readonly_tree(&target_dir);
            return Err(error);
        }

        let now = unix_time_millis();
        let expires_at_ms = now.saturating_add(ttl.as_millis());
        let metadata = ArtifactBundleMetadata {
            version: BUNDLE_METADATA_VERSION,
            artifact_id: artifact_id.clone(),
            blake3: manifest_blake3,
            bytes: total_bytes,
            created_at_ms: now,
            expires_at_ms,
            file_count,
            kind: input.kind,
        };
        if let Err(error) = self.write_metadata(&metadata) {
            let _ = remove_readonly_tree(&target_dir);
            return Err(error);
        }

        if input.remove_staging
            && let Some(staging_path) = input.staging_path.as_deref()
        {
            let _ = remove_readonly_tree(Path::new(staging_path));
        }

        let _ = self.enforce_quota_locked(&artifact_id);
        Ok(self.to_record(&metadata))
    }

    pub fn inspect(&self, artifact_id: &str) -> Result<Option<ArtifactDirectoryRecord>, ToolError> {
        validate_artifact_id(artifact_id)?;
        let _lock = self
            .guard
            .lock()
            .map_err(|_| ToolError::new("artifact.storageFailed", "bundle lock poisoned"))?;
        self.prune_expired_locked()?;
        let meta_path = self.metadata_path(artifact_id);
        if !meta_path.exists() {
            return Ok(None);
        }
        let metadata = read_metadata(&meta_path)?;
        let bundle_dir = self.root.join(&metadata.artifact_id);
        if !bundle_dir.is_dir() {
            let _ = fs::remove_file(&meta_path);
            return Ok(None);
        }
        Ok(Some(self.to_record(&metadata)))
    }

    pub fn list(&self) -> Result<Vec<ArtifactDirectoryRecord>, ToolError> {
        let _lock = self
            .guard
            .lock()
            .map_err(|_| ToolError::new("artifact.storageFailed", "bundle lock poisoned"))?;
        self.prune_expired_locked()?;
        let mut records: Vec<ArtifactDirectoryRecord> = self
            .load_all_metadata()?
            .into_iter()
            .filter(|meta| self.root.join(&meta.artifact_id).is_dir())
            .map(|meta| self.to_record(&meta))
            .collect();
        records.sort_by(|left, right| {
            right
                .created_at_ms
                .cmp(&left.created_at_ms)
                .then_with(|| left.artifact_id.cmp(&right.artifact_id))
        });
        Ok(records)
    }

    pub fn cleanup_expired(&self) -> Result<(), ToolError> {
        let _lock = self
            .guard
            .lock()
            .map_err(|_| ToolError::new("artifact.storageFailed", "bundle lock poisoned"))?;
        self.prune_expired_locked()
    }

    fn populate_from_staging(
        &self,
        source_root: &Path,
        dest_root: &Path,
    ) -> Result<(usize, u64, String), ToolError> {
        if !source_root.is_absolute() {
            return Err(ToolError::new(
                "artifact.invalidParams",
                "stagingPath must be an absolute Worker directory path",
            ));
        }
        let root_meta = fs::symlink_metadata(source_root).map_err(|error| {
            ToolError::new(
                if error.kind() == std::io::ErrorKind::NotFound {
                    "file.notFound"
                } else {
                    "artifact.readFailed"
                },
                format!(
                    "failed to inspect stagingPath {}: {error}",
                    source_root.display()
                ),
            )
        })?;
        if root_meta.file_type().is_symlink() || !root_meta.is_dir() {
            return Err(ToolError::new(
                "artifact.directoryUnsafe",
                "stagingPath must be a plain directory and not a symbolic link",
            ));
        }
        let mut manifest: BTreeMap<String, (u64, String)> = BTreeMap::new();
        let mut dirs: BTreeSet<String> = BTreeSet::new();
        let mut total_bytes: u64 = 0;
        self.copy_dir_recursive(
            source_root,
            source_root,
            dest_root,
            &mut manifest,
            &mut dirs,
            &mut total_bytes,
        )?;
        let digest = compute_manifest_blake3(&manifest, &dirs);
        Ok((manifest.len(), total_bytes, digest))
    }

    fn copy_dir_recursive(
        &self,
        source_root: &Path,
        current_dir: &Path,
        dest_root: &Path,
        manifest: &mut BTreeMap<String, (u64, String)>,
        dirs: &mut BTreeSet<String>,
        total_bytes: &mut u64,
    ) -> Result<(), ToolError> {
        let entries = fs::read_dir(current_dir)
            .map_err(|error| ToolError::new("artifact.readFailed", error.to_string()))?;
        for entry in entries {
            let entry =
                entry.map_err(|error| ToolError::new("artifact.readFailed", error.to_string()))?;
            let path = entry.path();
            let meta = fs::symlink_metadata(&path)
                .map_err(|error| ToolError::new("artifact.readFailed", error.to_string()))?;
            let file_type = meta.file_type();
            if file_type.is_symlink() {
                return Err(ToolError::new(
                    "artifact.directoryUnsafe",
                    format!(
                        "artifact directory must not contain symlink: {}",
                        path.display()
                    ),
                ));
            }
            let rel = path
                .strip_prefix(source_root)
                .map_err(|error| ToolError::new("artifact.directoryUnsafe", error.to_string()))?;
            let rel_posix = to_safe_posix_rel(rel)?;
            let target = dest_root.join(rel);
            if file_type.is_dir() {
                fs::create_dir_all(&target)
                    .map_err(|error| ToolError::new("artifact.storageFailed", error.to_string()))?;
                dirs.insert(rel_posix);
                self.copy_dir_recursive(
                    source_root,
                    &path,
                    dest_root,
                    manifest,
                    dirs,
                    total_bytes,
                )?;
            } else if file_type.is_file() {
                if manifest.len() >= self.policy.max_files {
                    return Err(ToolError::new(
                        "artifact.quotaExceeded",
                        format!(
                            "artifact directory exceeds maximum of {} files",
                            self.policy.max_files
                        ),
                    ));
                }
                let size = meta.len();
                if size > self.policy.max_file_bytes {
                    return Err(ToolError::new(
                        "artifact.tooLarge",
                        format!(
                            "file {} exceeds maximum size of {} bytes",
                            rel_posix, self.policy.max_file_bytes
                        ),
                    ));
                }
                let next_total = total_bytes.saturating_add(size);
                if next_total > self.policy.max_bundle_bytes {
                    return Err(ToolError::new(
                        "artifact.tooLarge",
                        format!(
                            "artifact directory exceeds maximum size of {} bytes",
                            self.policy.max_bundle_bytes
                        ),
                    ));
                }
                if let Some(parent) = target.parent() {
                    fs::create_dir_all(parent).map_err(|error| {
                        ToolError::new("artifact.storageFailed", error.to_string())
                    })?;
                }
                let (copied, hash) =
                    copy_and_hash_file(&path, &target, self.policy.max_file_bytes)?;
                *total_bytes = total_bytes.saturating_add(copied);
                if *total_bytes > self.policy.max_bundle_bytes {
                    return Err(ToolError::new(
                        "artifact.tooLarge",
                        format!(
                            "artifact directory exceeds maximum size of {} bytes",
                            self.policy.max_bundle_bytes
                        ),
                    ));
                }
                manifest.insert(rel_posix, (copied, hash));
            } else {
                return Err(ToolError::new(
                    "artifact.directoryUnsafe",
                    format!(
                        "artifact directory contains unsupported special file: {}",
                        path.display()
                    ),
                ));
            }
        }
        Ok(())
    }

    fn populate_from_entries(
        &self,
        entries: &[ArtifactDirectoryEntryInput],
        dest_root: &Path,
    ) -> Result<(usize, u64, String), ToolError> {
        if entries.is_empty() {
            return Err(ToolError::new(
                "artifact.invalidParams",
                "commitDirectory entries must not be empty",
            ));
        }
        if entries.len() > self.policy.max_files {
            return Err(ToolError::new(
                "artifact.quotaExceeded",
                format!(
                    "artifact directory exceeds maximum of {} files",
                    self.policy.max_files
                ),
            ));
        }
        let mut manifest: BTreeMap<String, (u64, String)> = BTreeMap::new();
        let mut dirs: BTreeSet<String> = BTreeSet::new();
        let mut total_bytes: u64 = 0;

        for entry in entries {
            let rel_posix = validate_entry_posix_path(&entry.path)?;
            if manifest.contains_key(&rel_posix) {
                return Err(ToolError::new(
                    "artifact.invalidParams",
                    format!("duplicate artifact directory entry: {rel_posix}"),
                ));
            }
            let raw_bytes: Vec<u8> = match (&entry.utf8, &entry.base64) {
                (Some(text), None) => text.as_bytes().to_vec(),
                (None, Some(encoded)) => BASE64_STANDARD.decode(encoded).map_err(|error| {
                    ToolError::new(
                        "artifact.invalidParams",
                        format!("invalid base64 for entry {rel_posix}: {error}"),
                    )
                })?,
                _ => {
                    return Err(ToolError::new(
                        "artifact.invalidParams",
                        format!("entry {rel_posix} must specify exactly one of utf8 or base64"),
                    ));
                }
            };
            let size = raw_bytes.len() as u64;
            if size > self.policy.max_file_bytes {
                return Err(ToolError::new(
                    "artifact.tooLarge",
                    format!(
                        "entry {rel_posix} exceeds maximum size of {} bytes",
                        self.policy.max_file_bytes
                    ),
                ));
            }
            total_bytes = total_bytes.saturating_add(size);
            if total_bytes > self.policy.max_bundle_bytes {
                return Err(ToolError::new(
                    "artifact.tooLarge",
                    format!(
                        "artifact directory exceeds maximum size of {} bytes",
                        self.policy.max_bundle_bytes
                    ),
                ));
            }

            let target = dest_root.join(&rel_posix);
            if let Some(parent) = target.parent()
                && parent != dest_root
            {
                if let Ok(rel_parent) = parent.strip_prefix(dest_root) {
                    let mut acc = PathBuf::new();
                    for comp in rel_parent.components() {
                        acc.push(comp);
                        dirs.insert(acc.to_string_lossy().replace('\\', "/"));
                    }
                }
                fs::create_dir_all(parent)
                    .map_err(|error| ToolError::new("artifact.storageFailed", error.to_string()))?;
            }
            if target.is_dir() {
                return Err(ToolError::new(
                    "artifact.invalidParams",
                    format!("entry {rel_posix} conflicts with an existing directory"),
                ));
            }
            let mut file = File::create(&target)
                .map_err(|error| ToolError::new("artifact.storageFailed", error.to_string()))?;
            file.write_all(&raw_bytes)
                .map_err(|error| ToolError::new("artifact.storageFailed", error.to_string()))?;
            let hash = blake3::hash(&raw_bytes).to_hex().to_string();
            manifest.insert(rel_posix, (size, hash));
        }

        let digest = compute_manifest_blake3(&manifest, &dirs);
        Ok((manifest.len(), total_bytes, digest))
    }

    fn metadata_path(&self, artifact_id: &str) -> PathBuf {
        self.meta_dir.join(format!("{artifact_id}.json"))
    }

    fn write_metadata(&self, metadata: &ArtifactBundleMetadata) -> Result<(), ToolError> {
        let final_path = self.metadata_path(&metadata.artifact_id);
        let tmp_path = self
            .tmp_dir
            .join(format!("meta-{}.json", Uuid::new_v4().simple()));
        let bytes = serde_json::to_vec_pretty(metadata)
            .map_err(|error| ToolError::new("artifact.storageFailed", error.to_string()))?;
        fs::write(&tmp_path, bytes)
            .map_err(|error| ToolError::new("artifact.storageFailed", error.to_string()))?;
        fs::rename(&tmp_path, &final_path)
            .map_err(|error| ToolError::new("artifact.storageFailed", error.to_string()))?;
        Ok(())
    }

    fn load_all_metadata(&self) -> Result<Vec<ArtifactBundleMetadata>, ToolError> {
        let mut out = Vec::new();
        let entries = fs::read_dir(&self.meta_dir)
            .map_err(|error| ToolError::new("artifact.storageFailed", error.to_string()))?;
        for entry in entries {
            let entry = entry
                .map_err(|error| ToolError::new("artifact.storageFailed", error.to_string()))?;
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            if let Ok(meta) = read_metadata(&path) {
                out.push(meta);
            }
        }
        Ok(out)
    }

    fn prune_expired_locked(&self) -> Result<(), ToolError> {
        let now = unix_time_millis();
        for meta in self.load_all_metadata()? {
            if meta.expires_at_ms <= now {
                self.remove_bundle(&meta.artifact_id);
            }
        }
        Ok(())
    }

    fn enforce_quota_locked(&self, keep_id: &str) -> Result<(), ToolError> {
        let mut all = self.load_all_metadata()?;
        all.sort_by_key(|meta| meta.created_at_ms);
        let mut total_bytes: u64 = all.iter().map(|m| m.bytes).sum();
        let mut count = all.len();
        for meta in all {
            if count <= self.policy.max_bundles && total_bytes <= self.policy.quota_bytes {
                break;
            }
            if meta.artifact_id == keep_id {
                continue;
            }
            self.remove_bundle(&meta.artifact_id);
            total_bytes = total_bytes.saturating_sub(meta.bytes);
            count = count.saturating_sub(1);
        }
        Ok(())
    }

    fn remove_bundle(&self, artifact_id: &str) {
        let _ = fs::remove_file(self.metadata_path(artifact_id));
        let _ = remove_readonly_tree(&self.root.join(artifact_id));
    }

    fn to_record(&self, metadata: &ArtifactBundleMetadata) -> ArtifactDirectoryRecord {
        let bundle_path = self.canonical_root.join(&metadata.artifact_id);
        ArtifactDirectoryRecord {
            artifact_id: metadata.artifact_id.clone(),
            blake3: metadata.blake3.clone(),
            bytes: metadata.bytes,
            created_at_ms: metadata.created_at_ms,
            expires_at_ms: metadata.expires_at_ms,
            file_count: metadata.file_count,
            kind: metadata.kind.clone(),
            path: bundle_path.to_string_lossy().into_owned(),
        }
    }
}

fn read_metadata(path: &Path) -> Result<ArtifactBundleMetadata, ToolError> {
    let raw = fs::read(path)
        .map_err(|error| ToolError::new("artifact.storageFailed", error.to_string()))?;
    serde_json::from_slice(&raw)
        .map_err(|error| ToolError::new("artifact.storageFailed", error.to_string()))
}

fn resolve_ttl(
    ttl_seconds: Option<u64>,
    policy: ArtifactBundlePolicy,
) -> Result<Duration, ToolError> {
    let Some(secs) = ttl_seconds else {
        return Ok(policy.default_ttl);
    };
    if secs == 0 {
        return Err(ToolError::new(
            "artifact.invalidParams",
            "ttlSeconds must be positive",
        ));
    }
    let requested = Duration::from_secs(secs);
    Ok(requested.min(policy.max_ttl))
}

fn validate_kind(kind: &str) -> Result<(), ToolError> {
    if kind.is_empty()
        || kind.len() > 64
        || !kind
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '.' | '-'))
    {
        return Err(ToolError::new(
            "artifact.invalidParams",
            "artifact kind must match ^[A-Za-z0-9_.-]{1,64}$",
        ));
    }
    Ok(())
}

fn validate_artifact_id(artifact_id: &str) -> Result<(), ToolError> {
    if artifact_id.is_empty()
        || artifact_id.len() > 96
        || !artifact_id
            .chars()
            .all(|ch| ch.is_ascii_alphanumeric() || matches!(ch, '_' | '-'))
    {
        return Err(ToolError::new(
            "artifact.invalidParams",
            "invalid artifactId",
        ));
    }
    Ok(())
}

fn validate_entry_posix_path(raw: &str) -> Result<String, ToolError> {
    if raw.is_empty() || raw.starts_with('/') || raw.contains('\\') || raw.contains('\0') {
        return Err(ToolError::new(
            "artifact.invalidParams",
            format!("invalid relative entry path: {raw}"),
        ));
    }
    let mut parts = Vec::new();
    for segment in raw.split('/') {
        if segment.is_empty() || segment == "." || segment == ".." {
            return Err(ToolError::new(
                "artifact.invalidParams",
                format!("invalid relative entry path: {raw}"),
            ));
        }
        parts.push(segment);
    }
    Ok(parts.join("/"))
}

fn to_safe_posix_rel(rel: &Path) -> Result<String, ToolError> {
    let mut parts = Vec::new();
    for comp in rel.components() {
        match comp {
            Component::Normal(seg) => {
                let s = seg.to_str().ok_or_else(|| {
                    ToolError::new(
                        "artifact.directoryUnsafe",
                        "artifact directory contains non-UTF-8 path component",
                    )
                })?;
                parts.push(s);
            }
            _ => {
                return Err(ToolError::new(
                    "artifact.directoryUnsafe",
                    "artifact directory contains unsafe path component",
                ));
            }
        }
    }
    if parts.is_empty() {
        return Err(ToolError::new(
            "artifact.directoryUnsafe",
            "artifact directory relative path must not be empty",
        ));
    }
    Ok(parts.join("/"))
}

fn copy_and_hash_file(
    source: &Path,
    dest: &Path,
    max_bytes: u64,
) -> Result<(u64, String), ToolError> {
    let mut input = File::open(source)
        .map_err(|error| ToolError::new("artifact.readFailed", error.to_string()))?;
    let mut output = File::create(dest)
        .map_err(|error| ToolError::new("artifact.storageFailed", error.to_string()))?;
    let mut hasher = blake3::Hasher::new();
    let mut buf = [0u8; 64 * 1024];
    let mut total: u64 = 0;
    loop {
        let read = input
            .read(&mut buf)
            .map_err(|error| ToolError::new("artifact.readFailed", error.to_string()))?;
        if read == 0 {
            break;
        }
        total = total.saturating_add(read as u64);
        if total > max_bytes {
            return Err(ToolError::new(
                "artifact.tooLarge",
                format!("file exceeds maximum size of {max_bytes} bytes"),
            ));
        }
        hasher.update(&buf[..read]);
        output
            .write_all(&buf[..read])
            .map_err(|error| ToolError::new("artifact.storageFailed", error.to_string()))?;
    }
    Ok((total, hasher.finalize().to_hex().to_string()))
}

fn compute_manifest_blake3(
    files: &BTreeMap<String, (u64, String)>,
    dirs: &BTreeSet<String>,
) -> String {
    let mut hasher = blake3::Hasher::new();
    hasher.update(b"devshell-artifact-bundle-v1\n");
    for dir in dirs {
        hasher.update(b"D\t");
        hasher.update(dir.as_bytes());
        hasher.update(b"\n");
    }
    for (path, (bytes, digest)) in files {
        hasher.update(b"F\t");
        hasher.update(path.as_bytes());
        hasher.update(b"\t");
        hasher.update(bytes.to_string().as_bytes());
        hasher.update(b"\t");
        hasher.update(digest.as_bytes());
        hasher.update(b"\n");
    }
    hasher.finalize().to_hex().to_string()
}

fn set_children_read_only(root: &Path) -> Result<(), ToolError> {
    let mut dirs = Vec::new();
    collect_and_lock_files(root, &mut dirs)?;
    // Set subdirectory modes bottom-up so children are locked before parents become read-only.
    // The root directory itself is locked after rename so Linux allows updating its `..` link.
    for dir in dirs.into_iter().rev() {
        set_dir_read_only(&dir)?;
    }
    Ok(())
}

fn collect_and_lock_files(dir: &Path, dirs: &mut Vec<PathBuf>) -> Result<(), ToolError> {
    let entries = fs::read_dir(dir)
        .map_err(|error| ToolError::new("artifact.storageFailed", error.to_string()))?;
    for entry in entries {
        let entry =
            entry.map_err(|error| ToolError::new("artifact.storageFailed", error.to_string()))?;
        let path = entry.path();
        let meta = fs::symlink_metadata(&path)
            .map_err(|error| ToolError::new("artifact.storageFailed", error.to_string()))?;
        if meta.is_dir() {
            dirs.push(path.clone());
            collect_and_lock_files(&path, dirs)?;
        } else {
            set_file_read_only(&path)?;
        }
    }
    Ok(())
}

fn set_file_read_only(path: &Path) -> Result<(), ToolError> {
    #[cfg(unix)]
    {
        fs::set_permissions(path, fs::Permissions::from_mode(0o444))
            .map_err(|error| ToolError::new("artifact.storageFailed", error.to_string()))?;
    }
    #[cfg(not(unix))]
    {
        let mut perms = fs::metadata(path)
            .map_err(|error| ToolError::new("artifact.storageFailed", error.to_string()))?
            .permissions();
        perms.set_readonly(true);
        fs::set_permissions(path, perms)
            .map_err(|error| ToolError::new("artifact.storageFailed", error.to_string()))?;
    }
    Ok(())
}

fn set_dir_read_only(path: &Path) -> Result<(), ToolError> {
    #[cfg(unix)]
    {
        fs::set_permissions(path, fs::Permissions::from_mode(0o555))
            .map_err(|error| ToolError::new("artifact.storageFailed", error.to_string()))?;
    }
    #[cfg(not(unix))]
    {
        let _ = path;
    }
    Ok(())
}

fn remove_readonly_tree(path: &Path) -> std::io::Result<()> {
    if !path.exists() {
        return Ok(());
    }
    make_tree_writable(path);
    if path.is_dir() {
        fs::remove_dir_all(path)
    } else {
        fs::remove_file(path)
    }
}

fn make_tree_writable(path: &Path) {
    #[cfg(unix)]
    {
        if let Ok(meta) = fs::symlink_metadata(path) {
            if meta.is_dir() {
                let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o700));
                if let Ok(entries) = fs::read_dir(path) {
                    for entry in entries.flatten() {
                        make_tree_writable(&entry.path());
                    }
                }
            } else if meta.is_file() {
                let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
            }
        }
    }
    #[cfg(not(unix))]
    {
        if let Ok(meta) = fs::symlink_metadata(path) {
            if meta.is_dir() {
                if let Ok(entries) = fs::read_dir(path) {
                    for entry in entries.flatten() {
                        make_tree_writable(&entry.path());
                    }
                }
            } else if meta.is_file() {
                let mut perms = meta.permissions();
                perms.set_readonly(false);
                let _ = fs::set_permissions(path, perms);
            }
        }
    }
}

fn cleanup_stale_tmp_dirs(tmp_dir: &Path) {
    if let Ok(entries) = fs::read_dir(tmp_dir) {
        for entry in entries.flatten() {
            let _ = remove_readonly_tree(&entry.path());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use tempfile::TempDir;

    #[test]
    fn commits_inline_entries_as_readonly_real_directory_and_inspects() {
        let dir = TempDir::new().unwrap();
        let store = ArtifactBundleStore::new(dir.path().join("bundles")).unwrap();
        let committed = store
            .commit(ArtifactDirectoryCommitInput {
                staging_path: None,
                entries: Some(vec![
                    ArtifactDirectoryEntryInput {
                        path: "index.md".to_string(),
                        utf8: Some("# Index\n".to_string()),
                        base64: None,
                    },
                    ArtifactDirectoryEntryInput {
                        path: "source/raw.bin".to_string(),
                        utf8: None,
                        base64: Some(BASE64_STANDARD.encode(b"\x25PDF-1.7")),
                    },
                ]),
                kind: Some("web.fetch".to_string()),
                ttl_seconds: Some(3600),
                remove_staging: false,
            })
            .unwrap();

        assert_eq!(committed.file_count, 2);
        assert_eq!(committed.kind.as_deref(), Some("web.fetch"));
        let root = PathBuf::from(&committed.path);
        assert!(root.is_dir());
        assert_eq!(
            fs::read_to_string(root.join("index.md")).unwrap(),
            "# Index\n"
        );
        assert_eq!(fs::read(root.join("source/raw.bin")).unwrap(), b"%PDF-1.7");
        #[cfg(unix)]
        {
            let mode = fs::metadata(root.join("index.md"))
                .unwrap()
                .permissions()
                .mode()
                & 0o777;
            assert_eq!(mode, 0o444);
            let dir_mode = fs::metadata(&root).unwrap().permissions().mode() & 0o777;
            assert_eq!(dir_mode, 0o555);
        }

        let inspected = store.inspect(&committed.artifact_id).unwrap().unwrap();
        assert_eq!(inspected.blake3, committed.blake3);
        assert_eq!(store.list().unwrap().len(), 1);
    }

    #[cfg(unix)]
    #[test]
    fn rejects_symlinks_in_staging_directory() {
        let dir = TempDir::new().unwrap();
        let store = ArtifactBundleStore::new(dir.path().join("bundles")).unwrap();
        let staging = dir.path().join("staging");
        fs::create_dir_all(&staging).unwrap();
        fs::write(staging.join("ok.txt"), "hello").unwrap();
        std::os::unix::fs::symlink("/etc/passwd", staging.join("bad")).unwrap();

        let err = store
            .commit(ArtifactDirectoryCommitInput {
                staging_path: Some(staging.to_string_lossy().into_owned()),
                entries: None,
                kind: None,
                ttl_seconds: None,
                remove_staging: false,
            })
            .unwrap_err();
        assert_eq!(err.code, "artifact.directoryUnsafe");
    }

    #[test]
    fn commits_staging_directory_and_optionally_removes_staging() {
        let dir = TempDir::new().unwrap();
        let store = ArtifactBundleStore::new(dir.path().join("bundles")).unwrap();
        let staging = dir.path().join("staging");
        fs::create_dir_all(staging.join("source")).unwrap();
        fs::write(staging.join("index.md"), "# Doc").unwrap();
        fs::write(staging.join("source/page.md"), "Body").unwrap();

        let committed = store
            .commit(ArtifactDirectoryCommitInput {
                staging_path: Some(staging.to_string_lossy().into_owned()),
                entries: None,
                kind: Some("web.search".to_string()),
                ttl_seconds: None,
                remove_staging: true,
            })
            .unwrap();
        assert!(!staging.exists());
        assert_eq!(committed.file_count, 2);
        assert_eq!(
            fs::read_to_string(Path::new(&committed.path).join("source/page.md")).unwrap(),
            "Body"
        );
    }
}
