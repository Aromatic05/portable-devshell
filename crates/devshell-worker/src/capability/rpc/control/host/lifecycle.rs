pub mod handshake {
    use std::sync::Arc;

    use serde_json::json;

    use crate::capability::process::shell::ShellRuntime;
    use crate::capability::rpc::codec::{PROTOCOL_MIN_VERSION, PROTOCOL_VERSION};
    use crate::capability::rpc::error::RpcError;
    use crate::capability::rpc::path::protocol_path;
    use crate::capability::rpc::router::{ControlHandler, control_handler};
    use crate::daemon::process::WorkerRuntimeContext;
    use crate::host::environment::detect_environment;
    use crate::host::home::user_home_directory;
    use crate::instance::WorkerConfig;

    pub fn handler(config: WorkerConfig, runtime: WorkerRuntimeContext) -> Arc<dyn ControlHandler> {
        control_handler(move |request| {
            let protocol_range = request
                .params
                .get("protocolRange")
                .ok_or_else(|| RpcError::new("rpc.invalidParams", "missing protocolRange"))?;
            let min = protocol_range
                .get("min")
                .and_then(serde_json::Value::as_str)
                .ok_or_else(|| RpcError::new("rpc.invalidParams", "missing protocolRange.min"))?;
            let max = protocol_range
                .get("max")
                .and_then(serde_json::Value::as_str)
                .ok_or_else(|| RpcError::new("rpc.invalidParams", "missing protocolRange.max"))?;
            let worker_min = parse_protocol_version(PROTOCOL_MIN_VERSION)?;
            let worker_max = parse_protocol_version(PROTOCOL_VERSION)?;
            let min_version = parse_protocol_version(min)?;
            let max_version = parse_protocol_version(max)?;
            let lower = worker_min.max(min_version);
            let upper = worker_max.min(max_version);
            let negotiated_protocol_version = if min_version <= max_version
                && lower <= upper
                && lower.0 == worker_max.0
                && upper.0 == worker_max.0
            {
                json!(format!("{}.{}.{}", upper.0, upper.1, upper.2))
            } else {
                serde_json::Value::Null
            };

            if negotiated_protocol_version.is_null() {
                return Err(RpcError::new(
                    "worker.protocolVersionUnsupported",
                    "Worker protocol version is not supported by the client.",
                )
                .with_details(json!({
                    "workerProtocolVersion": PROTOCOL_VERSION,
                    "workerProtocolRange": {
                        "min": PROTOCOL_MIN_VERSION,
                        "max": PROTOCOL_VERSION
                    },
                    "protocolRange": protocol_range
                })));
            }

            let shell = ShellRuntime::detect().ok();
            let environment = detect_environment();
            let home_directory = user_home_directory()
                .map_err(|error| RpcError::new("worker.environmentUnavailable", error))?;
            Ok(json!({
                "homeDirectory": protocol_path(&home_directory),
                "instance": config.instance,
                "workerVersion": env!("CARGO_PKG_VERSION"),
                "workerSha256": runtime.worker_sha256,
                "protocolVersion": negotiated_protocol_version,
                "platform": {
                    "os": runtime.platform.os,
                    "arch": runtime.platform.arch,
                    "distribution": environment.distribution,
                    "packageManager": environment.package_manager,
                    "shell": shell.as_ref().map(|shell| json!({
                        "kind": shell.kind,
                        "executable": shell.executable,
                        "version": shell.version
                    }))
                },
                "capabilities": {
                    "tools": true,
                    "streaming": true,
                    "cancel": true,
                    "operationLease": true,
                    "selfUpdate": !crate::host::lifecycle::update::self_update_disabled(),
                    "terminalPty": crate::capability::rpc::control::terminal::capabilities()
                }
            }))
        })
    }

    fn parse_protocol_version(version: &str) -> Result<(u64, u64, u64), RpcError> {
        let mut parts = version.split('.');
        let major = parse_protocol_part(parts.next(), version)?;
        let minor = parse_protocol_part(parts.next(), version)?;
        let patch = parse_protocol_part(parts.next(), version)?;
        if parts.next().is_some() {
            return Err(invalid_protocol_version(version));
        }
        Ok((major, minor, patch))
    }

    fn parse_protocol_part(part: Option<&str>, version: &str) -> Result<u64, RpcError> {
        part.and_then(|value| value.parse::<u64>().ok())
            .ok_or_else(|| invalid_protocol_version(version))
    }

    fn invalid_protocol_version(version: &str) -> RpcError {
        RpcError::new(
            "rpc.invalidParams",
            format!("invalid protocol version {version}; expected x.y.z"),
        )
    }
}

