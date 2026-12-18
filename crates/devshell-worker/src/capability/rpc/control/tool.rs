use std::sync::Arc;

use serde_json::json;

use crate::capability::rpc::router::{ControlHandler, control_handler, serialize};
use crate::tool::ToolRegistry;

pub fn list_handler(tools: Arc<ToolRegistry>) -> Arc<dyn ControlHandler> {
    control_handler(move |_| serialize(json!({ "tools": tools.catalog() })))
}

pub mod session {
    use std::sync::Arc;

    use serde::Deserialize;

    use crate::capability::rpc::error::RpcError;
    use crate::capability::rpc::router::{ControlHandler, control_handler, parse_params};

    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct ToolSessionCloseInput {
        session_id: String,
    }

    pub fn handler() -> Arc<dyn ControlHandler> {
        control_handler(|request| {
            let input: ToolSessionCloseInput = parse_params(request)?;
            if input.session_id.is_empty() {
                return Err(RpcError::new(
                    "rpc.invalidParams",
                    "sessionId must not be empty",
                ));
            }
            Ok(serde_json::json!({ "closed": true }))
        })
    }
}

pub mod call {
    use std::sync::Arc;

    use serde::Deserialize;

    use crate::capability::rpc::error::RpcError;
    use crate::capability::rpc::router::{
        ActiveToolCallRegistry, ControlHandler, control_handler, parse_params,
    };

    #[derive(Debug, Deserialize)]
    #[serde(deny_unknown_fields)]
    #[serde(rename_all = "camelCase")]
    struct ToolCallCancelParams {
        rpc_request_id: String,
        ctx_id: String,
        #[serde(default)]
        reason: Option<String>,
    }

    pub fn handler(active_calls: Arc<ActiveToolCallRegistry>) -> Arc<dyn ControlHandler> {
        control_handler(move |request| {
            let params: ToolCallCancelParams = parse_params(request)?;
            if params.rpc_request_id.is_empty() || params.ctx_id.is_empty() {
                return Err(RpcError::new(
                    "rpc.invalidParams",
                    "rpcRequestId and ctxId must be non-empty.",
                ));
            }
            let cancelled = active_calls.cancel(
                &params.ctx_id,
                &params.rpc_request_id,
                request.owner.as_ref(),
            )?;
            Ok(serde_json::json!({
                "cancelled": cancelled,
                "reason": params.reason,
                "rpcRequestId": params.rpc_request_id,
                "ctxId": params.ctx_id,
            }))
        })
    }
}
