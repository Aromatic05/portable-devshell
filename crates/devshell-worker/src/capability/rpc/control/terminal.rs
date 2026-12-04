use std::sync::Arc;

use serde_json::json;

use crate::capability::rpc::router::{ControlHandler, control_handler, parse_params, serialize};
use crate::capability::terminal::{
    TerminalAttachInput, TerminalCommandInput, TerminalControlInput, TerminalDirectOfferInput,
    TerminalInspectInput, TerminalManager, TerminalOpenInput, TerminalResizeInput,
    TerminalWriteInput,
};

pub fn open(manager: TerminalManager) -> Arc<dyn ControlHandler> {
    control_handler(move |request| {
        serialize(manager.open(parse_params::<TerminalOpenInput>(request)?)?)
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

pub fn kill(manager: TerminalManager) -> Arc<dyn ControlHandler> {
    control_handler(move |request| {
        serialize(manager.kill(parse_params::<TerminalCommandInput>(request)?)?)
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
