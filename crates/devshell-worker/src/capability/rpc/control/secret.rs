use std::sync::Arc;

use base64::Engine;
use base64::engine::general_purpose::STANDARD;
use serde::Deserialize;

use crate::capability::rpc::error::RpcError;
use crate::capability::rpc::router::{ControlHandler, control_handler, parse_params};
use crate::capability::secret::{
    SshTransportMode, read_secret_file, ssh_read_secret, ssh_write_secret, validate_file_mode,
    validate_max_bytes, write_secret_file,
};
use crate::instance::sandbox::SecurityPolicy;
use crate::tool::ToolError;

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SecretFileReadInput {
    path: String,
    workspace: Option<String>,
    max_bytes: Option<usize>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SecretFileWriteInput {
    path: String,
    workspace: Option<String>,
    bytes_base64: String,
    mode: Option<u32>,
    #[serde(default)]
    overwrite: bool,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SecretSshReadInput {
    host: String,
    remote_path: String,
    max_bytes: Option<usize>,
    transport: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct SecretSshWriteInput {
    host: String,
    remote_path: String,
    bytes_base64: String,
    mode: Option<u32>,
    #[serde(default)]
    overwrite: bool,
    transport: Option<String>,
}

pub fn file_read(policy: Arc<dyn SecurityPolicy>) -> Arc<dyn ControlHandler> {
    control_handler(move |request| {
        let input: SecretFileReadInput = parse_params(request)?;
        let max_bytes = validate_max_bytes(input.max_bytes).map_err(RpcError::from)?;
        let mut bytes = read_secret_file(
            &input.path,
            input.workspace.as_deref(),
            max_bytes,
            policy.as_ref(),
        )
        .map_err(RpcError::from)?;
        let len = bytes.len();
        let encoded = STANDARD.encode(&bytes);
        bytes.fill(0);
        Ok(serde_json::json!({
            "bytesBase64": encoded,
            "bytes": len,
        }))
    })
}

pub fn file_write(policy: Arc<dyn SecurityPolicy>) -> Arc<dyn ControlHandler> {
    control_handler(move |request| {
        let input: SecretFileWriteInput = parse_params(request)?;
        let mode = validate_file_mode(input.mode).map_err(RpcError::from)?;
        let mut bytes = STANDARD.decode(&input.bytes_base64).map_err(|err| {
            RpcError::from(ToolError::new(
                "secret.invalidEncoding",
                format!("invalid base64 payload: {err}"),
            ))
        })?;
        let len = bytes.len();
        let written = write_secret_file(
            &input.path,
            input.workspace.as_deref(),
            &bytes,
            mode,
            input.overwrite,
            policy.as_ref(),
        );
        bytes.fill(0);
        let written_path = written.map_err(RpcError::from)?;
        Ok(serde_json::json!({
            "path": written_path.to_string_lossy(),
            "bytes": len,
            "mode": format!("{mode:04o}"),
        }))
    })
}

pub fn ssh_read() -> Arc<dyn ControlHandler> {
    control_handler(move |request| {
        let input: SecretSshReadInput = parse_params(request)?;
        let max_bytes = validate_max_bytes(input.max_bytes).map_err(RpcError::from)?;
        let transport =
            SshTransportMode::parse(input.transport.as_deref()).map_err(RpcError::from)?;
        let (mut bytes, used_transport) =
            ssh_read_secret(&input.host, &input.remote_path, max_bytes, transport)
                .map_err(RpcError::from)?;
        let len = bytes.len();
        let encoded = STANDARD.encode(&bytes);
        bytes.fill(0);
        Ok(serde_json::json!({
            "bytesBase64": encoded,
            "bytes": len,
            "transport": used_transport,
        }))
    })
}

pub fn ssh_write() -> Arc<dyn ControlHandler> {
    control_handler(move |request| {
        let input: SecretSshWriteInput = parse_params(request)?;
        let mode = validate_file_mode(input.mode).map_err(RpcError::from)?;
        let transport =
            SshTransportMode::parse(input.transport.as_deref()).map_err(RpcError::from)?;
        let mut bytes = STANDARD.decode(&input.bytes_base64).map_err(|err| {
            RpcError::from(ToolError::new(
                "secret.invalidEncoding",
                format!("invalid base64 payload: {err}"),
            ))
        })?;
        let len = bytes.len();
        let result = ssh_write_secret(
            &input.host,
            &input.remote_path,
            &bytes,
            mode,
            input.overwrite,
            transport,
        );
        bytes.fill(0);
        let used_transport = result.map_err(RpcError::from)?;
        Ok(serde_json::json!({
            "host": input.host,
            "remotePath": input.remote_path,
            "bytes": len,
            "mode": format!("{mode:04o}"),
            "transport": used_transport,
        }))
    })
}
