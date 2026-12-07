use super::capture::{BashProgress, BashProgressStream};
use crate::capability::process::client::ProcessHostClient;
use crate::instance::sandbox::path::FilesystemCapability;
use crate::instance::{InstanceName, storage::InstancePaths};
use crate::tool::{ToolCall, ToolCancellation, ToolError};
use crate::transport::endpoint::channel::{EndpointPaths, LocalIpcStream};
use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};
use std::sync::Arc;
use std::time::{Duration, Instant};
const RPC_TIMEOUT: Duration = Duration::from_secs(5);
const TERMINATION_WAIT: Duration = Duration::from_secs(1);
const PROGRESS_HEARTBEAT_INTERVAL: Duration = Duration::from_secs(5);

pub(super) fn error(message: impl Into<String>) -> ToolError {
    ToolError::new("process.hostFailed", message)
}

pub(super) fn rpc(
    client: &ProcessHostClient,
    method: &str,
    value: Value,
) -> Result<Value, ToolError> {
    client
        .call_rpc(method, value, RPC_TIMEOUT)
        .map_err(|failure| ToolError {
            code: failure.code,
            message: failure.message,
            retryable: failure.retryable,
            details: failure.details,
        })
}

fn retained_rpc(
    client: &ProcessHostClient,
    method: &str,
    value: Value,
) -> Result<(Value, LocalIpcStream), ToolError> {
    client
        .call_retained_rpc(method, value, RPC_TIMEOUT)
        .map_err(|failure| ToolError {
            code: failure.code,
            message: failure.message,
            retryable: failure.retryable,
            details: failure.details,
        })
}

pub(super) fn connect(instance: &InstanceName) -> Result<ProcessHostClient, ToolError> {
    let paths = InstancePaths::resolve(instance).map_err(error)?;
    let endpoints = EndpointPaths::resolve(instance).map_err(error)?;
    ProcessHostClient::connect(instance, &paths, &endpoints)
        .map_err(error)?
        .ok_or_else(|| error("no Process Host for this instance"))
}

pub(super) fn require_read(call: &ToolCall) -> Result<(), ToolError> {
    call.policy
        .check_capability(if call.stateless {
            FilesystemCapability::AbsoluteRead
        } else {
            FilesystemCapability::WorkspaceRead
        })
        .map_err(ToolError::from)
}

pub(super) fn scoped(call: &ToolCall, descriptor: &Value) -> Result<bool, ToolError> {
    if call.stateless {
        call.policy
            .check_capability(FilesystemCapability::AbsoluteRead)
            .map_err(ToolError::from)?;
        Ok(descriptor["workspace"].is_null())
    } else {
        call.policy
            .check_capability(FilesystemCapability::WorkspaceRead)
            .map_err(ToolError::from)?;
        let workspace = descriptor["workspace"]
            .as_str()
            .map(std::path::PathBuf::from);
        Ok(workspace.as_ref() == Some(&call.workspace))
    }
}

pub(super) fn require(
    client: &ProcessHostClient,
    call: &ToolCall,
    id: &str,
) -> Result<(Value, LocalIpcStream), ToolError> {
    let (descriptor, lease) = retained_rpc(client, "process.v1.describe", json!({"id": id}))?;
    if !scoped(call, &descriptor)? {
        return Err(ToolError::new(
            "process.notFound",
            "task does not belong to this execution scope",
        ));
    }
    Ok((descriptor, lease))
}

/// Transfer a retained call's reference to the owning Core Wait. The caller
/// must still hold its connection lease while installing the named reference.
pub(super) fn pin_wait(
    client: &ProcessHostClient,
    call: &ToolCall,
    id: &str,
) -> Result<(), ToolError> {
    rpc(
        client,
        "process.v1.pinWait",
        json!({"id": id, "owner": call.operation_id}),
    )?;
    Ok(())
}

pub(super) fn require_execute(call: &ToolCall) -> Result<(), ToolError> {
    call.policy
        .check_capability(FilesystemCapability::ProcessExecute)
        .map_err(ToolError::from)?;
    let capability = if call.stateless {
        FilesystemCapability::AbsoluteWrite
    } else {
        FilesystemCapability::WorkspaceWrite
    };
    call.policy
        .check_capability(capability)
        .map_err(ToolError::from)
}

