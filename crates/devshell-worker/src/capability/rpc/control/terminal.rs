use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use serde_json::json;

use crate::capability::rpc::error::RpcError;
use crate::capability::rpc::lease::{DEFAULT_OPERATION_LEASE_TTL_MS, OperationLeaseRegistry};
use crate::capability::rpc::request::RpcOwner;
use crate::capability::rpc::router::{ControlHandler, control_handler, parse_params, serialize};
use crate::capability::terminal::{
    TerminalAttachInput, TerminalCommandInput, TerminalControlInput, TerminalDirectOfferInput,
    TerminalInspectInput, TerminalManager, TerminalOpenInput, TerminalResizeInput,
    TerminalWriteInput,
};

#[derive(Clone, Debug)]
pub struct TerminalLeaseBinding {
    lease_id: String,
    registration_id: u64,
    owner: Option<RpcOwner>,
}

pub type TerminalLeaseBindings = Arc<Mutex<HashMap<String, TerminalLeaseBinding>>>;

pub fn new_terminal_lease_bindings() -> TerminalLeaseBindings {
    Arc::new(Mutex::new(HashMap::new()))
}

pub fn open(
    manager: TerminalManager,
    leases: Arc<OperationLeaseRegistry>,
    bindings: TerminalLeaseBindings,
) -> Arc<dyn ControlHandler> {
    control_handler(move |request| {
        let input: TerminalOpenInput = parse_params(request)?;
        let ctx = request.context.as_ref();
        let lease_id = input
            .operation_lease_id
            .clone()
            .or_else(|| ctx.and_then(|c| c.operation_lease_id.clone()));
        let ttl_ms = input
            .lease_ttl_ms
            .or_else(|| ctx.and_then(|c| c.lease_ttl_ms))
            .unwrap_or(DEFAULT_OPERATION_LEASE_TTL_MS);
        let owner = request.owner.clone();
        if let Some(id) = lease_id.as_deref() {
            leases.ensure_registerable(id, ttl_ms, owner.as_ref())?;
        }
        let descriptor = manager.open(input)?;
        if let Some(id) = lease_id {
            let kill_manager = manager.clone();
            let cleanup_bindings = Arc::clone(&bindings);
            let tid = descriptor.terminal_id.clone();
            let registration_id = match leases.register(&id, ttl_ms, owner.as_ref(), move || {
                if let Ok(mut map) = cleanup_bindings.lock() {
                    map.remove(&tid);
                }
                if let Err(error) = kill_manager.force_kill(&tid) {
                    eprintln!(
                        "operation lease expiry failed to kill terminal {tid}: [{}] {}",
                        error.code, error.message
                    );
                }
            }) {
                Ok(reg_id) => reg_id,
                Err(error) => {
                    if let Err(kill_error) = manager.force_kill(&descriptor.terminal_id) {
                        eprintln!(
                            "failed to roll back terminal {} after lease registration error: [{}] {}",
                            descriptor.terminal_id, kill_error.code, kill_error.message
                        );
                    }
                    return Err(error);
                }
            };
            {
                let mut map = bindings.lock().map_err(|_| {
                    let _ = leases.release_registration(&id, owner.as_ref(), registration_id);
                    if let Err(kill_error) = manager.force_kill(&descriptor.terminal_id) {
                        eprintln!(
                            "failed to roll back terminal {} after lease binding lock poison: [{}] {}",
                            descriptor.terminal_id, kill_error.code, kill_error.message
                        );
                    }
                    RpcError::new(
                        "worker.leaseRegistryFailed",
                        "Terminal lease bindings lock poisoned.",
                    )
                })?;
                map.insert(
                    descriptor.terminal_id.clone(),
                    TerminalLeaseBinding {
                        lease_id: id.clone(),
                        registration_id,
                        owner: owner.clone(),
                    },
                );
            }
            if !leases.is_valid(&id, owner.as_ref()) {
                if let Ok(mut map) = bindings.lock()
                    && map
                        .get(&descriptor.terminal_id)
                        .is_some_and(|b| b.registration_id == registration_id)
                {
                    map.remove(&descriptor.terminal_id);
                }
                if let Err(kill_error) = manager.force_kill(&descriptor.terminal_id) {
                    eprintln!(
                        "failed to roll back terminal {} after immediate lease expiry: [{}] {}",
                        descriptor.terminal_id, kill_error.code, kill_error.message
                    );
                }
                return Err(RpcError::new(
                    "worker.leaseExpired",
                    "Operation lease has expired or been revoked.",
                ));
            }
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
        let bound = bindings
            .lock()
            .map_err(|_| {
                RpcError::new(
                    "worker.leaseRegistryFailed",
                    "Terminal lease bindings lock poisoned.",
                )
            })?
            .get(&input.terminal_id)
            .cloned();
        if let Some(binding) = bound.as_ref()
            && binding.owner != request.owner
        {
            return Err(RpcError::new(
                "permission_denied",
                "Terminal lease is owned by another caller.",
            ));
        }
        let descriptor = manager.kill(input)?;
        if let Some(binding) = bound {
            if let Ok(mut map) = bindings.lock()
                && map
                    .get(&descriptor.terminal_id)
                    .is_some_and(|b| b.registration_id == binding.registration_id)
            {
                map.remove(&descriptor.terminal_id);
            }
            let _ = leases.release_registration(
                &binding.lease_id,
                binding.owner.as_ref(),
                binding.registration_id,
            );
        }
        serialize(descriptor)
    })
}

pub fn list(manager: TerminalManager) -> Arc<dyn ControlHandler> {
    control_handler(move |_| serialize(manager.list()?))
}

pub fn capabilities() -> serde_json::Value {
    json!({
        "supported": cfg!(any(unix, windows)),
        "maxSessions": 16,
        "resize": cfg!(any(unix, windows)),
        "replay": cfg!(any(unix, windows)),
        "binaryFrames": false,
    })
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
        let params = request.params.as_object();
        let terminal_id = params
            .and_then(|obj| obj.get("terminalId"))
            .and_then(|v| v.as_str())
            .unwrap_or("");
        Ok(manager.direct_invalidate(terminal_id))
    })
}
