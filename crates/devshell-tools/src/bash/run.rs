use std::sync::Arc;

use crate::ToolCommandEnvironmentProvider;
use crate::bash::bash_run_name;
use crate::bash::model::{BashRunOutput, BashRunParams, BashTermination};
#[cfg(unix)]
use crate::file::observation::{CommandReadPlan, MAX_OUTPUT_BYTES};
use crate::file::{FileToolState, requested_path};
use crate::{ToolCall, ToolCapability, ToolCatalogEntry, ToolError, ToolHandler, ToolName};
use devshell_worker_core::artifact::store::ArtifactStore;
use devshell_worker_core::instance::sandbox::path::{
    FilesystemCapability, PathNamespace, ResolvedPath, resolve_existing_target,
};
use devshell_worker_core::process_host::{ExecutionEnvResolver, ProcessHostFactory};

const DEFAULT_MAX_CAPTURE_BYTES: usize = 4 * 1024 * 1024;
const MAX_WAIT_MS: u64 = 3_600_000;
// Model-facing MCP projections are smaller than the Worker capture budget.
// Retain the original streams before any protocol-side presentation trimming.

pub struct BashRunTool {
    name: ToolName,
    artifacts: Arc<ArtifactStore>,
    model_devshell: Arc<dyn ToolCommandEnvironmentProvider>,
    process_host: Arc<dyn ProcessHostFactory>,
    execution_env: Arc<dyn ExecutionEnvResolver>,
    #[cfg_attr(windows, allow(dead_code))]
    files: Arc<FileToolState>,
    instance: devshell_worker_core::instance::InstanceName,
}
impl BashRunTool {
    pub fn new(
        artifacts: Arc<ArtifactStore>,
        model_devshell: Arc<dyn ToolCommandEnvironmentProvider>,
        process_host: Arc<dyn ProcessHostFactory>,
        execution_env: Arc<dyn ExecutionEnvResolver>,
        files: Arc<FileToolState>,
        instance: devshell_worker_core::instance::InstanceName,
    ) -> Result<Self, ToolError> {
        Ok(Self {
            name: bash_run_name(),
            artifacts,
            model_devshell,
            process_host,
            execution_env,
            files,
            instance,
        })
    }
}
impl ToolHandler for BashRunTool {
    fn name(&self) -> &ToolName {
        &self.name
    }
    fn catalog_entry(&self) -> ToolCatalogEntry {
        crate::contract::catalog_entry_with_meta::<BashRunParams, BashRunOutput>(
            &self.name,
            "Run a non-login shell command (one-shot commands, exit codes, background services, or devshell CLI). waitMs controls sync wait (default 10000ms; context-bound >= 180000ms detaches to durable Wait); still-running commands return task ID + cursor without stopping. Run long-lived services in foreground with short waitMs (not '&') and stop via task_manage(command=\"close\"). Set pty=true for interactive input. Use task_input (poll or send PTY input), task_inspect (PTY screen), and task_manage (list/create/close). Retained output paths are readable via file_read.",
            [ToolCapability::Execute],
            serde_json::json!({
                "devshell": { "mcp": {
                    "annotations": {
                        "destructiveHint": true,
                        "idempotentHint": false,
                        "openWorldHint": true,
                        "readOnlyHint": false
                    },
                    "inputHints": {
                        "command": "Shell command. Run in foreground with a short waitMs (not '&') for background services.",
                        "cwd": "Working directory; bare relative and ./ paths are workspace-relative, absolute paths are also accepted.",
                        "env": "Environment variable overrides; null removes an inherited variable.",
                        "pty": "Allocate a PTY at startup (120x36) for interactive commands; required to send input via task_input.",
                        "waitMs": "Milliseconds to wait before returning a running task ID (default 10000, max 3600000; does not stop the process; context-bound waits >= 180000ms detach to durable Wait)."
                    },
                    "title": "Run shell command"
                }}
            }),
        )
    }
    fn call(&self, call: ToolCall) -> Result<serde_json::Value, ToolError> {
        call.check_cancelled()?;
        let mut params: BashRunParams = call.parse_params()?;
        if params.command.trim().is_empty() {
            return Err(ToolError::new(
                "bash.invalidCommand",
                "command cannot be empty",
            ));
        }
        if params.wait_ms.is_some_and(|wait| wait > MAX_WAIT_MS) {
            return Err(ToolError::new(
                "tool.invalidArguments",
                "waitMs cannot exceed 3600000",
            ));
        }
        call.policy
            .check_capability(FilesystemCapability::ProcessExecute)
            .map_err(ToolError::from)?;
        let cwd = resolve_cwd(&call, params.cwd.as_deref())?;
        #[cfg(unix)]
        let read_plan = if call.stateless {
            None
        } else {
            CommandReadPlan::analyze(&params.command, &cwd.canonical)
        };
        if let Some(mut effective_env) = self
            .execution_env
            .resolve_env(cwd.access_path())
            .map_err(|(code, error)| ToolError::new(code, error))?
        {
            for (key, value) in std::mem::take(&mut params.env) {
                effective_env.insert(key, value);
            }
            params.env = effective_env;
        }
        let task_id = call.creation_task_id()?;
        let requested_path = match params.env.get("PATH") {
            Some(Some(value)) => Some(value.as_str()),
            Some(None) => Some(""),
            None => None,
        };
        if let Some(environment) =
            self.model_devshell
                .environment(&call, Some(&task_id), requested_path)
        {
            environment.inject(&mut params.env);
            if call.stateless
                && params
                    .env
                    .contains_key(devshell_worker_core::process_host::WORKSPACE_ENV)
            {
                params.env.insert(
                    devshell_worker_core::process_host::WORKSPACE_ENV.to_string(),
                    Some(devshell_worker_core::instance::path::protocol_path(
                        &cwd.canonical,
                    )),
                );
            }
        }
        let result = crate::process::run::run(
            self.process_host.as_ref(),
            &self.instance,
            &self.artifacts,
            &call,
            params,
            &task_id,
            DEFAULT_MAX_CAPTURE_BYTES,
        )?;
        #[cfg(unix)]
        if result.termination == BashTermination::Exited
            && !result.stdout_truncated
            && !result.stderr_truncated
            && result.stdout_bytes.saturating_add(result.stderr_bytes) <= MAX_OUTPUT_BYTES
            && let Some(plan) = read_plan
        {
            plan.observe(&call, &self.files, &result.stdout);
        }
        crate::contract::serialize(result)
            .map_err(|failure| crate::process::confirmed_spawn_error(failure, &task_id))
    }
}