pub(super) fn spawn(
    client: &ProcessHostClient,
    call: &ToolCall,
    id: &str,
    payload: Value,
) -> Result<(Value, LocalIpcStream), ToolError> {
    call.check_cancelled()?;
    match retained_rpc(client, "process.v1.spawn", payload) {
        // A transport failure does not tell us whether the Host created the task.
        Err(failure) if failure.code == "process.hostFailed" => {
            check_spawn_cancelled(client, call, id, &Value::Null)
                .map_err(|failure| spawn_error(failure, id, "unknown"))?;
            Err(spawn_error(failure, id, "unknown"))
        }
        result => result,
    }
}

pub(crate) fn confirmed_spawn_error(failure: ToolError, id: &str) -> ToolError {
    spawn_error(failure, id, "confirmed")
}

fn spawn_error(mut failure: ToolError, id: &str, start: &str) -> ToolError {
    let mut details = match failure.details.take() {
        Some(Value::Object(details)) => details,
        Some(other) => serde_json::Map::from_iter([("originalDetails".into(), other)]),
        None => serde_json::Map::new(),
    };
    details.insert("taskId".into(), json!(id));
    details.insert("taskStart".into(), json!(start));
    failure.retryable = false;
    failure.with_details(Value::Object(details))
}

pub(super) fn check_spawn_cancelled(
    client: &ProcessHostClient,
    call: &ToolCall,
    id: &str,
    descriptor: &Value,
) -> Result<(), ToolError> {
    let Err(cancelled) = call.check_cancelled() else {
        return Ok(());
    };
    // A creating call owns cleanup until it returns the first task handle.
    let details = match descriptor["state"].as_str() {
        Some("exited" | "failed") => json!({"taskId": id, "state": descriptor["state"]}),
        _ => match terminate(client, id, descriptor.clone(), None) {
            Ok(details) => details,
            Err(failure) => return Err(cancellation_with_cleanup_error(cancelled, failure)),
        },
    };
    Err(cancelled.with_details(details))
}

pub(super) fn terminate(
    client: &ProcessHostClient,
    id: &str,
    mut descriptor: Value,
    cancellation: Option<&ToolCancellation>,
) -> Result<Value, ToolError> {
    let check_cancelled = || cancellation.map_or(Ok(()), ToolCancellation::check);
    let mut accepted = false;
    let result = (|| {
        check_cancelled()?;
        if rpc(client, "process.v1.kill", json!({"id": id}))?["accepted"] != true {
            return Err(ToolError::new(
                "process.killFailed",
                "Process Host did not accept termination",
            ));
        }
        accepted = true;
        let deadline = Instant::now() + TERMINATION_WAIT;
        while (descriptor.is_null() || descriptor["state"] == "running")
            && check_cancelled().is_ok()
        {
            let remaining = deadline
                .saturating_duration_since(Instant::now())
                .as_millis() as u64;
            if remaining == 0 {
                break;
            }
            let output = rpc(
                client,
                "process.v1.read",
                json!({
                    "id": id, "fromSeq": descriptor["latestSeq"].as_u64().unwrap_or(0),
                    "waitMs": remaining.min(100),
                }),
            )?;
            if !output["process"]["state"].is_string() {
                return Err(ToolError::new(
                    "process.internal",
                    "process descriptor missing state",
                ));
            }
            descriptor = output["process"].clone();
        }
        if !descriptor["state"].is_string() {
            return Err(ToolError::new(
                "process.internal",
                "process descriptor missing state",
            ));
        }
        Ok(())
    })();
    // A kill acknowledgement is not an observation that the process exited.
    let mut details = json!({"taskId": id});
    if accepted {
        details["killRequested"] = json!(true);
    }
    if let Some(state) = descriptor["state"].as_str() {
        details["state"] = json!(state);
    }
    match (check_cancelled(), result) {
        (Ok(()), Ok(())) => Ok(details),
        (Err(cancelled), Err(failure)) if failure.code != "tool.cancelled" => Err(
            cancellation_with_cleanup_error(cancelled, failure.with_details(details)),
        ),
        (Err(failure), _) | (_, Err(failure)) => Err(failure.with_details(details)),
    }
}

