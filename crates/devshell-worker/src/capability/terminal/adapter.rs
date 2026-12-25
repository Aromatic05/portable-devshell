use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

use serde::de::DeserializeOwned;
use serde_json::{Value, json};

use crate::capability::process::client::ProcessHostClient;
use crate::capability::process::{validate_terminal_dimensions, validate_terminal_name};
use crate::capability::rpc::lease::{OperationLeaseRegistry, lease_owner, resolve_lease_params};
use crate::capability::rpc::request::{RpcOwner, RpcRequestContext};
use crate::capability::rpc::{error::RpcError, notification::WorkerNotificationQueue};
use crate::instance::{InstanceName, sandbox::SecurityPolicy, storage::InstancePaths};
use crate::transport::endpoint::channel::EndpointPaths;

use super::bridge::TerminalBridge;
use super::model::*;
use super::path::resolve_cwd;

const TIMEOUT: Duration = Duration::from_secs(5);

#[derive(Clone)]
pub struct TerminalManager {
    instance: InstanceName,
    policy: Arc<dyn SecurityPolicy>,
    bridge: TerminalBridge,
}

impl TerminalManager {
    pub(crate) fn with_policy_notifications(
        instance: InstanceName,
        policy: Arc<dyn SecurityPolicy>,
        notifications: Arc<WorkerNotificationQueue>,
    ) -> Self {
        Self {
            instance,
            policy,
            bridge: TerminalBridge::new(notifications),
        }
    }

    pub(crate) fn spawn_control_watcher(&self, shutdown: Arc<AtomicBool>) {
        let manager = self.clone();
        std::thread::spawn(move || {
            let mut tracked: HashMap<String, bool> = HashMap::new();
            while !shutdown.load(Ordering::Acquire) {
                match manager.connect() {
                    Ok(Some(client)) => {
                        if let Ok(resources) =
                            client.call_rpc("process.v1.list", json!({}), Duration::from_secs(2))
                            && let Some(resources) = resources.as_array()
                        {
                            let mut next = HashMap::new();
                            for resource in resources {
                                let Some(terminal) = resource
                                    .get("terminal")
                                    .filter(|terminal| !terminal.is_null())
                                else {
                                    continue;
                                };
                                let Ok(descriptor) = decode::<TerminalDescriptor>(terminal.clone())
                                else {
                                    continue;
                                };
                                if descriptor.state != "running" || !descriptor.pty {
                                    continue;
                                }
                                let was_human = tracked.get(&descriptor.terminal_id).copied();
                                if was_human == Some(true)
                                    && !descriptor.human_control
                                    && !manager.bridge.is_subscribed(&descriptor.terminal_id)
                                {
                                    let _ = manager.bridge.push_control_notification(&descriptor);
                                }
                                next.insert(descriptor.terminal_id, descriptor.human_control);
                            }
                            tracked = next;
                        }
                    }
                    Ok(None) => tracked.clear(),
                    Err(_) => {}
                }
                for _ in 0..10 {
                    if shutdown.load(Ordering::Acquire) {
                        return;
                    }
                    std::thread::sleep(Duration::from_millis(50));
                }
            }
        });
    }

    fn connect(&self) -> Result<Option<ProcessHostClient>, RpcError> {
        let paths = InstancePaths::resolve(&self.instance).map_err(host_error)?;
        let endpoints = EndpointPaths::resolve(&self.instance).map_err(host_error)?;
        ProcessHostClient::connect(&self.instance, &paths, &endpoints).map_err(host_error)
    }

    fn require(&self) -> Result<ProcessHostClient, RpcError> {
        self.connect()?
            .ok_or_else(|| RpcError::new("instance.missing", "Process Host does not exist"))
    }

    pub(super) fn instance_name(&self) -> &str {
        self.instance.as_str()
    }

    pub(super) fn require_client(&self) -> Result<ProcessHostClient, RpcError> {
        self.require()
    }

    pub fn direct_offer(
        &self,
        input: TerminalDirectOfferInput,
        owner: Option<&RpcOwner>,
    ) -> Result<TerminalDirectOfferResult, RpcError> {
        super::direct::accept_direct_offer(self, input, owner)
    }

    pub fn direct_invalidate(
        &self,
        terminal_id: &str,
        owner: Option<&RpcOwner>,
    ) -> Result<Value, RpcError> {
        if let Some(client) = self.connect()? {
            client.authorize_terminal(terminal_id, owner, TIMEOUT)?;
        }
        let closed = super::direct::invalidate_direct_sessions(terminal_id);
        Ok(json!({ "closed": closed }))
    }

