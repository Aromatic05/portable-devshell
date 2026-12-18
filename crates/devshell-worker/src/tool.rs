pub mod bash;
pub mod contract;
pub mod environment;
pub mod file;
pub(crate) mod process;
pub mod registry;

pub use contract::{
    ToolCall, ToolCancellation, ToolCapability, ToolCatalogEntry, ToolError, ToolHandler, ToolName,
    ToolProgressEmitter,
};
pub use environment::{ToolCommandEnvironment, ToolCommandEnvironmentProvider};
pub use registry::ToolRegistry;

pub(crate) fn unix_time_millis() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
}

impl From<ToolError> for devshell_worker_core::rpc::error::RpcError {
    fn from(error: ToolError) -> Self {
        Self {
            code: error.code,
            message: error.message,
            retryable: error.retryable,
            details: error.details,
        }
    }
}
