use std::fs;
use std::io::Read;
use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use base64::{Engine as _, engine::general_purpose::STANDARD};

use super::{
    ArtifactPayloadOpenResult, ArtifactPayloadStore, ArtifactPayloadType, MAX_ACTIVE_PAYLOADS,
    MAX_PAYLOAD_TTL_MS, MAX_READ_BYTES, validate_expiration,
};
use crate::capability::artifact::store::ArtifactStore;
use crate::capability::artifact::types::ArtifactStream;
use crate::instance::sandbox::path::ResolvedPath;
use crate::instance::sandbox::policy::{DisabledSecurityPolicy, SecurityPolicy};
use crate::tool::{ToolCancellation, ToolError};

#[derive(Clone, Debug)]
#[allow(dead_code)]
pub(crate) struct ArtifactPayloadReadResult {
    pub payload_id: String,
    pub offset_bytes: u64,
    pub returned_bytes: usize,
    pub total_bytes: usize,
    pub content: String,
    pub encoding: &'static str,
    pub eof: bool,
    pub next_offset_bytes: Option<u64>,
}

impl ArtifactPayloadStore {
    pub(crate) fn open_path(
        &self,
        workspace: &std::path::Path,
        raw_path: &str,
        policy: &dyn SecurityPolicy,
        expires_at_ms: u128,
    ) -> Result<ArtifactPayloadOpenResult, ToolError> {
        self.open_path_cancellable(
            workspace,
            raw_path,
            policy,
            expires_at_ms,
            &ToolCancellation::default(),
        )
    }

    fn open_resolved_path(
        &self,
        resolved: &ResolvedPath,
        expires_at_ms: u128,
    ) -> Result<ArtifactPayloadOpenResult, ToolError> {
        self.open_resolved_path_cancellable(resolved, expires_at_ms, &ToolCancellation::default())
    }

    pub(crate) fn read(
        &self,
        payload_id: &str,
        offset_bytes: u64,
        max_bytes: usize,
    ) -> Result<ArtifactPayloadReadResult, ToolError> {
        let (bytes, total_bytes) = self.read_bytes(payload_id, offset_bytes, max_bytes)?;
        let next = offset_bytes.saturating_add(bytes.len() as u64);
        let eof = next >= total_bytes as u64;
        Ok(ArtifactPayloadReadResult {
            payload_id: payload_id.to_string(),
            offset_bytes,
            returned_bytes: bytes.len(),
            total_bytes,
            content: STANDARD.encode(bytes),
            encoding: "base64",
            eof,
            next_offset_bytes: (!eof).then_some(next),
        })
    }
}

fn expires_at_ms() -> u128 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis()
        + 60_000
}

#[test]
fn payload_expiry_is_bounded_to_the_share_protocol_horizon() {
    let error = validate_expiration(expires_at_ms() + MAX_PAYLOAD_TTL_MS).unwrap_err();
    assert_eq!(error.code, "artifact.invalidLease");
    assert!(error.message.contains("7 days"));
}

#[test]
fn payload_count_limit_is_released_by_targeted_close() {
    let root = crate::testing::temp_dir();
    let workspace = root.path().join("workspace");
    fs::create_dir(&workspace).unwrap();
    fs::write(workspace.join("payload.txt"), b"payload").unwrap();
    let artifacts = ArtifactStore::new(root.path().join("artifacts")).unwrap();
    let payloads = ArtifactPayloadStore::new(root.path().join("payloads"), artifacts).unwrap();
    payloads.lock().unwrap().payload_count = Some(MAX_ACTIVE_PAYLOADS - 1);

    let opened = payloads
        .open_path(
            &workspace,
            "./payload.txt",
            &DisabledSecurityPolicy,
            expires_at_ms(),
        )
        .unwrap();
    let error = payloads
        .open_path(
            &workspace,
            "./payload.txt",
            &DisabledSecurityPolicy,
            expires_at_ms(),
        )
        .unwrap_err();
    assert_eq!(error.code, "artifact.quotaExceeded");

    payloads.close(&opened.payload_id).unwrap();
    let reopened = payloads
        .open_path(
            &workspace,
            "./payload.txt",
            &DisabledSecurityPolicy,
            expires_at_ms(),
        )
        .unwrap();
    payloads.close(&reopened.payload_id).unwrap();
}

