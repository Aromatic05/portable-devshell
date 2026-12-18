use std::sync::Arc;

use serde_json::json;

use crate::capability::rpc::lease::{
    OperationLeaseRegistry, ResourceLeaseBindings, lookup_owned_binding,
    new_resource_lease_bindings, resolve_lease_params,
};
use crate::capability::rpc::router::{ControlHandler, control_handler, parse_params, serialize};
use crate::capability::terminal::{
    TerminalAttachInput, TerminalCommandInput, TerminalControlInput, TerminalDirectOfferInput,
    TerminalInspectInput, TerminalManager, TerminalOpenInput, TerminalResizeInput,
    TerminalWriteInput,
};

pub type TerminalLeaseBindings = ResourceLeaseBindings;
pub fn new_terminal_lease_bindings() -> TerminalLeaseBindings {
    new_resource_lease_bindings()
}

fn force_kill_logged(manager: &TerminalManager, terminal_id: &str, reason: &str) {
    if let Err(error) = manager.force_kill(terminal_id) {
        eprintln!(
            "failed to kill terminal {terminal_id} ({reason}): [{}] {}",
            error.code, error.message
        );
    }
}

pub fn open(
    manager: TerminalManager,
    leases: Arc<OperationLeaseRegistry>,
    bindings: TerminalLeaseBindings,
) -> Arc<dyn ControlHandler> {
    control_handler(move |request| {
        let input: TerminalOpenInput = parse_params(request)?;
        let (lease_id, ttl_ms) = resolve_lease_params(
            input.operation_lease_id.clone(),
            input.lease_ttl_ms,
            request.context.as_ref(),
        );
        if let Some(id) = lease_id.as_deref() {
            leases.ensure_registerable(id, ttl_ms, request.owner.as_ref())?;
        }
        let descriptor = manager.open(input)?;
        if let Some(id) = lease_id {
            let (kill_manager, expire_tid, rollback_tid) = (
                manager.clone(),
                descriptor.terminal_id.clone(),
                descriptor.terminal_id.clone(),
            );
            leases.bind_resource(
                &bindings,
                descriptor.terminal_id.clone(),
                &id,
                ttl_ms,
                request.owner.as_ref(),
                move || force_kill_logged(&kill_manager, &expire_tid, "operation lease expiry"),
                || force_kill_logged(&manager, &rollback_tid, "lease bind rollback"),
            )?;
        }
        serialize(descriptor)
    })
}

pub fn attach(manager: TerminalManager) -> Arc<dyn ControlHandler> {
    control_handler(move |request| {
        serialize(manager.attach(parse_params::<TerminalAttachInput>(request)?)?)
    })
}

pub fn write(manager: TerminalManager) -> Arc<dyn ControlHandler> {
    control_handler(move |request| manager.write(parse_params::<TerminalWriteInput>(request)?))
}

pub fn resize(manager: TerminalManager) -> Arc<dyn ControlHandler> {
    control_handler(move |request| manager.resize(parse_params::<TerminalResizeInput>(request)?))
}

pub fn kill(
    manager: TerminalManager,
    leases: Arc<OperationLeaseRegistry>,
    bindings: TerminalLeaseBindings,
) -> Arc<dyn ControlHandler> {
    control_handler(move |request| {
        let input: TerminalCommandInput = parse_params(request)?;
        let bound = lookup_owned_binding(&bindings, &input.terminal_id, request.owner.as_ref())?;
        let descriptor = manager.kill(input)?;
        if let Some(binding) = bound {
            leases.unbind_resource(&bindings, &descriptor.terminal_id, &binding);
        }
        serialize(descriptor)
    })
}

pub fn list(manager: TerminalManager) -> Arc<dyn ControlHandler> {
    control_handler(move |_| serialize(manager.list()?))
}

pub fn capabilities() -> serde_json::Value {
    let supported = cfg!(any(unix, windows));
    json!({ "supported": supported, "maxSessions": 16, "resize": supported, "replay": supported, "binaryFrames": false })
}

pub fn control(manager: TerminalManager) -> Arc<dyn ControlHandler> {
    control_handler(move |request| manager.control(parse_params::<TerminalControlInput>(request)?))
}

pub fn inspect(manager: TerminalManager) -> Arc<dyn ControlHandler> {
    control_handler(move |request| {
        serialize(manager.inspect(parse_params::<TerminalInspectInput>(request)?)?)
    })
}

pub fn direct_offer(manager: TerminalManager) -> Arc<dyn ControlHandler> {
    control_handler(move |request| {
        serialize(manager.direct_offer(parse_params::<TerminalDirectOfferInput>(request)?)?)
    })
}

pub fn direct_invalidate(manager: TerminalManager) -> Arc<dyn ControlHandler> {
    control_handler(move |request| {
        let terminal_id = request
            .params
            .get("terminalId")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        Ok(manager.direct_invalidate(terminal_id))
    })
}
