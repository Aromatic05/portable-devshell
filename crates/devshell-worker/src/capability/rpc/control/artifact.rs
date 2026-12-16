use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use serde::Deserialize;

use crate::capability::artifact::bundle::ArtifactDirectoryCommitInput;
use crate::capability::artifact::direct::{
    ArtifactDirectPushInput, ArtifactDirectReceiveOpenInput, ArtifactDirectTransfer,
};
use crate::capability::artifact::payload::{ArtifactPayloadDescriptor, ArtifactPayloadStore};
use crate::capability::artifact::receive::{ArtifactReceiveBeginInput, ArtifactReceiveStore};
use crate::capability::rpc::error::RpcError;
use crate::capability::rpc::lease::{DEFAULT_OPERATION_LEASE_TTL_MS, OperationLeaseRegistry};
use crate::capability::rpc::request::RpcOwner;
use crate::capability::rpc::router::{
    ControlHandler, cancellable_control_handler, control_handler, parse_params, serialize,
};
use crate::instance::sandbox::SecurityPolicy;
use crate::tool::ToolError;

#[derive(Clone, Debug)]
pub struct ReceiveLeaseBinding {
    lease_id: String,
    registration_id: u64,
    owner: Option<RpcOwner>,
}

pub type ReceiveLeaseBindings = Arc<Mutex<HashMap<String, ReceiveLeaseBinding>>>;

