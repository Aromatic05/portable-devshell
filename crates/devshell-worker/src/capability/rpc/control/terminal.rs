use std::sync::Arc;

use serde_json::json;

use crate::capability::rpc::lease::OperationLeaseRegistry;
use crate::capability::rpc::router::{ControlHandler, control_handler, parse_params, serialize};
use crate::capability::terminal::{
    TerminalAttachInput, TerminalCommandInput, TerminalControlInput, TerminalDirectOfferInput,
    TerminalInspectInput, TerminalManager, TerminalOpenInput, TerminalResizeInput,
    TerminalWriteInput,
};

pub fn open(
    manager: TerminalManager,
    leases: Arc<OperationLeaseRegistry>,
) -> Arc<dyn ControlHandler> {
    control_handler(move |request| {
        serialize(manager.open(
            parse_params::<TerminalOpenInput>(request)?,
            &leases,
            request.context.as_ref(),
            request.owner.as_ref(),
        )?)
    })
}

pub fn attach(manager: TerminalManager) -> Arc<dyn ControlHandler> {
    control_handler(move |request| {
        serialize(manager.attach(
            parse_params::<TerminalAttachInput>(request)?,
            request.owner.as_ref(),
        )?)
    })
}

pub fn write(manager: TerminalManager) -> Arc<dyn ControlHandler> {
    control_handler(move |request| {
        manager.write(
            parse_params::<TerminalWriteInput>(request)?,
            request.owner.as_ref(),
        )
    })
}

pub fn resize(manager: TerminalManager) -> Arc<dyn ControlHandler> {
    control_handler(move |request| {
        manager.resize(
            parse_params::<TerminalResizeInput>(request)?,
            request.owner.as_ref(),
        )
    })
}

pub fn kill(manager: TerminalManager) -> Arc<dyn ControlHandler> {
    control_handler(move |request| {
        serialize(manager.kill(
            parse_params::<TerminalCommandInput>(request)?,
            request.owner.as_ref(),
        )?)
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
    control_handler(move |request| {
        manager.control(
            parse_params::<TerminalControlInput>(request)?,
            request.owner.as_ref(),
        )
    })
}

pub fn inspect(manager: TerminalManager) -> Arc<dyn ControlHandler> {
    control_handler(move |request| {
        serialize(manager.inspect(
            parse_params::<TerminalInspectInput>(request)?,
            request.owner.as_ref(),
        )?)
    })
}

pub fn direct_offer(manager: TerminalManager) -> Arc<dyn ControlHandler> {
    control_handler(move |request| {
        serialize(manager.direct_offer(
            parse_params::<TerminalDirectOfferInput>(request)?,
            request.owner.as_ref(),
        )?)
    })
}

pub fn direct_invalidate(manager: TerminalManager) -> Arc<dyn ControlHandler> {
    control_handler(move |request| {
        let terminal_id = request
            .params
            .get("terminalId")
            .and_then(|v| v.as_str())
            .unwrap_or("");
        manager.direct_invalidate(terminal_id, request.owner.as_ref())
    })
}
