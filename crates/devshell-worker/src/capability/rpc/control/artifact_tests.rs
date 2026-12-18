use super::*;
use crate::capability::artifact::payload::ArtifactPayloadType;
use crate::capability::rpc::request::{RpcOwner, RpcRequest};
use crate::instance::sandbox::path::FilesystemCapability;
use crate::instance::sandbox::policy::{DisabledSecurityPolicy, SecurityError};
use crate::tool::ToolCancellation;

struct CancelDuringBegin(ToolCancellation);
impl SecurityPolicy for CancelDuringBegin {
    fn check_capability(&self, _: FilesystemCapability) -> Result<(), SecurityError> {
        self.0.cancel();
        Ok(())
    }
}

struct ReceiveFixture {
    _root: tempfile::TempDir,
    workspace: PathBuf,
    storage: PathBuf,
    receives: Arc<ArtifactReceiveStore>,
    leases: Arc<OperationLeaseRegistry>,
    bindings: ReceiveLeaseBindings,
}

impl ReceiveFixture {
    fn new() -> Self {
        let root = crate::testing::temp_dir();
        let (workspace, storage) = (root.path().join("workspace"), root.path().join("receives"));
        std::fs::create_dir(&workspace).unwrap();
        let receives = ArtifactReceiveStore::new(storage.clone()).unwrap();
        let leases =
            OperationLeaseRegistry::new(Arc::new(std::sync::atomic::AtomicBool::new(false)));
        Self {
            _root: root,
            workspace,
            storage,
            receives,
            leases,
            bindings: new_receive_lease_bindings(),
        }
    }
    fn desc(payload: &[u8], name: &str) -> ArtifactPayloadDescriptor {
        ArtifactPayloadDescriptor {
            payload_type: ArtifactPayloadType::File,
            name: name.into(),
            media_type: "application/octet-stream".into(),
            payload_bytes: payload.len(),
            payload_blake3: blake3::hash(payload).to_hex().to_string(),
            logical_bytes: None,
            entry_count: None,
            manifest_blake3: None,
        }
    }
    fn req(method: &str, params: serde_json::Value, owner: Option<&RpcOwner>) -> RpcRequest {
        let mut r = RpcRequest::request("r", method, params);
        r.owner = owner.cloned();
        r
    }
    fn begin(&self, target: &str, payload: &[u8], lease: &str, owner: Option<&RpcOwner>) -> String {
        let h = receive_begin(
            Arc::clone(&self.receives),
            Arc::new(DisabledSecurityPolicy),
            Arc::clone(&self.leases),
            Arc::clone(&self.bindings),
        );
        let id = h.handle(&Self::req("artifact.receive.begin", json!({
            "workspace": self.workspace, "targetPath": target, "descriptor": Self::desc(payload, target),
            "operationLeaseId": lease, "leaseTtlMs": 60_000,
        }), owner)).unwrap()["receiveId"].as_str().unwrap().to_string();
        self.receives.write_bytes(&id, 0, payload).unwrap();
        id
    }
}

#[test]
fn cancelled_begin_rolls_back_files_metadata_and_receive_quota() {
    let fx = ReceiveFixture::new();
    let cancel = ToolCancellation::default();
    let handler = receive_begin(
        Arc::clone(&fx.receives),
        Arc::new(CancelDuringBegin(cancel.clone())),
        Arc::clone(&fx.leases),
        Arc::clone(&fx.bindings),
    );
    let desc = ReceiveFixture::desc(b"", "empty.bin");
    let req = ReceiveFixture::req(
        "artifact.receive.begin",
        json!({"workspace": fx.workspace, "targetPath": "./c.bin", "descriptor": desc}),
        None,
    );
    assert_eq!(
        handler
            .handle_with_cancellation(&req, &cancel)
            .unwrap_err()
            .code,
        "tool.cancelled"
    );
    assert_eq!(std::fs::read_dir(&fx.storage).unwrap().count(), 0);
    let ids: Vec<_> = (0..256)
        .map(|i| {
            fx.receives
                .begin(
                    &ToolCancellation::default(),
                    &fx.workspace,
                    &DisabledSecurityPolicy,
                    ArtifactReceiveBeginInput {
                        descriptor: desc.clone(),
                        overwrite: false,
                        target_path: format!("./r-{i}.bin"),
                    },
                )
                .unwrap()
                .receive_id
        })
        .collect();
    for id in ids {
        fx.receives.abort(&id).unwrap();
    }
    assert_eq!(std::fs::read_dir(&fx.storage).unwrap().count(), 0);
}