#[test]
fn opens_and_reads_artifact_content_through_a_persisted_lease() {
    let root = crate::testing::temp_dir();
    let artifacts = ArtifactStore::new(root.path().join("artifacts")).unwrap();
    let mut draft = artifacts.begin(ArtifactStream::Stdout).unwrap();
    draft.write_chunk(b"artifact bytes").unwrap();
    let reference = artifacts.persist(draft).unwrap();
    let payloads =
        ArtifactPayloadStore::new(root.path().join("payloads"), Arc::clone(&artifacts))
            .unwrap();

    let opened = payloads
        .open_handle(&reference.handle, expires_at_ms())
        .unwrap();
    assert_eq!(opened.descriptor.payload_type, ArtifactPayloadType::Stdout);
    assert_eq!(opened.descriptor.name, "stdout.log");
    let chunk = payloads.read(&opened.payload_id, 0, 1024).unwrap();
    assert_eq!(STANDARD.decode(chunk.content).unwrap(), b"artifact bytes");
    assert!(chunk.eof);

    payloads.close(&opened.payload_id).unwrap();
}

#[test]
fn artifact_path_accepts_bare_workspace_relative_files() {
    let root = crate::testing::temp_dir();
    let workspace = root.path().join("workspace");
    fs::create_dir(&workspace).unwrap();
    fs::write(workspace.join("result.png"), b"image bytes").unwrap();
    let artifacts = ArtifactStore::new(root.path().join("artifacts")).unwrap();
    let payloads = ArtifactPayloadStore::new(root.path().join("payloads"), artifacts).unwrap();
    let opened = payloads
        .open_path(
            &workspace,
            "result.png",
            &DisabledSecurityPolicy,
            expires_at_ms(),
        )
        .unwrap();
    let chunk = payloads.read(&opened.payload_id, 0, 1024).unwrap();
    assert_eq!(STANDARD.decode(chunk.content).unwrap(), b"image bytes");
}

#[test]
fn regular_file_payload_is_a_stable_snapshot() {
    let root = crate::testing::temp_dir();
    let workspace = root.path().join("workspace");
    fs::create_dir(&workspace).unwrap();
    fs::write(workspace.join("result.bin"), b"before").unwrap();
    let artifacts = ArtifactStore::new(root.path().join("artifacts")).unwrap();
    let payloads = ArtifactPayloadStore::new(root.path().join("payloads"), artifacts).unwrap();

    let opened = payloads
        .open_path(
            &workspace,
            "./result.bin",
            &DisabledSecurityPolicy,
            expires_at_ms(),
        )
        .unwrap();
    fs::write(workspace.join("result.bin"), b"after").unwrap();

    let chunk = payloads.read(&opened.payload_id, 0, 1024).unwrap();
    assert_eq!(STANDARD.decode(chunk.content).unwrap(), b"before");
    assert_eq!(opened.descriptor.payload_type, ArtifactPayloadType::File);
    assert_eq!(opened.descriptor.payload_bytes, 6);
}

#[test]
fn streaming_reader_is_not_bounded_by_buffered_read_limit() {
    let root = crate::testing::temp_dir();
    let workspace = root.path().join("workspace");
    fs::create_dir(&workspace).unwrap();
    let bytes = vec![0x5a; MAX_READ_BYTES + 1024];
    fs::write(workspace.join("large.bin"), &bytes).unwrap();
    let artifacts = ArtifactStore::new(root.path().join("artifacts")).unwrap();
    let payloads = ArtifactPayloadStore::new(root.path().join("payloads"), artifacts).unwrap();
    let opened = payloads
        .open_path(
            &workspace,
            "./large.bin",
            &DisabledSecurityPolicy,
            expires_at_ms(),
        )
        .unwrap();

    assert!(
        payloads
            .read_bytes(&opened.payload_id, 0, MAX_READ_BYTES + 1)
            .is_err()
    );
    let mut reader = payloads
        .open_reader(&opened.payload_id, 0, MAX_READ_BYTES + 1024)
        .unwrap();
    let mut streamed = Vec::new();
    reader.read_to_end(&mut streamed).unwrap();
    assert_eq!(streamed, bytes);
}