fn cancellation_with_cleanup_error(cancelled: ToolError, failure: ToolError) -> ToolError {
    let mut details = failure
        .details
        .expect("termination errors include the task handle");
    details["cleanupError"] = json!({"code": failure.code, "message": failure.message});
    cancelled.with_details(details)
}

#[allow(clippy::too_many_arguments)]
pub(super) fn wait_for(
    client: &ProcessHostClient,
    call: &ToolCall,
    id: &str,
    descriptor: &mut Value,
    mut seq: u64,
    shell_generation: Option<u64>,
    wait_ms: u64,
    until_output: bool,
    settle_ms: u64,
    echo_input: Option<&str>,
    progress: Option<&Arc<BashProgress>>,
) -> Result<bool, ToolError> {
    let deadline = Instant::now() + Duration::from_millis(wait_ms);
    let original_seq = seq;
    let mut echo_filter = echo_input.map(EchoFilter::new);
    let mut saw_output =
        echo_filter.is_none() && descriptor["latestSeq"].as_u64().unwrap_or(0) > original_seq;
    let mut settle_deadline: Option<Instant> = None;
    let mut max_settle_deadline: Option<Instant> = None;
    let mut last_heartbeat = Instant::now();
    loop {
        call.check_cancelled()?;
        let now = Instant::now();
        if descriptor["state"] != "running" || now >= deadline {
            return Ok(saw_output);
        }
        let current_seq = descriptor["latestSeq"].as_u64().unwrap_or(0);
        if echo_filter.is_none() && current_seq > original_seq {
            saw_output = true;
        }
        if until_output && saw_output {
            if settle_ms == 0 {
                return Ok(true);
            }
            let cap = *max_settle_deadline.get_or_insert_with(|| {
                (now + Duration::from_millis(settle_ms.saturating_mul(4))).min(deadline)
            });
            match settle_deadline {
                None => {
                    settle_deadline = Some((now + Duration::from_millis(settle_ms)).min(cap));
                }
                Some(settle_at) if now >= settle_at => {
                    return Ok(true);
                }
                Some(_) => {}
            }
        }
        let target_deadline = settle_deadline.map_or(deadline, |settle_at| settle_at.min(deadline));
        let remaining = target_deadline.saturating_duration_since(now).as_millis() as u64;
        if remaining == 0 {
            return Ok(saw_output);
        }
        let slice = if settle_deadline.is_some() {
            remaining.min(50)
        } else {
            remaining.min(250)
        };
        let output = rpc(
            client,
            "process.v1.read",
            json!({
                "id": id,
                "fromSeq": seq,
                "shellGeneration": shell_generation,
                "waitMs": slice
            }),
        )?;
        *descriptor = output["process"].clone();
        if let Some(frames) = output["frames"].as_array() {
            for frame in frames {
                if let Some(data_base64) = frame["dataBase64"].as_str()
                    && let Ok(bytes) = STANDARD.decode(data_base64)
                    && !bytes.is_empty()
                {
                    if let Some(filter) = echo_filter.as_mut()
                        && filter.observe(&bytes)
                    {
                        saw_output = true;
                    }
                    if let Some(progress) = progress {
                        let stream = if frame["channel"] == "stderr" {
                            BashProgressStream::Stderr
                        } else {
                            BashProgressStream::Stdout
                        };
                        progress.append(stream, &bytes);
                        last_heartbeat = Instant::now();
                    }
                }
            }
        }
        let last_frame_seq = output["frames"]
            .as_array()
            .and_then(|frames| frames.last())
            .and_then(|frame| frame["seq"].as_u64())
            .filter(|&frame_seq| frame_seq > seq);
        let next_seq = descriptor["latestSeq"].as_u64().unwrap_or(seq);
        let advanced_seq = last_frame_seq.unwrap_or(next_seq);
        if advanced_seq > seq {
            seq = advanced_seq;
            if echo_filter.is_none() && seq > original_seq {
                saw_output = true;
            }
            if until_output && settle_ms > 0 && saw_output {
                let now = Instant::now();
                let cap = *max_settle_deadline.get_or_insert_with(|| {
                    (now + Duration::from_millis(settle_ms.saturating_mul(4))).min(deadline)
                });
                settle_deadline = Some((now + Duration::from_millis(settle_ms)).min(cap));
            }
        } else if let Some(progress) = progress
            && last_heartbeat.elapsed() >= PROGRESS_HEARTBEAT_INTERVAL
        {
            progress.emit_heartbeat();
            last_heartbeat = Instant::now();
        }
    }
}

