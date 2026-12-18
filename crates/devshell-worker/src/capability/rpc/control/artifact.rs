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
pub fn new_receive_lease_bindings() -> ReceiveLeaseBindings {
    new_resource_lease_bindings()
}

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
        serialize(
            json!({ "bundle": payloads.inspect_directory(&input.artifact_id).map_err(RpcError::from)? }),
        )
    })
}

pub fn bundle_list(payloads: Arc<ArtifactPayloadStore>) -> Arc<dyn ControlHandler> {
    control_handler(move |_| {
        serialize(json!({ "bundles": payloads.list_directories().map_err(RpcError::from)? }))
    })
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
        let input: PayloadCloseInput = parse_params(request)?;
        payloads.close(&input.payload_id).map_err(RpcError::from)?;
        Ok(json!({ "closed": true, "payloadId": input.payload_id }))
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
        let (lease_id, ttl_ms) = resolve_lease_params(
            input.operation_lease_id,
            input.lease_ttl_ms,
            request.context.as_ref(),
        );
        if let Some(id) = lease_id.as_deref() {
            leases.ensure_registerable(id, ttl_ms, request.owner.as_ref())?;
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
            let (abort_store, abort_id, rollback_id) = (
                Arc::clone(&receives),
                result.receive_id.clone(),
                result.receive_id.clone(),
            );
            leases.bind_resource(
                &bindings,
                result.receive_id.clone(),
                &id,
                ttl_ms,
                request.owner.as_ref(),
                move || {
                    let _ = abort_store.abort(&abort_id);
                },
                || {
                    let _ = receives.abort(&rollback_id);
                },
            )?;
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
        let (supplied_lease_id, _) =
            resolve_lease_params(input.operation_lease_id, None, request.context.as_ref());
        let bound = lookup_owned_binding(&bindings, &input.receive_id, request.owner.as_ref())?;
        let effective_lease = match (&bound, supplied_lease_id) {
            (Some(binding), supplied) => {
                if supplied.as_deref().is_some_and(|s| s != binding.lease_id) {
                    return Err(RpcError::new(
                        "rpc.invalidParams",
                        "operationLeaseId does not match the lease bound to this receive.",
                    ));
                }
                Some((binding.lease_id.clone(), binding.owner.clone()))
            }
            (None, Some(supplied)) => Some((supplied, request.owner.clone())),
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
            .map(|c| c as &dyn Fn() -> Result<(), ToolError>);
        let finished = receives
            .finish_cancellable(&input.receive_id, cancellation, lease_check)
            .map_err(RpcError::from);
        let should_unbind = finished.is_ok()
            || matches!(
                finished.as_ref().err().map(|e| e.code.as_str()),
                Some("tool.cancelled" | "artifact.leaseExpired")
            );
        if should_unbind && let Some(binding) = bound {
            leases.unbind_resource(&bindings, &input.receive_id, &binding);
        }
        serialize(finished?)
    })
}

pub fn receive_abort(
    receives: Arc<ArtifactReceiveStore>,
    leases: Arc<OperationLeaseRegistry>,
    bindings: ReceiveLeaseBindings,
) -> Arc<dyn ControlHandler> {
    control_handler(move |request| {
        let input: ReceiveIdInput = parse_params(request)?;
        let bound = lookup_owned_binding(&bindings, &input.receive_id, request.owner.as_ref())?;
        receives.abort(&input.receive_id).map_err(RpcError::from)?;
        if let Some(binding) = bound {
            leases.unbind_resource(&bindings, &input.receive_id, &binding);
        }
        Ok(json!({ "aborted": true, "receiveId": input.receive_id }))
    })
}

pub fn direct_receive_open(direct: Arc<ArtifactDirectTransfer>) -> Arc<dyn ControlHandler> {
    cancellable_control_handler(move |request, cancellation| {
        cancellation.check().map_err(RpcError::from)?;
        let input: ArtifactDirectReceiveOpenInput = parse_params(request)?;
        serialize(
            direct
                .open_receiver(cancellation, input)
                .map_err(RpcError::from)?,
        )
    })
}

pub fn direct_receive_close(direct: Arc<ArtifactDirectTransfer>) -> Arc<dyn ControlHandler> {
    control_handler(move |request| {
        let input: DirectReceiverIdInput = parse_params(request)?;
        direct
            .close_receiver(&input.receiver_id)
            .map_err(RpcError::from)?;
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
#[path = "artifact_tests.rs"]
mod tests;
