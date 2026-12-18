use super::{
    ArtifactReceiveBeginInput, ArtifactReceiveBeginResult, ArtifactReceiveFinishResult,
    ArtifactReceivePhase, ArtifactReceiveStore, ArtifactReceiveWriteResult, MAX_ACTIVE_RECEIVES,
    sibling_path,
};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use std::fs;
#[cfg(unix)]
use std::os::unix::fs::symlink;
use std::path::{Path, PathBuf};
use std::sync::{
    Arc,
    atomic::{AtomicBool, AtomicUsize, Ordering},
};
use std::time::{Duration, Instant};

impl ArtifactReceiveStore {
    pub(crate) fn write(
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

    pub(crate) fn finish(
        &self,
        receive_id: &str,
    ) -> Result<ArtifactReceiveFinishResult, ToolError> {
        self.finish_cancellable(receive_id, &ToolCancellation::default(), None)
    }
}
use crate::capability::artifact::payload::{ArtifactPayloadDescriptor, ArtifactPayloadType};
use crate::capability::rpc::lease::OperationLeaseRegistry;
use crate::instance::sandbox::policy::DisabledSecurityPolicy;
use crate::tool::{ToolCancellation, ToolError};

struct TestReceiveFixture {
    root: tempfile::TempDir,
    workspace: PathBuf,
    receive_root: PathBuf,
    store: Arc<ArtifactReceiveStore>,
}
impl TestReceiveFixture {
    fn new() -> Self {
        let root = crate::testing::temp_dir();
        let (workspace, receive_root) =
            (root.path().join("workspace"), root.path().join("receives"));
        fs::create_dir(&workspace).unwrap();
        let store = ArtifactReceiveStore::new(receive_root.clone()).unwrap();
        Self {
            root,
            workspace,
            receive_root,
            store,
        }
    }
    fn input(target_path: &str, payload: &[u8], overwrite: bool) -> ArtifactReceiveBeginInput {
        let name = Path::new(target_path)
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("file.bin")
            .into();
        ArtifactReceiveBeginInput {
            descriptor: ArtifactPayloadDescriptor {
                payload_type: ArtifactPayloadType::File,
                name,
                media_type: "application/octet-stream".into(),
                payload_bytes: payload.len(),
                payload_blake3: blake3::hash(payload).to_hex().to_string(),
                logical_bytes: None,
                entry_count: None,
                manifest_blake3: None,
            },
            overwrite,
            target_path: target_path.into(),
        }
    }
    fn begin(&self, target: &str, payload: &[u8], overwrite: bool) -> ArtifactReceiveBeginResult {
        self.store
            .begin(
                &ToolCancellation::default(),
                &self.workspace,
                &DisabledSecurityPolicy,
                Self::input(target, payload, overwrite),
            )
            .unwrap()
    }
    fn begin_written(
        &self,
        target: &str,
        payload: &[u8],
        overwrite: bool,
    ) -> ArtifactReceiveBeginResult {
        let b = self.begin(target, payload, overwrite);
        self.store
            .write(&b.receive_id, 0, STANDARD.encode(payload))
            .unwrap();
        b
    }
    fn stage_backup(&self, begun: &ArtifactReceiveBeginResult, target: &Path) -> PathBuf {
        let mut m = self.store.load_metadata(&begun.receive_id).unwrap();
        let backup = sibling_path(
            &m.target_path,
            &format!(".devshell-receive-{}.backup", begun.receive_id),
        )
        .unwrap();
        (m.phase, m.backup_path) = (ArtifactReceivePhase::Committing, Some(backup.clone()));
        self.store.write_metadata(&m).unwrap();
        fs::rename(target, &backup).unwrap();
        backup
    }
    fn setup_dir_overwrite(&self, keep: &[u8]) -> ArtifactReceiveBeginResult {
        fs::create_dir_all(self.workspace.join("target_dir")).unwrap();
        fs::write(self.workspace.join("target_dir/keep.txt"), keep).unwrap();
        self.begin_written("./target_dir", b"file-replacing-dir", true)
    }
    fn finish_failing_at(&self, id: &str, fail_at: usize, on_fail: impl Fn()) -> usize {
        let checks = AtomicUsize::new(0);
        let gate = || {
            if checks.fetch_add(1, Ordering::SeqCst) >= fail_at {
                on_fail();
                Err(ToolError::new("artifact.leaseExpired", "expired"))
            } else {
                Ok(())
            }
        };
        assert_eq!(
            self.store
                .finish_cancellable(id, &ToolCancellation::default(), Some(&gate))
                .unwrap_err()
                .code,
            "artifact.leaseExpired"
        );
        checks.load(Ordering::SeqCst)
    }
}

#[test]
fn active_receive_quota_and_startup_backup_restoration() {
    let fx = TestReceiveFixture::new();
    fx.store.lock().unwrap().active_receives = MAX_ACTIVE_RECEIVES - 1;
    let admitted = fx.begin("./admitted.bin", b"", false);
    assert_eq!(
        fx.store
            .begin(
                &ToolCancellation::default(),
                &fx.workspace,
                &DisabledSecurityPolicy,
                TestReceiveFixture::input("./rejected.bin", b"", false)
            )
            .unwrap_err()
            .code,
        "artifact.quotaExceeded"
    );
    fx.store.abort(&admitted.receive_id).unwrap();
    let target = fx.workspace.join("result.bin");
    fs::write(&target, b"original").unwrap();
    let begun = fx.begin_written("./result.bin", b"replacement", true);
    let backup = fx.stage_backup(&begun, &target);
    let receive_root = fx.receive_root.clone();
    drop(fx.store);
    drop(ArtifactReceiveStore::new(receive_root).unwrap());
    assert_eq!(fs::read(&target).unwrap(), b"original");
    assert!(!backup.exists() && !begun.temporary_path.exists());
}

#[cfg(unix)]
#[test]
fn startup_and_finish_reject_rebound_workspaces_safely() {
    let (fx, outside) = (TestReceiveFixture::new(), crate::testing::temp_dir());
    fs::create_dir_all(fx.workspace.join("safe")).unwrap();
    let rebound_fin = fx.begin_written("./safe/result.bin", b"received", false);
    fs::rename(fx.workspace.join("safe"), fx.workspace.join("safe-old")).unwrap();
    symlink(outside.path(), fx.workspace.join("safe")).unwrap();
    assert_eq!(
        fx.store.finish(&rebound_fin.receive_id).unwrap_err().code,
        "artifact.targetChanged"
    );
    assert!(
        !outside.path().join("result.bin").exists()
            && !fx.workspace.join("safe-old/result.bin").exists()
    );
    fx.store.abort(&rebound_fin.receive_id).unwrap();
    let target = fx.workspace.join("result.bin");
    fs::write(&target, b"original").unwrap();
    let begun = fx.begin("./result.bin", b"", true);
    let backup = fx.stage_backup(&begun, &target);
    let (receive_root, moved) = (
        fx.receive_root.clone(),
        fx.root.path().join("workspace-old"),
    );
    drop(fx.store);
    fs::rename(&fx.workspace, &moved).unwrap();
    symlink(outside.path(), &fx.workspace).unwrap();
    assert_eq!(
        ArtifactReceiveStore::new(receive_root.clone())
            .err()
            .unwrap()
            .code,
        "artifact.recoveryFailed"
    );
    assert!(
        moved.join(backup.file_name().unwrap()).exists()
            && receive_root
                .join(format!("{}.json", begun.receive_id))
                .exists()
    );
}

#[test]
fn pre_commit_gates_lease_expiry_and_valid_renew_commit() {
    let fx = TestReceiveFixture::new();
    let target = fx.workspace.join("result.bin");
    fs::write(&target, b"original-content").unwrap();
    let begun = fx.begin_written("./result.bin", b"replacement-content", true);
    assert_eq!(fx.finish_failing_at(&begun.receive_id, 3, || {}), 4);
    assert_eq!(fs::read(&target).unwrap(), b"original-content");
    let entries: Vec<_> = fs::read_dir(&fx.workspace)
        .unwrap()
        .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
        .collect();
    assert_eq!(entries, vec!["result.bin"]);
    let leases = OperationLeaseRegistry::new(Arc::new(AtomicBool::new(false)));
    let partial = fx.begin("./partial.bin", b"partial-transfer", false);
    fx.store
        .write(&partial.receive_id, 0, STANDARD.encode(b"part"))
        .unwrap();
    let (abort_store, abort_id) = (Arc::clone(&fx.store), partial.receive_id.clone());
    leases
        .register("expire-me", 30, None, move || {
            let _ = abort_store.abort(&abort_id);
        })
        .unwrap();
    let deadline = Instant::now() + Duration::from_secs(2);
    while Instant::now() < deadline
        && (leases.is_valid("expire-me", None) || partial.temporary_path.exists())
    {
        std::thread::sleep(Duration::from_millis(5));
    }
    assert!(!partial.temporary_path.exists() && !fx.workspace.join("partial.bin").exists());
    let committed = fx.begin_written("./committed.bin", b"valid-lease", false);
    let reg = leases.register("lease-valid", 80, None, || {}).unwrap();
    leases.renew("lease-valid", 30_000, None).unwrap();
    let ok_gate = || {
        if leases.is_valid("lease-valid", None) {
            Ok(())
        } else {
            Err(ToolError::new("artifact.leaseExpired", "expired"))
        }
    };
    assert_eq!(
        fx.store
            .finish_cancellable(
                &committed.receive_id,
                &ToolCancellation::default(),
                Some(&ok_gate)
            )
            .unwrap()
            .bytes,
        11
    );
    leases
        .release_registration("lease-valid", None, reg)
        .unwrap();
    assert_eq!(
        fs::read(fx.workspace.join("committed.bin")).unwrap(),
        b"valid-lease"
    );
    assert_eq!(fs::read_dir(&fx.receive_root).unwrap().count(), 0);
}

#[test]
fn overwrite_non_file_backup_restore_and_failure_preservation() {
    let fx = TestReceiveFixture::new();
    let begun = fx.setup_dir_overwrite(b"keep-me");
    assert_eq!(fx.finish_failing_at(&begun.receive_id, 4, || {}), 5);
    assert_eq!(
        fs::read(fx.workspace.join("target_dir/keep.txt")).unwrap(),
        b"keep-me"
    );
    assert!(
        fs::read_dir(&fx.receive_root).unwrap().count() == 0
            && fx.store.lock().unwrap().active_receives == 0
    );
    #[cfg(unix)]
    {
        let (fx2, outside) = (TestReceiveFixture::new(), crate::testing::temp_dir());
        let (moved, begun2) = (
            fx2.root.path().join("workspace-old"),
            fx2.setup_dir_overwrite(b"precious"),
        );
        fx2.finish_failing_at(&begun2.receive_id, 4, || {
            fs::create_dir_all(fx2.workspace.join("target_dir/blocker")).unwrap();
            fs::rename(&fx2.workspace, &moved).unwrap();
            symlink(outside.path(), &fx2.workspace).unwrap();
        });
        assert_eq!(
            fs::read(
                moved
                    .join(format!(".devshell-receive-{}.backup", begun2.receive_id))
                    .join("keep.txt")
            )
            .unwrap(),
            b"precious"
        );
        assert!(
            fx2.receive_root
                .join(format!("{}.json", begun2.receive_id))
                .exists()
                && fx2.store.lock().unwrap().active_receives == 1
        );
    }
}