fn resolve_cwd(call: &ToolCall, raw: Option<&str>) -> Result<ResolvedPath, ToolError> {
    if call.stateless && raw.is_none() {
        return Err(ToolError::new(
            "bash.invalidCwd",
            "cwd is required in stateless mode",
        ));
    }
    let requested = requested_path(call, raw.unwrap_or("./"))
        .map_err(|error| ToolError::new("bash.invalidCwd", error.message))?;
    let (read, write) = match requested.namespace {
        PathNamespace::Workspace => (
            FilesystemCapability::WorkspaceRead,
            FilesystemCapability::WorkspaceWrite,
        ),
        PathNamespace::Absolute => (
            FilesystemCapability::AbsoluteRead,
            FilesystemCapability::AbsoluteWrite,
        ),
    };
    call.policy
        .check_capability(read)
        .and_then(|_| call.policy.check_capability(write))
        .map_err(ToolError::from)?;
    let resolved = resolve_existing_target(&call.workspace, &requested)
        .map_err(|error| ToolError::new("bash.invalidCwd", error.message))?;
    if !resolved
        .metadata()
        .map_err(|error| ToolError::new("bash.invalidCwd", error.to_string()))?
        .is_dir()
    {
        return Err(ToolError::new("bash.invalidCwd", "cwd is not a directory"));
    }
    Ok(resolved)
}
