use std::path::PathBuf;
use std::sync::Arc;

use serde::Deserialize;
use serde_json::json;

use crate::capability::artifact::bundle::ArtifactDirectoryCommitInput;
use crate::capability::artifact::direct::{
    ArtifactDirectPushInput, ArtifactDirectReceiveOpenInput, ArtifactDirectTransfer,
};
use crate::capability::artifact::payload::{ArtifactPayloadDescriptor, ArtifactPayloadStore};
use crate::capability::artifact::receive::{ArtifactReceiveBeginInput, ArtifactReceiveStore};
use crate::capability::rpc::error::RpcError;
use crate::capability::rpc::lease::{
    OperationLeaseRegistry, ResourceLeaseBindings, lookup_owned_binding,
    new_resource_lease_bindings, resolve_lease_params,
};
use crate::capability::rpc::router::{
    ControlHandler, cancellable_control_handler, control_handler, parse_params, serialize,
};
use crate::instance::sandbox::SecurityPolicy;
use crate::tool::ToolError;

pub type ReceiveLeaseBindings = ResourceLeaseBindings;
pub fn new_receive_lease_bindings() -> ReceiveLeaseBindings { new_resource_lease_bindings() }

macro_rules! id_param {
    ($($name:ident => $field:ident),+ $(,)?) => {$(
        #[derive(Debug, Deserialize)]
        #[serde(rename_all = "camelCase", deny_unknown_fields)]
        struct $name { $field: String }
    )+};
}
id_param!(
    PayloadCloseInput => payload_id,
    RetainTextInput => text,
    BundleInspectInput => artifact_id,
    ReceiveIdInput => receive_id,
    DirectReceiverIdInput => receiver_id,
);

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ArtifactPayloadOpenInput {
    handle: Option<String>,
    path: Option<String>,
    expires_at_ms: u128,
    workspace: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ArtifactReceiveBeginRpcInput {
    descriptor: ArtifactPayloadDescriptor,
    #[serde(default)]
    overwrite: bool,
    target_path: String,
    workspace: String,
    #[serde(default)]
    operation_lease_id: Option<String>,
    #[serde(default)]
    lease_ttl_ms: Option<u64>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ArtifactReceiveFinishRpcInput {
    receive_id: String,
    #[serde(default)]
    operation_lease_id: Option<String>,
}

pub fn retain_text(payloads: Arc<ArtifactPayloadStore>) -> Arc<dyn ControlHandler> {
    control_handler(move |request| {
        let input: RetainTextInput = parse_params(request)?;
        let reference = payloads.retain_text(&input.text).map_err(RpcError::from)?;
        serialize(json!({
            "path": crate::capability::artifact::result_path::tool_result_path(&reference),
            "sourceBytes": reference.source_bytes,
            "expiresAtMs": reference.expires_at_ms
        }))
    })
}

pub fn bundle_commit(payloads: Arc<ArtifactPayloadStore>) -> Arc<dyn ControlHandler> {
    control_handler(move |request| {
        let input: ArtifactDirectoryCommitInput = parse_params(request)?;
        serialize(payloads.commit_directory(input).map_err(RpcError::from)?)
    })
}

pub fn bundle_inspect(payloads: Arc<ArtifactPayloadStore>) -> Arc<dyn ControlHandler> {
    control_handler(move |request| {
        let input: BundleInspectInput = parse_params(request)?;
        serialize(json!({ "bundle": payloads.inspect_directory(&input.artifact_id).map_err(RpcError::from)? }))
    })
}

pub fn bundle_list(payloads: Arc<ArtifactPayloadStore>) -> Arc<dyn ControlHandler> {
    control_handler(move |_| {
        serialize(json!({ "bundles": payloads.list_directories().map_err(RpcError::from)? }))
    })
}

pub fn payload_open(payloads: Arc<ArtifactPayloadStore>, policy: Arc<dyn SecurityPolicy>) -> Arc<dyn ControlHandler> {
    cancellable_control_handler(move |request, cancellation| {
        cancellation.check().map_err(RpcError::from)?;
        let input: ArtifactPayloadOpenInput = parse_params(request)?;
        let result = match (input.handle.as_deref(), input.path.as_deref(), input.workspace.as_deref()) {
            (Some(handle), None, None) => payloads.open_handle(handle, input.expires_at_ms),
            (None, Some(path), Some(workspace)) if PathBuf::from(workspace).is_absolute() => {
                payloads.open_path_cancellable(PathBuf::from(workspace).as_path(), path, policy.as_ref(), input.expires_at_ms, cancellation)
            }
            (None, Some(_), Some(_)) => Err(ToolError::new("rpc.invalidContext", "artifact workspace must be an absolute path")),
            _ => Err(ToolError::new("rpc.invalidParams", "handle requires no workspace; path requires an absolute workspace")),
        }
        .map_err(RpcError::from)?;
        serialize(result)
    })
}

pub fn payload_close(payloads: Arc<ArtifactPayloadStore>) -> Arc<dyn ControlHandler> {
    control_handler(move |request| {
        let input: PayloadCloseInput = parse_params(request)?;
        payloads.close(&input.payload_id).map_err(RpcError::from)?;
        Ok(json!({ "closed": true, "payloadId": input.payload_id }))
    })
}

pub fn receive_begin(receives: Arc<ArtifactReceiveStore>, policy: Arc<dyn SecurityPolicy>, leases: Arc<OperationLeaseRegistry>, bindings: ReceiveLeaseBindings) -> Arc<dyn ControlHandler> {
    cancellable_control_handler(move |request, cancellation| {
        cancellation.check().map_err(RpcError::from)?;
        let input: ArtifactReceiveBeginRpcInput = parse_params(request)?;
        if !PathBuf::from(&input.workspace).is_absolute() {
            return Err(RpcError::new("rpc.invalidContext", "artifact workspace must be an absolute path"));
        }
        let (lease_id, ttl_ms) = resolve_lease_params(input.operation_lease_id, input.lease_ttl_ms, request.context.as_ref());
        if let Some(id) = lease_id.as_deref() {
            leases.ensure_registerable(id, ttl_ms, request.owner.as_ref())?;
        }
        let result = receives
            .begin(cancellation, PathBuf::from(&input.workspace).as_path(), policy.as_ref(), ArtifactReceiveBeginInput {
                descriptor: input.descriptor, overwrite: input.overwrite, target_path: input.target_path,
            })
            .map_err(RpcError::from)?;
        if let Some(id) = lease_id {
            let (abort_store, abort_id, rollback_id) = (Arc::clone(&receives), result.receive_id.clone(), result.receive_id.clone());
            leases.bind_resource(
                &bindings, result.receive_id.clone(), &id, ttl_ms, request.owner.as_ref(),
                move || { let _ = abort_store.abort(&abort_id); },
                || { let _ = receives.abort(&rollback_id); },
            )?;
        }
        serialize(result)
    })
}

pub fn receive_finish(receives: Arc<ArtifactReceiveStore>, leases: Arc<OperationLeaseRegistry>, bindings: ReceiveLeaseBindings) -> Arc<dyn ControlHandler> {
    cancellable_control_handler(move |request, cancellation| {
        let input: ArtifactReceiveFinishRpcInput = parse_params(request)?;
        let (supplied_lease_id, _) = resolve_lease_params(input.operation_lease_id, None, request.context.as_ref());
        let bound = lookup_owned_binding(&bindings, &input.receive_id, request.owner.as_ref())?;
        let effective_lease = match (&bound, supplied_lease_id) {
            (Some(binding), supplied) => {
                if supplied.as_deref().is_some_and(|s| s != binding.lease_id) {
                    return Err(RpcError::new("rpc.invalidParams", "operationLeaseId does not match the lease bound to this receive."));
                }
                Some((binding.lease_id.clone(), binding.owner.clone()))
            }
            (None, Some(supplied)) => Some((supplied, request.owner.clone())),
            (None, None) => None,
        };
        let validator = effective_lease.map(|(id, owner)| {
            let leases = Arc::clone(&leases);
            move || if leases.is_valid(&id, owner.as_ref()) { Ok(()) } else {
                Err(ToolError::new("artifact.leaseExpired", "Operation lease has expired or been revoked."))
            }
        });
        let lease_check = validator.as_ref().map(|c| c as &dyn Fn() -> Result<(), ToolError>);
        let finished = receives.finish_cancellable(&input.receive_id, cancellation, lease_check).map_err(RpcError::from);
        let should_unbind = finished.is_ok()
            || matches!(finished.as_ref().err().map(|e| e.code.as_str()), Some("tool.cancelled" | "artifact.leaseExpired"));
        if should_unbind && let Some(binding) = bound {
            leases.unbind_resource(&bindings, &input.receive_id, &binding);
        }
        serialize(finished?)
    })
}

pub fn receive_abort(receives: Arc<ArtifactReceiveStore>, leases: Arc<OperationLeaseRegistry>, bindings: ReceiveLeaseBindings) -> Arc<dyn ControlHandler> {
    control_handler(move |request| {
        let input: ReceiveIdInput = parse_params(request)?;
        let bound = lookup_owned_binding(&bindings, &input.receive_id, request.owner.as_ref())?;
        receives.abort(&input.receive_id).map_err(RpcError::from)?;
        if let Some(binding) = bound { leases.unbind_resource(&bindings, &input.receive_id, &binding); }
        Ok(json!({ "aborted": true, "receiveId": input.receive_id }))
    })
}

pub fn direct_receive_open(direct: Arc<ArtifactDirectTransfer>) -> Arc<dyn ControlHandler> {
    cancellable_control_handler(move |request, cancellation| {
        cancellation.check().map_err(RpcError::from)?;
        let input: ArtifactDirectReceiveOpenInput = parse_params(request)?;
        serialize(direct.open_receiver(cancellation, input).map_err(RpcError::from)?)
    })
}

pub fn direct_receive_close(direct: Arc<ArtifactDirectTransfer>) -> Arc<dyn ControlHandler> {
    control_handler(move |request| {
        let input: DirectReceiverIdInput = parse_params(request)?;
        direct.close_receiver(&input.receiver_id).map_err(RpcError::from)?;
        Ok(json!({ "closed": true, "receiverId": input.receiver_id }))
    })
}

pub fn direct_payload_push(direct: Arc<ArtifactDirectTransfer>) -> Arc<dyn ControlHandler> {
    control_handler(move |request| {
        let input: ArtifactDirectPushInput = parse_params(request)?;
        serialize(direct.push_chunk(input).map_err(RpcError::from)?)
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::capability::artifact::payload::ArtifactPayloadType;
    use crate::capability::rpc::request::{RpcOwner, RpcRequest};
    use crate::instance::sandbox::path::FilesystemCapability;
    use crate::instance::sandbox::policy::{DisabledSecurityPolicy, SecurityError};
    use crate::tool::ToolCancellation;

    struct CancelDuringBegin(ToolCancellation);
    impl SecurityPolicy for CancelDuringBegin {
        fn check_capability(&self, _: FilesystemCapability) -> Result<(), SecurityError> { self.0.cancel(); Ok(()) }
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
            let leases = OperationLeaseRegistry::new(Arc::new(std::sync::atomic::AtomicBool::new(false)));
            Self { _root: root, workspace, storage, receives, leases, bindings: new_receive_lease_bindings() }
        }
        fn desc(payload: &[u8], name: &str) -> ArtifactPayloadDescriptor {
            ArtifactPayloadDescriptor {
                payload_type: ArtifactPayloadType::File, name: name.into(), media_type: "application/octet-stream".into(),
                payload_bytes: payload.len(), payload_blake3: blake3::hash(payload).to_hex().to_string(),
                logical_bytes: None, entry_count: None, manifest_blake3: None,
            }
        }
        fn req(method: &str, params: serde_json::Value, owner: Option<&RpcOwner>) -> RpcRequest {
            let mut r = RpcRequest::request("r", method, params); r.owner = owner.cloned(); r
        }
        fn begin(&self, target: &str, payload: &[u8], lease: &str, owner: Option<&RpcOwner>) -> String {
            let h = receive_begin(Arc::clone(&self.receives), Arc::new(DisabledSecurityPolicy), Arc::clone(&self.leases), Arc::clone(&self.bindings));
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
        let handler = receive_begin(Arc::clone(&fx.receives), Arc::new(CancelDuringBegin(cancel.clone())), Arc::clone(&fx.leases), Arc::clone(&fx.bindings));
        let desc = ReceiveFixture::desc(b"", "empty.bin");
        let req = ReceiveFixture::req("artifact.receive.begin", json!({"workspace": fx.workspace, "targetPath": "./c.bin", "descriptor": desc}), None);
        assert_eq!(handler.handle_with_cancellation(&req, &cancel).unwrap_err().code, "tool.cancelled");
        assert_eq!(std::fs::read_dir(&fx.storage).unwrap().count(), 0);
        let ids: Vec<_> = (0..256).map(|i| fx.receives.begin(&ToolCancellation::default(), &fx.workspace, &DisabledSecurityPolicy, ArtifactReceiveBeginInput { descriptor: desc.clone(), overwrite: false, target_path: format!("./r-{i}.bin") }).unwrap().receive_id).collect();
        for id in ids { fx.receives.abort(&id).unwrap(); }
        assert_eq!(std::fs::read_dir(&fx.storage).unwrap().count(), 0);
    }

    #[test]
    fn bound_lease_owner_isolation_and_partial_release_on_finish_and_abort() {
        let fx = ReceiveFixture::new();
        let finish = receive_finish(Arc::clone(&fx.receives), Arc::clone(&fx.leases), Arc::clone(&fx.bindings));
        let abort = receive_abort(Arc::clone(&fx.receives), Arc::clone(&fx.leases), Arc::clone(&fx.bindings));
        let (peer_a, peer_b): (RpcOwner, RpcOwner) = (("a".into(), "artifact".into(), "artifact".into(), "ga".into()), ("b".into(), "artifact".into(), "artifact".into(), "gb".into()));
        let (r1, r2) = (fx.begin("./one.bin", b"first", "shared", Some(&peer_a)), fx.begin("./two.bin", b"second", "shared", Some(&peer_a)));
        assert_eq!(finish.handle(&ReceiveFixture::req("artifact.receive.finish", json!({"receiveId": r1}), Some(&peer_b))).unwrap_err().code, "permission_denied");
        assert_eq!(abort.handle(&ReceiveFixture::req("artifact.receive.abort", json!({"receiveId": r1}), Some(&peer_b))).unwrap_err().code, "permission_denied");
        assert_eq!(finish.handle(&ReceiveFixture::req("artifact.receive.finish", json!({"receiveId": r1, "operationLeaseId": "other"}), Some(&peer_a))).unwrap_err().code, "rpc.invalidParams");
        finish.handle(&ReceiveFixture::req("artifact.receive.finish", json!({"receiveId": r1}), Some(&peer_a))).unwrap();
        assert_eq!(std::fs::read(fx.workspace.join("one.bin")).unwrap(), b"first");
        assert!(fx.leases.is_valid("shared", Some(&peer_a)) && fx.leases.revoke("shared", Some(&peer_a)).unwrap());
        assert!(finish.handle(&ReceiveFixture::req("artifact.receive.finish", json!({"receiveId": r2}), Some(&peer_a))).is_err() && !fx.workspace.join("two.bin").exists());
        let (a1, a2) = (fx.begin("./a.bin", b"a", "abort-shared", None), fx.begin("./b.bin", b"b", "abort-shared", None));
        abort.handle(&ReceiveFixture::req("artifact.receive.abort", json!({"receiveId": a1}), None)).unwrap();
        assert!(fx.leases.is_valid("abort-shared", None));
        abort.handle(&ReceiveFixture::req("artifact.receive.abort", json!({"receiveId": a2}), None)).unwrap();
        assert!(!fx.leases.is_valid("abort-shared", None) && fx.bindings.lock().unwrap().is_empty() && std::fs::read_dir(&fx.storage).unwrap().count() == 0);
    }
}