#[test]
fn bound_lease_owner_isolation_and_partial_release_on_finish_and_abort() {
    let fx = ReceiveFixture::new();
    let finish = receive_finish(
        Arc::clone(&fx.receives),
        Arc::clone(&fx.leases),
        Arc::clone(&fx.bindings),
    );
    let abort = receive_abort(
        Arc::clone(&fx.receives),
        Arc::clone(&fx.leases),
        Arc::clone(&fx.bindings),
    );
    let (peer_a, peer_b): (RpcOwner, RpcOwner) = (
        (
            "a".into(),
            "artifact".into(),
            "artifact".into(),
            "ga".into(),
        ),
        (
            "b".into(),
            "artifact".into(),
            "artifact".into(),
            "gb".into(),
        ),
    );
    let (r1, r2) = (
        fx.begin("./one.bin", b"first", "shared", Some(&peer_a)),
        fx.begin("./two.bin", b"second", "shared", Some(&peer_a)),
    );
    assert_eq!(
        finish
            .handle(&ReceiveFixture::req(
                "artifact.receive.finish",
                json!({"receiveId": r1}),
                Some(&peer_b)
            ))
            .unwrap_err()
            .code,
        "permission_denied"
    );
    assert_eq!(
        abort
            .handle(&ReceiveFixture::req(
                "artifact.receive.abort",
                json!({"receiveId": r1}),
                Some(&peer_b)
            ))
            .unwrap_err()
            .code,
        "permission_denied"
    );
    assert_eq!(
        finish
            .handle(&ReceiveFixture::req(
                "artifact.receive.finish",
                json!({"receiveId": r1, "operationLeaseId": "other"}),
                Some(&peer_a)
            ))
            .unwrap_err()
            .code,
        "rpc.invalidParams"
    );
    finish
        .handle(&ReceiveFixture::req(
            "artifact.receive.finish",
            json!({"receiveId": r1}),
            Some(&peer_a),
        ))
        .unwrap();
    assert_eq!(
        std::fs::read(fx.workspace.join("one.bin")).unwrap(),
        b"first"
    );
    assert!(
        fx.leases.is_valid("shared", Some(&peer_a))
            && fx.leases.revoke("shared", Some(&peer_a)).unwrap()
    );
    assert!(
        finish
            .handle(&ReceiveFixture::req(
                "artifact.receive.finish",
                json!({"receiveId": r2}),
                Some(&peer_a)
            ))
            .is_err()
            && !fx.workspace.join("two.bin").exists()
    );
    let (a1, a2) = (
        fx.begin("./a.bin", b"a", "abort-shared", None),
        fx.begin("./b.bin", b"b", "abort-shared", None),
    );
    abort
        .handle(&ReceiveFixture::req(
            "artifact.receive.abort",
            json!({"receiveId": a1}),
            None,
        ))
        .unwrap();
    assert!(fx.leases.is_valid("abort-shared", None));
    abort
        .handle(&ReceiveFixture::req(
            "artifact.receive.abort",
            json!({"receiveId": a2}),
            None,
        ))
        .unwrap();
    assert!(
        !fx.leases.is_valid("abort-shared", None)
            && fx.bindings.lock().unwrap().is_empty()
            && std::fs::read_dir(&fx.storage).unwrap().count() == 0
    );
}
