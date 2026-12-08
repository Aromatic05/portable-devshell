use std::fs;
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use url::Url;

use crate::instance::storage::InstancePaths;
use crate::instance::storage::ensure_file_mode;

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DirectProbeCandidateResult {
    pub endpoint: String,
    pub scope: String,
    pub outcome: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub stage: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rtt_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct DirectProbeSummary {
    pub outcome: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub relay_rtt_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub winner_endpoint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub winner_rtt_ms: Option<u64>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub candidates: Vec<DirectProbeCandidateResult>,
    pub updated_at_ms: u64,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ReverseConnectionState {
    pub state: String,
    #[serde(default)]
    pub generation: u64,
    #[serde(default)]
    pub pid: u32,
    pub transport: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub link_mode: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub endpoint_scope: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub endpoint: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rtt_ms: Option<u64>,
    pub last_error: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_probe: Option<DirectProbeSummary>,
    pub updated_at_ms: u64,
}

pub(crate) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis()
        .min(u64::MAX as u128) as u64
}

pub(crate) fn sanitize_endpoint(raw: &str) -> String {
    let Ok(url) = Url::parse(raw) else {
        return raw
            .split('?')
            .next()
            .unwrap_or(raw)
            .split('#')
            .next()
            .unwrap_or(raw)
            .to_string();
    };
    match (url.host_str(), url.port_or_known_default()) {
        (Some(host), Some(port)) => format!("{host}:{port}"),
        (Some(host), None) => host.to_string(),
        _ => raw.to_string(),
    }
}

fn path(paths: &InstancePaths) -> std::path::PathBuf {
    paths.state_dir.join("reverse-connection.json")
}

pub fn read(paths: &InstancePaths) -> Option<ReverseConnectionState> {
    let value = fs::read_to_string(path(paths)).ok()?;
    serde_json::from_str(&value).ok()
}

fn persist(paths: &InstancePaths, value: &ReverseConnectionState) -> Result<(), String> {
    let data = serde_json::to_vec(value).map_err(|error| error.to_string())?;
    let file = path(paths);
    // Only one connector writes this state per daemon. A temporary file keeps
    // observers from reading partially-written status snapshots.
    let temporary = file.with_extension("tmp");
    fs::write(&temporary, data)
        .map_err(|error| format!("failed to write {}: {error}", temporary.display()))?;
    ensure_file_mode(&temporary, 0o600)?;
    #[cfg(windows)]
    let _ = fs::remove_file(&file);
    fs::rename(&temporary, &file)
        .map_err(|error| format!("failed to replace {}: {error}", file.display()))?;
    Ok(())
}

pub fn write(
    paths: &InstancePaths,
    state: &str,
    transport: Option<&str>,
    error: Option<&str>,
) -> Result<(), String> {
    write_connection(paths, generation(paths), state, transport, error)
}

pub(super) fn write_connection(
    paths: &InstancePaths,
    generation: u64,
    state: &str,
    transport: Option<&str>,
    error: Option<&str>,
) -> Result<(), String> {
    write_connection_details(paths, generation, state, transport, None, None, None, None, error)
}

#[allow(clippy::too_many_arguments)]
pub(super) fn write_connection_details(
    paths: &InstancePaths,
    generation: u64,
    state: &str,
    transport: Option<&str>,
    link_mode: Option<&str>,
    endpoint_scope: Option<&str>,
    endpoint: Option<&str>,
    rtt_ms: Option<u64>,
    error: Option<&str>,
) -> Result<(), String> {
    let existing = read(paths);
    let updated_at_ms = now_ms();
    let value = ReverseConnectionState {
        state: state.to_string(),
        generation,
        pid: std::process::id(),
        transport: transport.map(ToString::to_string),
        link_mode: link_mode.map(ToString::to_string),
        endpoint_scope: endpoint_scope.map(ToString::to_string),
        endpoint: endpoint.map(ToString::to_string),
        rtt_ms,
        last_error: error.map(ToString::to_string),
        last_probe: existing.and_then(|current| current.last_probe),
        updated_at_ms,
    };
    persist(paths, &value)
}

pub(super) fn update_probe_summary(
    paths: &InstancePaths,
    summary: DirectProbeSummary,
) -> Result<(), String> {
    let mut current = read(paths).unwrap_or_else(|| ReverseConnectionState {
        state: "connecting".to_string(),
        generation: generation(paths),
        pid: std::process::id(),
        transport: None,
        link_mode: None,
        endpoint_scope: None,
        endpoint: None,
        rtt_ms: None,
        last_error: None,
        last_probe: None,
        updated_at_ms: now_ms(),
    });
    current.last_probe = Some(summary);
    current.updated_at_ms = now_ms();
    persist(paths, &current)
}

pub fn generation(paths: &InstancePaths) -> u64 {
    fs::read_to_string(paths.state_dir.join("reverse-generation"))
        .ok()
        .and_then(|value| value.trim().parse().ok())
        .unwrap_or(0)
}