    pub(crate) fn lease_rpc<T: DeserializeOwned>(
        &self,
        method: &str,
        params: Value,
    ) -> Result<Option<T>, RpcError> {
        let Some(client) = self.connect()? else {
            return Ok(None);
        };
        match client.call_rpc(method, params, TIMEOUT) {
            Ok(value) => decode(value),
            Err(error)
                if !client.supports_terminal_lease_owner()
                    && error.code == "rpc.methodNotFound" =>
            {
                Ok(None)
            }
            Err(error) => Err(error),
        }
    }

    pub fn open(
        &self,
        input: TerminalOpenInput,
        leases: &OperationLeaseRegistry,
        context: Option<&RpcRequestContext>,
        owner: Option<&RpcOwner>,
    ) -> Result<TerminalDescriptor, RpcError> {
        validate_dimensions(input.cols, input.rows)?;
        resolve_cwd(
            Path::new(&input.workspace),
            self.policy.as_ref(),
            input.cwd.as_deref(),
        )?;
        let client = ProcessHostClient::ensure(&self.instance).map_err(host_error)?;
        let mut spawn_params = json!({
            "command": input.shell.unwrap_or_default(),
            "interactive": true,
            "persistent": input.persistent.unwrap_or(false),
            "cwd": input.cwd.unwrap_or_else(|| "./".into()),
            "workspace": input.workspace,
            "tty": true,
            "cols": input.cols,
            "rows": input.rows,
            "stdin": input.command.filter(|command| !command.is_empty()).map(|command| format!("{command}\r")),
        });
        if let Some(name) = input.name.filter(|name| !name.is_empty()) {
            validate_terminal_name(&name)
                .map_err(|message| RpcError::new("target.invalid", message))?;
            spawn_params["name"] = json!(name);
        }
        let (id, ttl) = resolve_lease_params(input.operation_lease_id, input.lease_ttl_ms, context);
        let created = match id {
            Some(id) => {
                client.require_terminal_lease_owner()?;
                leases.spawn_terminal(&id, ttl, owner, |ttl_ms| {
                    client.call_rpc(
                        "process.v1.spawnLeasedTerminal",
                        json!({
                            "spawn": spawn_params,
                            "lease": { "leaseId": id, "ttlMs": ttl_ms, "owner": lease_owner(owner) },
                        }),
                        TIMEOUT,
                    )
                })?
            }
            None => client.call_rpc("process.v1.spawn", spawn_params, TIMEOUT)?,
        };
        let descriptor: TerminalDescriptor = decode(created["terminal"].clone())?;
        self.bridge.subscribe(&client, &descriptor, 0)?;
        Ok(descriptor)
    }

    pub fn inspect(
        &self,
        input: TerminalInspectInput,
        owner: Option<&RpcOwner>,
    ) -> Result<TerminalInspectResult, RpcError> {
        let client = self.require()?;
        client.authorize_terminal(&input.terminal_id, owner, TIMEOUT)?;
        let session = describe_terminal(&client, &input.terminal_id)?;
        require_generation(&session, input.generation)?;
        if !session.pty {
            return Err(RpcError::new("process.notTerminal", "process has no PTY"));
        }
        let inspect_params =
            client.attach_terminal_owner(json!({"id": input.terminal_id}), owner)?;
        let screen = client.call_rpc("process.v1.inspect", inspect_params, TIMEOUT)?;
        let cols = screen["cols"]
            .as_u64()
            .and_then(|value| u16::try_from(value).ok())
            .unwrap_or(session.cols);
        let rows = screen["rows"]
            .as_u64()
            .and_then(|value| u16::try_from(value).ok())
            .unwrap_or(session.rows);
        let seq = screen["seq"].as_u64().unwrap_or(session.latest_seq);
        let lines = screen["text"]
            .as_str()
            .filter(|text| !text.is_empty())
            .map(|text| text.split('\n').map(str::to_owned).collect())
            .unwrap_or_default();
        let cursor = json!({
            "row": screen["cursorRow"].as_u64().unwrap_or(0),
            "col": screen["cursorCol"].as_u64().unwrap_or(0),
        });
        Ok(TerminalInspectResult {
            session,
            cols,
            rows,
            cursor,
            lines,
            seq,
        })
    }

    pub fn attach(
        &self,
        input: TerminalAttachInput,
        owner: Option<&RpcOwner>,
    ) -> Result<TerminalAttachResult, RpcError> {
        let client = self.require()?;
        let params = client.attach_terminal_owner(json!({"terminal": input}), owner)?;
        let result: TerminalAttachResult =
            decode(client.call_rpc("process.v1.terminalAttach", params, TIMEOUT)?)?;
        if result.exit.is_none() {
            self.bridge
                .subscribe(&client, &result.session, result.session.latest_seq)?;
        }
        Ok(result)
    }