pub fn new_receive_lease_bindings() -> ReceiveLeaseBindings {
    Arc::new(Mutex::new(HashMap::new()))
}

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
struct ArtifactPayloadCloseInput {
    payload_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ArtifactRetainTextInput {
    text: String,
}

pub fn retain_text(payloads: Arc<ArtifactPayloadStore>) -> Arc<dyn ControlHandler> {
    control_handler(move |request| {
        let input: ArtifactRetainTextInput = parse_params(request)?;
        let reference = payloads.retain_text(&input.text).map_err(RpcError::from)?;
        serialize(serde_json::json!({
            "path": crate::capability::artifact::result_path::tool_result_path(&reference),
            "sourceBytes": reference.source_bytes,
            "expiresAtMs": reference.expires_at_ms
        }))
    })
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ArtifactBundleInspectInput {
    artifact_id: String,
}

pub fn bundle_commit(payloads: Arc<ArtifactPayloadStore>) -> Arc<dyn ControlHandler> {
    control_handler(move |request| {
        let input: ArtifactDirectoryCommitInput = parse_params(request)?;
        let record = payloads.commit_directory(input).map_err(RpcError::from)?;
        serialize(record)
    })
}

pub fn bundle_inspect(payloads: Arc<ArtifactPayloadStore>) -> Arc<dyn ControlHandler> {
    control_handler(move |request| {
        let input: ArtifactBundleInspectInput = parse_params(request)?;
        let record = payloads
            .inspect_directory(&input.artifact_id)
            .map_err(RpcError::from)?;
        serialize(serde_json::json!({ "bundle": record }))
    })
}

pub fn bundle_list(payloads: Arc<ArtifactPayloadStore>) -> Arc<dyn ControlHandler> {
    control_handler(move |_request| {
        let bundles = payloads.list_directories().map_err(RpcError::from)?;
        serialize(serde_json::json!({ "bundles": bundles }))
    })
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

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ArtifactReceiveIdInput {
    receive_id: String,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ArtifactDirectReceiverIdInput {
    receiver_id: String,
}

pub fn payload_open(
    payloads: Arc<ArtifactPayloadStore>,
    policy: Arc<dyn SecurityPolicy>,
) -> Arc<dyn ControlHandler> {
    cancellable_control_handler(move |request, cancellation| {
        cancellation.check().map_err(RpcError::from)?;
        let input: ArtifactPayloadOpenInput = parse_params(request)?;
        let result = match (
            input.handle.as_deref(),
            input.path.as_deref(),
            input.workspace.as_deref(),
        ) {
            (Some(handle), None, None) => payloads.open_handle(handle, input.expires_at_ms),
            (None, Some(path), Some(workspace)) if PathBuf::from(workspace).is_absolute() => {
                payloads.open_path_cancellable(
                    PathBuf::from(workspace).as_path(),
                    path,
                    policy.as_ref(),
                    input.expires_at_ms,
                    cancellation,
                )
            }
            (None, Some(_), Some(_)) => Err(ToolError::new(
                "rpc.invalidContext",
                "artifact workspace must be an absolute path",
            )),
            _ => Err(ToolError::new(
                "rpc.invalidParams",
                "handle requires no workspace; path requires an absolute workspace",
            )),
        }
        .map_err(RpcError::from)?;
        serialize(result)
    })
}

pub fn payload_close(payloads: Arc<ArtifactPayloadStore>) -> Arc<dyn ControlHandler> {
    control_handler(move |request| {
        let input: ArtifactPayloadCloseInput = parse_params(request)?;
        payloads.close(&input.payload_id).map_err(RpcError::from)?;
        Ok(serde_json::json!({
            "closed": true,
            "payloadId": input.payload_id
        }))
    })
}

pub fn receive_begin(
    receives: Arc<ArtifactReceiveStore>,
    policy: Arc<dyn SecurityPolicy>,
    leases: Arc<OperationLeaseRegistry>,
    bindings: ReceiveLeaseBindings,
) -> Arc<dyn ControlHandler> {
    cancellable_control_handler(move |request, cancellation| {
        cancellation.check().map_err(RpcError::from)?;
        let input: ArtifactReceiveBeginRpcInput = parse_params(request)?;
        if !PathBuf::from(&input.workspace).is_absolute() {
            return Err(RpcError::new(
                "rpc.invalidContext",
                "artifact workspace must be an absolute path",
            ));
        }
        let lease_id = input.operation_lease_id.or_else(|| {
            request
                .context
                .as_ref()
                .and_then(|ctx| ctx.operation_lease_id.clone())
        });
        let ttl_ms = input
            .lease_ttl_ms
            .or_else(|| request.context.as_ref().and_then(|ctx| ctx.lease_ttl_ms))
            .unwrap_or(DEFAULT_OPERATION_LEASE_TTL_MS);
        let owner = request.owner.clone();
        if let Some(id) = lease_id.as_deref() {
            leases.ensure_registerable(id, ttl_ms, owner.as_ref())?;
        }
        let result = receives
            .begin(
                cancellation,
                PathBuf::from(&input.workspace).as_path(),
                policy.as_ref(),
                ArtifactReceiveBeginInput {
                    descriptor: input.descriptor,
                    overwrite: input.overwrite,
                    target_path: input.target_path,
                },
            )
            .map_err(RpcError::from)?;
        if let Some(id) = lease_id {
            let abort_receives = Arc::clone(&receives);
            let cleanup_bindings = Arc::clone(&bindings);
            let receive_id = result.receive_id.clone();
            let registration_id = match leases.register(&id, ttl_ms, owner.as_ref(), move || {
                if let Ok(mut map) = cleanup_bindings.lock() {
                    map.remove(&receive_id);
                }
                let _ = abort_receives.abort(&receive_id);
            }) {
                Ok(reg_id) => reg_id,
                Err(error) => {
                    let _ = receives.abort(&result.receive_id);
                    return Err(error);
                }
            };
            {
                let mut map = bindings.lock().map_err(|_| {
                    let _ = leases.release_registration(&id, owner.as_ref(), registration_id);
                    let _ = receives.abort(&result.receive_id);
                    RpcError::new(
                        "worker.leaseRegistryFailed",
                        "Receive lease bindings lock poisoned.",
                    )
                })?;
                map.insert(
                    result.receive_id.clone(),
                    ReceiveLeaseBinding {
                        lease_id: id.clone(),
                        registration_id,
                        owner: owner.clone(),
                    },
                );
            }
            if !leases.is_valid(&id, owner.as_ref()) {
                if let Ok(mut map) = bindings.lock()
                    && map
                        .get(&result.receive_id)
                        .is_some_and(|b| b.registration_id == registration_id)
                {
                    map.remove(&result.receive_id);
                }
                let _ = receives.abort(&result.receive_id);
                return Err(RpcError::new(
                    "worker.leaseExpired",
                    "Operation lease has expired or been revoked.",
                ));
            }
        }
        serialize(result)
    })
}

pub fn receive_finish(
    receives: Arc<ArtifactReceiveStore>,
    leases: Arc<OperationLeaseRegistry>,
    bindings: ReceiveLeaseBindings,
) -> Arc<dyn ControlHandler> {
    cancellable_control_handler(move |request, cancellation| {
        let input: ArtifactReceiveFinishRpcInput = parse_params(request)?;
        let supplied_lease_id = input.operation_lease_id.or_else(|| {
            request
                .context
                .as_ref()
                .and_then(|ctx| ctx.operation_lease_id.clone())
        });
        let bound = bindings
            .lock()
            .map_err(|_| {
                RpcError::new(
                    "worker.leaseRegistryFailed",
                    "Receive lease bindings lock poisoned.",
                )
            })?
            .get(&input.receive_id)
            .cloned();
        let effective_lease = match (&bound, supplied_lease_id.as_deref()) {
            (Some(binding), supplied) => {
                if binding.owner != request.owner {
                    return Err(RpcError::new(
                        "permission_denied",
                        "Artifact receive lease is owned by another caller.",
                    ));
                }
                if let Some(supplied) = supplied
                    && supplied != binding.lease_id
                {
                    return Err(RpcError::new(
                        "rpc.invalidParams",
                        "operationLeaseId does not match the lease bound to this receive.",
                    ));
                }
                Some((binding.lease_id.clone(), binding.owner.clone()))
            }
            (None, Some(supplied)) => Some((supplied.to_string(), request.owner.clone())),
            (None, None) => None,
        };
        let validator = effective_lease.map(|(id, owner)| {
            let leases = Arc::clone(&leases);
            move || {
                if leases.is_valid(&id, owner.as_ref()) {
                    Ok(())
                } else {
                    Err(ToolError::new(
                        "artifact.leaseExpired",
                        "Operation lease has expired or been revoked.",
                    ))
                }
            }
        });
        let lease_check = validator
            .as_ref()
            .map(|check| check as &dyn Fn() -> Result<(), ToolError>);
        let finished = receives
            .finish_cancellable(&input.receive_id, cancellation, lease_check)
            .map_err(RpcError::from);
        match finished {
            Ok(result) => {
                if let Some(binding) = bound {
                    if let Ok(mut map) = bindings.lock()
                        && map
                            .get(&input.receive_id)
                            .is_some_and(|b| b.registration_id == binding.registration_id)
                    {
                        map.remove(&input.receive_id);
                    }
                    let _ = leases.release_registration(
                        &binding.lease_id,
                        binding.owner.as_ref(),
                        binding.registration_id,
                    );
                }
                serialize(result)
            }
            Err(error) => {
                if matches!(error.code.as_str(), "tool.cancelled" | "artifact.leaseExpired")
                    && let Some(binding) = bound
                {
                    if let Ok(mut map) = bindings.lock()
                        && map
                            .get(&input.receive_id)
                            .is_some_and(|b| b.registration_id == binding.registration_id)
                    {
                        map.remove(&input.receive_id);
                    }
                    let _ = leases.release_registration(
                        &binding.lease_id,
                        binding.owner.as_ref(),
                        binding.registration_id,
                    );
                }
                Err(error)
            }
        }
    })
}

pub fn receive_abort(
    receives: Arc<ArtifactReceiveStore>,
    leases: Arc<OperationLeaseRegistry>,
    bindings: ReceiveLeaseBindings,
) -> Arc<dyn ControlHandler> {
    control_handler(move |request| {
        let input: ArtifactReceiveIdInput = parse_params(request)?;
        let bound = bindings
            .lock()
            .map_err(|_| {
                RpcError::new(
                    "worker.leaseRegistryFailed",
                    "Receive lease bindings lock poisoned.",
                )
            })?
            .get(&input.receive_id)
            .cloned();
        if let Some(binding) = bound.as_ref()
            && binding.owner != request.owner
        {
            return Err(RpcError::new(
                "permission_denied",
                "Artifact receive lease is owned by another caller.",
            ));
        }
        receives.abort(&input.receive_id).map_err(RpcError::from)?;
        if let Some(binding) = bound {
            if let Ok(mut map) = bindings.lock()
                && map
                    .get(&input.receive_id)
                    .is_some_and(|b| b.registration_id == binding.registration_id)
            {
                map.remove(&input.receive_id);
            }
            let _ = leases.release_registration(
                &binding.lease_id,
                binding.owner.as_ref(),
                binding.registration_id,
            );
        }
        Ok(serde_json::json!({
            "aborted": true,
            "receiveId": input.receive_id
        }))
    })
}

pub fn direct_receive_open(direct: Arc<ArtifactDirectTransfer>) -> Arc<dyn ControlHandler> {
    cancellable_control_handler(move |request, cancellation| {
        cancellation.check().map_err(RpcError::from)?;
        let input: ArtifactDirectReceiveOpenInput = parse_params(request)?;
        let result = direct
            .open_receiver(cancellation, input)
            .map_err(RpcError::from)?;
        serialize(result)
    })
}

pub fn direct_receive_close(direct: Arc<ArtifactDirectTransfer>) -> Arc<dyn ControlHandler> {
    control_handler(move |request| {
        let input: ArtifactDirectReceiverIdInput = parse_params(request)?;
        direct
            .close_receiver(&input.receiver_id)
            .map_err(RpcError::from)?;
        Ok(serde_json::json!({
            "closed": true,
            "receiverId": input.receiver_id
        }))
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
    use crate::capability::rpc::request::RpcRequest;
    use crate::instance::sandbox::path::FilesystemCapability;
    use crate::instance::sandbox::policy::{DisabledSecurityPolicy, SecurityError};
    use crate::tool::ToolCancellation;

    struct CancelDuringBegin(ToolCancellation);
    impl SecurityPolicy for CancelDuringBegin {
        fn check_capability(&self, _: FilesystemCapability) -> Result<(), SecurityError> {
            // The RPC entry check already passed. Cancellation arrives inside
            // the allocator, before it publishes its receiveId.
            self.0.cancel();
            Ok(())
        }
    }

    #[test]
    fn cancelled_begin_rolls_back_files_metadata_and_receive_quota() {
        let root = crate::testing::temp_dir();
        let workspace = root.path().join("workspace");
        std::fs::create_dir(&workspace).unwrap();
        let storage = root.path().join("receives");
        let receives = ArtifactReceiveStore::new(storage.clone()).unwrap();
        let cancellation = ToolCancellation::default();
        let leases = OperationLeaseRegistry::new(Arc::new(std::sync::atomic::AtomicBool::new(false)));
        let bindings = new_receive_lease_bindings();
        let handler = receive_begin(
            Arc::clone(&receives),
            Arc::new(CancelDuringBegin(cancellation.clone())),
            leases,
            bindings,
        );
        let descriptor = ArtifactPayloadDescriptor {
            payload_type: ArtifactPayloadType::File,
            name: "empty.bin".to_string(),
            media_type: "application/octet-stream".to_string(),
            payload_bytes: 0,
            payload_blake3: blake3::hash(b"").to_hex().to_string(),
            logical_bytes: None,
            entry_count: None,
            manifest_blake3: None,
        };
        let request = RpcRequest::request(
            "begin",
            "artifact.receive.begin",
            serde_json::json!({
                "workspace": workspace, "targetPath": "./cancelled.bin", "descriptor": descriptor,
            }),
        );
        let error = handler
            .handle_with_cancellation(&request, &cancellation)
            .unwrap_err();
        assert_eq!(error.code, "tool.cancelled");
        assert_eq!(std::fs::read_dir(&storage).unwrap().count(), 0);
        // The cancelled allocation must leave every running receive slot free.
        let mut ids = Vec::new();
        for index in 0..256 {
            let result = receives
                .begin(
                    &ToolCancellation::default(),
                    &workspace,
                    &DisabledSecurityPolicy,
                    ArtifactReceiveBeginInput {
                        descriptor: descriptor.clone(),
                        overwrite: false,
                        target_path: format!("./receive-{index}.bin"),
                    },
                )
                .unwrap();
            ids.push(result.receive_id);
        }
        for id in ids {
            receives.abort(&id).unwrap();
        }
        assert_eq!(std::fs::read_dir(storage).unwrap().count(), 0);
    }

    fn test_descriptor(payload: &[u8], name: &str) -> ArtifactPayloadDescriptor {
        ArtifactPayloadDescriptor {
            payload_type: ArtifactPayloadType::File,
            name: name.to_string(),
            media_type: "application/octet-stream".to_string(),
            payload_bytes: payload.len(),
            payload_blake3: blake3::hash(payload).to_hex().to_string(),
            logical_bytes: None,
            entry_count: None,
            manifest_blake3: None,
        }
    }

    #[test]
    fn bound_receive_lease_enforced_on_finish_even_when_omitted_and_isolated_by_owner() {
        let root = crate::testing::temp_dir();
        let workspace = root.path().join("workspace");
        std::fs::create_dir(&workspace).unwrap();
        let storage = root.path().join("receives");
        let receives = ArtifactReceiveStore::new(storage.clone()).unwrap();
        let leases = OperationLeaseRegistry::new(Arc::new(std::sync::atomic::AtomicBool::new(false)));
        let bindings = new_receive_lease_bindings();

        let begin = receive_begin(
            Arc::clone(&receives),
            Arc::new(DisabledSecurityPolicy),
            Arc::clone(&leases),
            Arc::clone(&bindings),
        );
        let finish = receive_finish(
            Arc::clone(&receives),
            Arc::clone(&leases),
            Arc::clone(&bindings),
        );
        let abort = receive_abort(
            Arc::clone(&receives),
            Arc::clone(&leases),
            Arc::clone(&bindings),
        );

        let peer_a = (
            "peer-a".to_string(),
            "artifact".to_string(),
            "artifact".to_string(),
            "grant-a".to_string(),
        );
        let peer_b = (
            "peer-b".to_string(),
            "artifact".to_string(),
            "artifact".to_string(),
            "grant-b".to_string(),
        );

        let payload_one = b"first-payload";
        let payload_two = b"second-payload";
        let mut begin_one = RpcRequest::request(
            "b1",
            "artifact.receive.begin",
            serde_json::json!({
                "workspace": workspace,
                "targetPath": "./one.bin",
                "descriptor": test_descriptor(payload_one, "one.bin"),
                "operationLeaseId": "shared-artifact-lease",
                "leaseTtlMs": 60_000,
            }),
        );
        begin_one.owner = Some(peer_a.clone());
        let r1 = begin.handle(&begin_one).unwrap()["receiveId"]
            .as_str()
            .unwrap()
            .to_string();
        receives.write_bytes(&r1, 0, payload_one).unwrap();

        let mut begin_two = RpcRequest::request(
            "b2",
            "artifact.receive.begin",
            serde_json::json!({
                "workspace": workspace,
                "targetPath": "./two.bin",
                "descriptor": test_descriptor(payload_two, "two.bin"),
                "operationLeaseId": "shared-artifact-lease",
                "leaseTtlMs": 60_000,
            }),
        );
        begin_two.owner = Some(peer_a.clone());
        let r2 = begin.handle(&begin_two).unwrap()["receiveId"]
            .as_str()
            .unwrap()
            .to_string();
        receives.write_bytes(&r2, 0, payload_two).unwrap();

        // Peer B cannot finish or abort Peer A's leased receive.
        let mut wrong_owner_finish = RpcRequest::request(
            "f-wrong-owner",
            "artifact.receive.finish",
            serde_json::json!({ "receiveId": r1 }),
        );
        wrong_owner_finish.owner = Some(peer_b.clone());
        assert_eq!(
            finish.handle(&wrong_owner_finish).unwrap_err().code,
            "permission_denied"
        );

        let mut wrong_owner_abort = RpcRequest::request(
            "a-wrong-owner",
            "artifact.receive.abort",
            serde_json::json!({ "receiveId": r1 }),
        );
        wrong_owner_abort.owner = Some(peer_b);
        assert_eq!(
            abort.handle(&wrong_owner_abort).unwrap_err().code,
            "permission_denied"
        );

        // Passing a mismatched operationLeaseId on finish is rejected.
        let mut wrong_lease_finish = RpcRequest::request(
            "f-wrong-lease",
            "artifact.receive.finish",
            serde_json::json!({
                "receiveId": r1,
                "operationLeaseId": "different-lease",
            }),
        );
        wrong_lease_finish.owner = Some(peer_a.clone());
        assert_eq!(
            finish.handle(&wrong_lease_finish).unwrap_err().code,
            "rpc.invalidParams"
        );

        // Finishing r1 WITHOUT operationLeaseId still enforces the bound lease, commits r1,
        // and releases ONLY r1's registration (leaving r2's lease active!).
        let mut ok_finish = RpcRequest::request(
            "f-ok",
            "artifact.receive.finish",
            serde_json::json!({ "receiveId": r1 }),
        );
        ok_finish.owner = Some(peer_a.clone());
        finish.handle(&ok_finish).unwrap();
        assert_eq!(std::fs::read(workspace.join("one.bin")).unwrap(), payload_one);
        assert!(leases.is_valid("shared-artifact-lease", Some(&peer_a)));

        // Revoking the shared lease aborts r2 even though r1 already finished cleanly.
        assert!(leases.revoke("shared-artifact-lease", Some(&peer_a)).unwrap());
        let mut late_finish = RpcRequest::request(
            "f-late",
            "artifact.receive.finish",
            serde_json::json!({ "receiveId": r2 }),
        );
        late_finish.owner = Some(peer_a.clone());
        assert!(finish.handle(&late_finish).is_err());
        assert!(!workspace.join("two.bin").exists());
        assert_eq!(std::fs::read_dir(&storage).unwrap().count(), 0);
        assert!(bindings.lock().unwrap().is_empty());
    }

    #[test]
    fn receive_abort_releases_only_aborted_registration() {
        let root = crate::testing::temp_dir();
        let workspace = root.path().join("workspace");
        std::fs::create_dir(&workspace).unwrap();
        let storage = root.path().join("receives");
        let receives = ArtifactReceiveStore::new(storage.clone()).unwrap();
        let leases = OperationLeaseRegistry::new(Arc::new(std::sync::atomic::AtomicBool::new(false)));
        let bindings = new_receive_lease_bindings();

        let begin = receive_begin(
            Arc::clone(&receives),
            Arc::new(DisabledSecurityPolicy),
            Arc::clone(&leases),
            Arc::clone(&bindings),
        );
        let abort = receive_abort(
            Arc::clone(&receives),
            Arc::clone(&leases),
            Arc::clone(&bindings),
        );

        let r1 = begin
            .handle(&RpcRequest::request(
                "b1",
                "artifact.receive.begin",
                serde_json::json!({
                    "workspace": workspace,
                    "targetPath": "./a.bin",
                    "descriptor": test_descriptor(b"aaa", "a.bin"),
                    "operationLeaseId": "abort-shared-lease",
                }),
            ))
            .unwrap()["receiveId"]
            .as_str()
            .unwrap()
            .to_string();
        let r2 = begin
            .handle(&RpcRequest::request(
                "b2",
                "artifact.receive.begin",
                serde_json::json!({
                    "workspace": workspace,
                    "targetPath": "./b.bin",
                    "descriptor": test_descriptor(b"bbb", "b.bin"),
                    "operationLeaseId": "abort-shared-lease",
                }),
            ))
            .unwrap()["receiveId"]
            .as_str()
            .unwrap()
            .to_string();

        abort
            .handle(&RpcRequest::request(
                "a1",
                "artifact.receive.abort",
                serde_json::json!({ "receiveId": r1 }),
            ))
            .unwrap();
        assert!(leases.is_valid("abort-shared-lease", None));
        assert_eq!(bindings.lock().unwrap().len(), 1);

        abort
            .handle(&RpcRequest::request(
                "a2",
                "artifact.receive.abort",
                serde_json::json!({ "receiveId": r2 }),
            ))
            .unwrap();
        assert!(!leases.is_valid("abort-shared-lease", None));
        assert!(bindings.lock().unwrap().is_empty());
        assert_eq!(std::fs::read_dir(&storage).unwrap().count(), 0);
    }
}