/// Suppresses early settle when the only bytes received since a submitted PTY
/// write are the terminal's local echo of that input.
struct EchoFilter {
    normalized_input: String,
    received: Vec<u8>,
    max_bytes: usize,
    saw_non_echo: bool,
}

impl EchoFilter {
    fn new(input: &str) -> Self {
        let normalized_input = normalize_line_endings(input);
        let max_bytes = input.len().saturating_mul(4).saturating_add(256);
        Self {
            normalized_input,
            received: Vec::new(),
            max_bytes,
            saw_non_echo: false,
        }
    }

    fn observe(&mut self, bytes: &[u8]) -> bool {
        if self.saw_non_echo || bytes.is_empty() {
            return self.saw_non_echo;
        }
        if self.received.len().saturating_add(bytes.len()) > self.max_bytes {
            self.saw_non_echo = true;
            self.received.clear();
            return true;
        }
        self.received.extend_from_slice(bytes);
        let text = String::from_utf8_lossy(&self.received);
        let stripped = strip_ansi_escapes(&text);
        let normalized = normalize_line_endings(&stripped);
        if normalized.is_empty() || self.normalized_input.starts_with(&normalized) {
            return false;
        }
        self.saw_non_echo = true;
        self.received.clear();
        true
    }
}

fn normalize_line_endings(input: &str) -> String {
    input.replace("\r\n", "\n").replace('\r', "\n")
}

fn strip_ansi_escapes(input: &str) -> String {
    let mut output = String::with_capacity(input.len());
    let mut chars = input.chars().peekable();
    while let Some(ch) = chars.next() {
        if ch != '\x1b' {
            output.push(ch);
            continue;
        }
        match chars.peek().copied() {
            Some('[') => {
                chars.next();
                for next in chars.by_ref() {
                    if ('@'..='~').contains(&next) {
                        break;
                    }
                }
            }
            Some(']') => {
                chars.next();
                while let Some(next) = chars.next() {
                    if next == '\x07' {
                        break;
                    }
                    if next == '\x1b' && chars.peek() == Some(&'\\') {
                        chars.next();
                        break;
                    }
                }
            }
            Some(_) => {
                chars.next();
            }
            None => {}
        }
    }
    output
}

#[cfg(test)]
mod tests {
    use super::EchoFilter;

    #[test]
    fn echo_filter_ignores_echo_and_ansi_until_real_output_arrives() {
        let mut filter = EchoFilter::new("sleep 0.3; echo done\n");
        assert!(!filter.observe(b"\x1b[?2004l"));
        assert!(!filter.observe(b"sleep 0.3; "));
        assert!(!filter.observe(b"\x1b[32mecho done\x1b[0m\r\n"));
        assert!(filter.observe(b"done\r\n"));
        assert!(filter.observe(b""));
    }

    #[test]
    fn echo_filter_triggers_immediately_when_echo_is_disabled() {
        let mut filter = EchoFilter::new("go\n");
        assert!(filter.observe(b"tick\r\n"));
    }

    #[test]
    fn echo_filter_handles_bare_carriage_return_submission() {
        let mut filter = EchoFilter::new("\r");
        assert!(!filter.observe(b"\r\n"));
        assert!(filter.observe(b"$ "));
    }
}