    pub fn control(
        &self,
        input: TerminalControlInput,
        owner: Option<&RpcOwner>,
    ) -> Result<Value, RpcError> {
        let client = self.require()?;
        client.authorize_terminal(&input.terminal_id, owner, TIMEOUT)?;
        let session = describe_terminal(&client, &input.terminal_id)?;
        require_generation(&session, input.generation)?;
        if let Some(controller) = input.controller {
            let method = if input.renew {
                "process.v1.renewControl"
            } else {
                "process.v1.releaseControl"
            };
            let params = client.attach_terminal_owner(
                json!({"id": input.terminal_id, "controller": controller}),
                owner,
            )?;
            return client.call_rpc(method, params, TIMEOUT);
        }
        if !client.supports_terminal_lease_owner() && lease_owner(owner).is_some() {
            client.require_terminal_lease_owner()?;
        }
        self.bridge.take_control(&client, &input.terminal_id, owner)
    }

    pub fn write(
        &self,
        input: TerminalWriteInput,
        owner: Option<&RpcOwner>,
    ) -> Result<Value, RpcError> {
        let client = self.require()?;
        let params = client.attach_terminal_owner(json!({"terminal": input}), owner)?;
        client.call_rpc("process.v1.terminalWrite", params, TIMEOUT)
    }

    pub fn resize(
        &self,
        input: TerminalResizeInput,
        owner: Option<&RpcOwner>,
    ) -> Result<Value, RpcError> {
        validate_dimensions(input.cols, input.rows)?;
        let client = self.require()?;
        let params = client.attach_terminal_owner(json!({"terminal": input}), owner)?;
        client.call_rpc("process.v1.terminalResize", params, TIMEOUT)
    }

    pub fn kill(
        &self,
        input: TerminalCommandInput,
        owner: Option<&RpcOwner>,
    ) -> Result<TerminalDescriptor, RpcError> {
        let client = self.require()?;
        let params = client.attach_terminal_owner(json!({"terminal": input}), owner)?;
        decode(client.call_rpc("process.v1.terminalKill", params, TIMEOUT)?)
    }

    pub fn list(&self) -> Result<Vec<TerminalDescriptor>, RpcError> {
        let Some(client) = self.connect()? else {
            return Ok(Vec::new());
        };
        let resources = client.call_rpc("process.v1.list", json!({}), TIMEOUT)?;
        let resources = resources
            .as_array()
            .ok_or_else(|| host_error("invalid Process Host resource list"))?;
        resources
            .iter()
            .filter_map(|resource| {
                resource
                    .get("terminal")
                    .filter(|terminal| !terminal.is_null())
                    .map(|terminal| decode(terminal.clone()))
            })
            .collect()
    }
}

fn describe_terminal(
    client: &ProcessHostClient,
    terminal_id: &str,
) -> Result<TerminalDescriptor, RpcError> {
    let described = client.call_rpc("process.v1.describe", json!({"id": terminal_id}), TIMEOUT)?;
    decode(described["terminal"].clone())
}

fn require_generation(session: &TerminalDescriptor, generation: u64) -> Result<(), RpcError> {
    if session.generation != generation {
        return Err(RpcError::new(
            "instance.conflict",
            "Terminal generation changed.",
        ));
    }
    Ok(())
}

fn decode<T: DeserializeOwned>(value: Value) -> Result<T, RpcError> {
    serde_json::from_value(value).map_err(host_error)
}

fn host_error(error: impl std::fmt::Display) -> RpcError {
    RpcError::new("process.hostFailed", error.to_string())
}

fn validate_dimensions(cols: u16, rows: u16) -> Result<(), RpcError> {
    validate_terminal_dimensions(cols, rows)
        .map_err(|message| RpcError::new("target.invalid", message))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn require_generation_checks_session_generation_instead_of_hardcoded_one() {
        let session = TerminalDescriptor {
            terminal_id: "t-1".into(),
            generation: 3,
            version: 1,
            cols: 80,
            rows: 24,
            latest_seq: 0,
            state: "running".into(),
            created_at_ms: 0,
            name: None,
            cwd: None,
            workspace: None,
            command: None,
            persistent: false,
            pty: true,
            human_control: false,
        };
        assert!(require_generation(&session, 3).is_ok());
        let err = require_generation(&session, 1).unwrap_err();
        assert_eq!(err.code, "instance.conflict");
    }
}