#[test]
fn payload_open_and_read_do_not_run_unrelated_payload_gc() {
    let root = crate::testing::temp_dir();
    let workspace = root.path().join("workspace");
    fs::create_dir(&workspace).unwrap();
    fs::write(workspace.join("expired.txt"), b"expired").unwrap();
    fs::write(workspace.join("active.txt"), b"active").unwrap();
    fs::write(workspace.join("next.txt"), b"next").unwrap();
    let artifacts = ArtifactStore::new(root.path().join("artifacts")).unwrap();
    let payloads = ArtifactPayloadStore::new(root.path().join("payloads"), artifacts).unwrap();
    let policy = DisabledSecurityPolicy;

    let expired = payloads
        .open_path(&workspace, "./expired.txt", &policy, expires_at_ms())
        .unwrap();
    let active = payloads
        .open_path(&workspace, "./active.txt", &policy, expires_at_ms())
        .unwrap();
    let mut metadata = payloads.load_metadata(&expired.payload_id).unwrap();
    metadata.expires_at_ms = 0;
    payloads.write_metadata(&metadata).unwrap();

    payloads.read(&active.payload_id, 0, 1024).unwrap();
    assert!(payloads.metadata_path(&expired.payload_id).is_file());
    assert!(payloads.data_path(&expired.payload_id).is_file());

    payloads
        .open_path(&workspace, "./next.txt", &policy, expires_at_ms())
        .unwrap();
    assert!(payloads.metadata_path(&expired.payload_id).is_file());
    assert!(payloads.data_path(&expired.payload_id).is_file());

    payloads.collect_stale().unwrap();
    assert!(!payloads.metadata_path(&expired.payload_id).exists());
    assert!(!payloads.data_path(&expired.payload_id).exists());
}

#[cfg(unix)]
#[test]
fn regular_file_payload_keeps_the_resolved_source_anchored_after_parent_swap() {
    use std::os::unix::fs::symlink;

    use crate::instance::sandbox::path::{parse_requested_path, resolve_existing_target};

    let root = crate::testing::temp_dir();
    let outside = crate::testing::temp_dir();
    let workspace = root.path().join("workspace");
    fs::create_dir_all(workspace.join("safe")).unwrap();
    fs::write(workspace.join("safe/result.bin"), b"inside").unwrap();
    fs::write(outside.path().join("result.bin"), b"outside").unwrap();
    let requested = parse_requested_path("./safe/result.bin").unwrap();
    let resolved = resolve_existing_target(&workspace, &requested).unwrap();

    fs::rename(workspace.join("safe"), workspace.join("safe-old")).unwrap();
    symlink(outside.path(), workspace.join("safe")).unwrap();

    let artifacts = ArtifactStore::new(root.path().join("artifacts")).unwrap();
    let payloads = ArtifactPayloadStore::new(root.path().join("payloads"), artifacts).unwrap();
    let opened = payloads
        .open_resolved_path(&resolved, expires_at_ms())
        .unwrap();
    assert_eq!(opened.descriptor.name, "result.bin");
    let chunk = payloads.read(&opened.payload_id, 0, 1024).unwrap();
    assert_eq!(STANDARD.decode(chunk.content).unwrap(), b"inside");
}

