use std::any::Any;
use std::sync::Arc;

pub mod error {
    #[derive(Clone, Debug)]
    pub struct RpcError {
        pub code: String,
        pub message: String,
        pub retryable: bool,
        pub details: Option<serde_json::Value>,
    }

    impl RpcError {
        pub fn new(code: impl Into<String>, message: impl Into<String>) -> Self {
            Self {
                code: code.into(),
                message: message.into(),
                retryable: false,
                details: None,
            }
        }

        pub fn with_details(mut self, details: serde_json::Value) -> Self {
            self.details = Some(details);
            self
        }
    }

    impl From<crate::instance::sandbox::path::PathError> for RpcError {
        fn from(error: crate::instance::sandbox::path::PathError) -> Self {
            Self::new(error.file_code(), error.message)
        }
    }
}

pub mod request {
    use serde::{Deserialize, Serialize};

    pub type RpcOwner = (String, String, String, String);

    #[derive(Clone, Debug, Default, Deserialize, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct RpcRequestContext {
        pub request_id: Option<String>,
        pub operation_id: Option<String>,
        pub wait_handoff: Option<bool>,
        pub grep_page_bytes: Option<usize>,
        pub task_creation_id: Option<String>,
        pub ctx_id: Option<String>,
        pub context_mode: Option<String>,
        pub extension_id: Option<String>,
        pub source: Option<String>,
        pub workspace: Option<String>,
        #[serde(default)]
        pub operation_lease_id: Option<String>,
        #[serde(default)]
        pub lease_ttl_ms: Option<u64>,
    }

    #[derive(Debug, Deserialize, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct RpcRequest {
        #[serde(rename = "type")]
        pub message_type: String,
        pub id: String,
        pub method: String,
        #[serde(default)]
        pub params: serde_json::Value,
        #[serde(default)]
        pub context: Option<RpcRequestContext>,
        /// Internal transport identity, never deserialized from a request body.
        #[serde(skip)]
        pub owner: Option<RpcOwner>,
    }

    impl RpcRequest {
        pub fn request(
            id: impl Into<String>,
            method: impl Into<String>,
            params: serde_json::Value,
        ) -> Self {
            Self {
                message_type: "request".to_string(),
                id: id.into(),
                method: method.into(),
                params,
                context: None,
                owner: None,
            }
        }
    }
}

pub mod response {
    use serde::{Deserialize, Serialize};

    use super::error::RpcError;

    #[derive(Debug, Deserialize, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct RpcResponse {
        #[serde(rename = "type")]
        pub message_type: String,
        pub id: String,
        pub ok: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub result: Option<serde_json::Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub error: Option<RpcErrorBody>,
    }

    #[derive(Debug, Deserialize, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct RpcErrorBody {
        pub code: String,
        pub message: String,
        pub retryable: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        pub details: Option<serde_json::Value>,
    }

    impl RpcResponse {
        pub fn success(id: impl Into<String>, result: serde_json::Value) -> Self {
            Self {
                message_type: "response".to_string(),
                id: id.into(),
                ok: true,
                result: Some(result),
                error: None,
            }
        }

        pub fn failure(id: impl Into<String>, error: RpcError) -> Self {
            Self {
                message_type: "response".to_string(),
                id: id.into(),
                ok: false,
                result: None,
                error: Some(RpcErrorBody {
                    code: error.code,
                    message: error.message,
                    retryable: error.retryable,
                    details: error.details,
                }),
            }
        }
    }
}

pub type RpcPermit = Box<dyn Any + Send + Sync>;

pub trait RpcDispatcher: Send + Sync {
    fn is_control_method(&self, method: &str) -> bool;
    fn is_cancellable_control_method(&self, method: &str) -> bool;
    fn acquire_tool_permit(
        &self,
        request: &request::RpcRequest,
    ) -> Result<RpcPermit, error::RpcError>;
    fn dispatch_tool(
        &self,
        request: request::RpcRequest,
        permit: RpcPermit,
    ) -> response::RpcResponse;
    fn acquire_control_permit(
        &self,
        request: &request::RpcRequest,
    ) -> Result<RpcPermit, error::RpcError>;
    fn dispatch_cancellable_control(
        &self,
        request: request::RpcRequest,
        permit: RpcPermit,
    ) -> response::RpcResponse;
    fn dispatch_control(&self, request: request::RpcRequest) -> response::RpcResponse;
    fn cancel_request(
        &self,
        id: &str,
        owner: Option<&request::RpcOwner>,
    ) -> Result<bool, error::RpcError>;
    fn shutdown_requested(&self) -> bool;
    fn register_notification_waker(
        &self,
        waker: Arc<dyn Fn() + Send + Sync>,
    ) -> Box<dyn Send + Sync>;
    fn try_pop_notification(&self) -> Result<Option<serde_json::Value>, String>;
}