pub mod ping {
    use std::sync::Arc;

    use serde_json::json;

    use crate::capability::rpc::router::{ControlHandler, control_handler};

    pub fn handler() -> Arc<dyn ControlHandler> {
        control_handler(|_| Ok(json!({ "pong": true })))
    }
}

pub mod status {
    use std::sync::Arc;

    use serde_json::json;

    use crate::capability::rpc::codec::PROTOCOL_VERSION;
    use crate::capability::rpc::router::{ControlHandler, control_handler};
    use crate::daemon::process::WorkerRuntimeContext;

    pub fn handler(runtime: WorkerRuntimeContext) -> Arc<dyn ControlHandler> {
        control_handler(move |_| {
            Ok(json!({
                "instance": runtime.instance.as_str(),
                "protocolVersion": PROTOCOL_VERSION,
                "workerVersion": env!("CARGO_PKG_VERSION"),
                "workerSha256": runtime.worker_sha256,
                "securityMode": match runtime.security_mode {
                    crate::instance::sandbox::SecurityMode::Disabled => "disabled",
                    crate::instance::sandbox::SecurityMode::Workspace => "workspace",
                }
            }))
        })
    }
}

pub mod stop {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::Duration;

    use serde_json::json;

    use crate::capability::rpc::error::RpcError;
    use crate::capability::rpc::router::{ActiveToolCallRegistry, ControlHandler, control_handler};

    const ACTIVE_TOOL_CALL_STOP_TIMEOUT: Duration = Duration::from_secs(5);
    const FAIL_STOP_ENV: &str = "DEVSHELL_WORKER_TEST_FAIL_STOP";

    pub fn handler(
        shutdown_requested: Arc<AtomicBool>,
        active_tool_calls: Arc<ActiveToolCallRegistry>,
    ) -> Arc<dyn ControlHandler> {
        control_handler(move |_| {
            if std::env::var(FAIL_STOP_ENV).as_deref() == Ok("1") {
                return Err(stop_error("injected worker stop failure".to_string()));
            }
            active_tool_calls.begin_stop().map_err(stop_error)?;
            active_tool_calls
                .wait_idle(ACTIVE_TOOL_CALL_STOP_TIMEOUT)
                .map_err(stop_error)?;
            shutdown_requested.store(true, Ordering::SeqCst);
            Ok(json!({ "stopping": true }))
        })
    }

    fn stop_error(message: String) -> RpcError {
        let mut error = RpcError::new("worker.stopFailed", message);
        error.retryable = true;
        error
    }
}

pub mod operation_lease {
    use std::sync::Arc;

    use serde::Deserialize;
    use serde_json::json;

    use crate::capability::rpc::error::RpcError;
    use crate::capability::rpc::lease::OperationLeaseRegistry;
    use crate::capability::rpc::router::{ControlHandler, control_handler, parse_params};

    #[derive(Debug, Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct LeaseRenewInput {
        lease_id: String,
        ttl_ms: u64,
    }

    #[derive(Debug, Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct LeaseRevokeInput {
        lease_id: String,
    }

    pub fn renew_handler(leases: Arc<OperationLeaseRegistry>) -> Arc<dyn ControlHandler> {
        control_handler(move |request| {
            let input: LeaseRenewInput = parse_params(request)?;
            let expires_at_ms =
                leases.renew(&input.lease_id, input.ttl_ms, request.owner.as_ref())?;
            Ok(json!({ "leaseId": input.lease_id, "expiresAtMs": expires_at_ms }))
        })
    }

    pub fn revoke_handler(leases: Arc<OperationLeaseRegistry>) -> Arc<dyn ControlHandler> {
        control_handler(move |request| {
            let input: LeaseRevokeInput = parse_params(request)?;
            if input.lease_id.trim().is_empty() {
                return Err(RpcError::new(
                    "rpc.invalidParams",
                    "leaseId must not be empty",
                ));
            }
            let revoked = leases.revoke(&input.lease_id, request.owner.as_ref())?;
            Ok(json!({ "leaseId": input.lease_id, "revoked": revoked }))
        })
    }
}