#[test]
fn directory_payload_is_deterministic_tar_zstd_and_rejects_symlinks() {
    let root = crate::testing::temp_dir();
    let workspace = root.path().join("workspace");
    let source = workspace.join("dist");
    fs::create_dir_all(source.join("assets")).unwrap();
    fs::write(source.join("index.html"), b"index").unwrap();
    fs::write(source.join("assets/app.js"), b"app").unwrap();
    let artifacts = ArtifactStore::new(root.path().join("artifacts")).unwrap();
    let payloads = ArtifactPayloadStore::new(root.path().join("payloads"), artifacts).unwrap();

    let first = payloads
        .open_path(
            &workspace,
            "./dist",
            &DisabledSecurityPolicy,
            expires_at_ms(),
        )
        .unwrap();
    let second = payloads
        .open_path(
            &workspace,
            "./dist",
            &DisabledSecurityPolicy,
            expires_at_ms(),
        )
        .unwrap();
    assert_eq!(
        first.descriptor.payload_type,
        ArtifactPayloadType::DirectoryArchive
    );
    assert_eq!(
        first.descriptor.payload_blake3,
        second.descriptor.payload_blake3
    );
    assert_eq!(
        first.descriptor.manifest_blake3,
        second.descriptor.manifest_blake3
    );
    assert_eq!(first.descriptor.entry_count, Some(3));

    let chunk = payloads
        .read(&first.payload_id, 0, first.descriptor.payload_bytes)
        .unwrap();
    let archive_bytes = STANDARD.decode(chunk.content).unwrap();
    let decoder = zstd::stream::read::Decoder::new(archive_bytes.as_slice()).unwrap();
    let mut archive = tar::Archive::new(decoder);
    let mut names = archive
        .entries()
        .unwrap()
        .map(|entry| {
            entry
                .unwrap()
                .path()
                .unwrap()
                .to_string_lossy()
                .into_owned()
        })
        .collect::<Vec<_>>();
    names.sort();
    assert_eq!(names, ["assets", "assets/app.js", "index.html"]);

    #[cfg(unix)]
    {
        std::os::unix::fs::symlink("index.html", source.join("link")).unwrap();
        let error = payloads
            .open_path(
                &workspace,
                "./dist",
                &DisabledSecurityPolicy,
                expires_at_ms(),
            )
            .unwrap_err();
        assert_eq!(error.code, "artifact.directoryUnsafe");
    }
}

#[test]
fn payload_metadata_survives_store_reopen() {
    let root = crate::testing::temp_dir();
    let workspace = root.path().join("workspace");
    fs::create_dir(&workspace).unwrap();
    fs::write(workspace.join("stable.txt"), b"stable").unwrap();
    let artifacts = ArtifactStore::new(root.path().join("artifacts")).unwrap();
    let payload_root = root.path().join("payloads");
    let opened = ArtifactPayloadStore::new(payload_root.clone(), Arc::clone(&artifacts))
        .unwrap()
        .open_path(
            &workspace,
            "./stable.txt",
            &DisabledSecurityPolicy,
            expires_at_ms(),
        )
        .unwrap();

    let reopened = ArtifactPayloadStore::new(payload_root, artifacts).unwrap();
    let chunk = reopened.read(&opened.payload_id, 0, 1024).unwrap();
    assert_eq!(STANDARD.decode(chunk.content).unwrap(), b"stable");
}

#[test]
fn payload_startup_defers_gc_to_maintenance() {
    let root = crate::testing::temp_dir();
    let artifacts = ArtifactStore::new(root.path().join("artifacts")).unwrap();
    let payload_root = root.path().join("payloads");
    let payloads =
        ArtifactPayloadStore::new(payload_root.clone(), Arc::clone(&artifacts)).unwrap();
    drop(payloads);

    let orphan = uuid::Uuid::new_v4().to_string();
    let orphan_path = payload_root.join(format!("{orphan}.bin"));
    let unknown_path = payload_root.join("manual.bin");
    fs::write(&orphan_path, b"orphan").unwrap();
    fs::write(&unknown_path, b"keep").unwrap();

    let reopened = ArtifactPayloadStore::new(payload_root, artifacts).unwrap();
    assert!(orphan_path.is_file());
    assert!(unknown_path.is_file());

    reopened.collect_stale().unwrap();
    assert!(!orphan_path.exists());
    assert!(unknown_path.is_file());
}
