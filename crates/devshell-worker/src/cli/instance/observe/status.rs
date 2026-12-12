use serde::Serialize;

use crate::capability::rpc::bridge::send_request;
use crate::capability::rpc::request::RpcRequest;
use crate::cli::InstanceArgs;
use crate::daemon::process::{self, DaemonState};
use crate::host::lifecycle::service::{self, ServiceStatus};
use crate::instance::{InstanceName, read_config};
use crate::instance::storage::InstancePaths;
use crate::transport::endpoint::channel::EndpointPaths;
use crate::transport::reverse::state::{self, ReverseConnectionState};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StatusResponse {
    ok: bool,
    instance: String,
    host: String,
    mode: &'static str,
    enrolled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    controller_url: Option<String>,
    state: &'static str,
    pub(crate) running: bool,
    pid: Option<u32>,
    #[serde(rename = "workerSha256")]
    pub(crate) worker_sha256: Option<String>,
    pub(crate) worker_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    reverse: Option<ReverseConnectionState>,
    #[serde(skip_serializing_if = "Option::is_none")]
    service: Option<ServiceStatus>,
}

pub(crate) fn local_hostname() -> String {
    #[cfg(unix)]
    {
        let mut buf = [0_u8; 256];
        let rc = unsafe { libc::gethostname(buf.as_mut_ptr().cast(), buf.len()) };
        if rc == 0 {
            let len = buf.iter().position(|&b| b == 0).unwrap_or(buf.len());
            if let Ok(name) = std::str::from_utf8(&buf[..len])
                && !name.trim().is_empty()
            {
                return name.trim().to_string();
            }
        }
    }
    std::env::var("HOSTNAME")
        .or_else(|_| std::env::var("COMPUTERNAME"))
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty())
        .unwrap_or_else(|| "unknown".to_string())
}

pub fn run(args: InstanceArgs) -> Result<String, String> {
    let instance = InstanceName::parse(&args.instance)?;
    serde_json::to_string_pretty(&inspect(&instance)?).map_err(|error| error.to_string())
}

pub(crate) fn inspect(instance: &InstanceName) -> Result<StatusResponse, String> {
    let instance_paths = InstancePaths::resolve(instance)?;
    let socket_paths = EndpointPaths::resolve(instance)?;
    let reverse_config = if instance_paths.config_file.exists() {
        read_config(&instance_paths, instance)
            .ok()
            .and_then(|config| config.reverse)
    } else {
        None
    };
    let enrolled = reverse_config.is_some();
    let mode = if enrolled { "reverse" } else { "local" };
    let controller_url = reverse_config
        .as_ref()
        .map(|config| state::sanitize_endpoint(&config.controller_url));
    let pid = process::read_pid(&instance_paths);
    let daemon_state = process::daemon_state(&instance_paths, &socket_paths);
    let daemon_status = if daemon_state == DaemonState::Running {
        send_request(
            &socket_paths.socket_file,
            &RpcRequest::request("status-1", "worker.status", serde_json::json!({})),
        )?
        .result
    } else {
        None
    };
    let worker_sha256 = daemon_status
        .as_ref()
        .and_then(|result| result.get("workerSha256"))
        .and_then(serde_json::Value::as_str)
        .map(ToString::to_string);

    let (state, running) = match daemon_state {
        DaemonState::Running => ("running", true),
        DaemonState::Stopped => ("stopped", false),
        DaemonState::Stale => ("stale", false),
    };

    Ok(StatusResponse {
        ok: true,
        instance: instance.as_str().to_string(),
        host: local_hostname(),
        mode,
        enrolled,
        controller_url,
        state,
        running,
        pid,
        worker_sha256,
        worker_version: daemon_status.as_ref()
            .and_then(|result| result.get("workerVersion"))
            .and_then(serde_json::Value::as_str)
            .map(ToString::to_string),
        reverse: if running {
            state::read(&instance_paths)
        } else {
            None
        },
        service: service::status_if_installed(instance),
    })
}
