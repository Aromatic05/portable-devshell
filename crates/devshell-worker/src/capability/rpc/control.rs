pub mod artifact;
pub mod host;
pub mod instance;
mod process_wait;
pub mod secret;
pub mod terminal;
pub mod tool;

use std::collections::HashMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use crate::capability::artifact::direct::ArtifactDirectTransfer;
use crate::capability::artifact::payload::ArtifactPayloadStore;
use crate::capability::artifact::receive::ArtifactReceiveStore;
use crate::capability::rpc::command::server as devshell_command;
use crate::capability::rpc::lease::OperationLeaseRegistry;
use crate::capability::rpc::notification::WorkerNotificationQueue;
use crate::capability::rpc::router::{ActiveToolCallRegistry, ControlHandler};
use crate::capability::terminal::TerminalManager;
use crate::daemon::process::WorkerRuntimeContext;
use crate::instance::WorkerConfig;
use crate::instance::sandbox::SecurityPolicy;
use crate::instance::storage::ExtensionResourceStore;
use crate::tool::ToolRegistry;

#[allow(clippy::too_many_arguments)]
pub fn register_control_handlers(
    handlers: &mut HashMap<String, Arc<dyn ControlHandler>>,
    config: WorkerConfig,
    runtime: WorkerRuntimeContext,
    shutdown_requested: Arc<AtomicBool>,
    active_tool_calls: Arc<ActiveToolCallRegistry>,
    tools: Arc<ToolRegistry>,
    policy: Arc<dyn SecurityPolicy>,
    payloads: Arc<ArtifactPayloadStore>,
    receives: Arc<ArtifactReceiveStore>,
    resources: Arc<ExtensionResourceStore>,
    terminals: TerminalManager,
    alerts: Arc<crate::instance::workspace::alert::AlertService>,
    notifications: Arc<WorkerNotificationQueue>,
    reverse_reconnect_requested: Arc<AtomicBool>,
    leases: Arc<OperationLeaseRegistry>,
) {
    if config.reverse.is_some() {
        let instance = runtime.instance.clone();
        handlers.insert(
            "worker.reconnect".to_string(),
            crate::capability::rpc::router::control_handler(move |request| {
                let paths = crate::instance::storage::InstancePaths::resolve(&instance).map_err(
                    |error| {
                        crate::capability::rpc::error::RpcError::new(
                            "worker.reconnectFailed",
                            error,
                        )
                    },
                )?;
                let _lock = crate::instance::InstanceLock::acquire(&paths).map_err(|error| {
                    crate::capability::rpc::error::RpcError::new("worker.reconnectFailed", error)
                })?;
                if request
                    .params
                    .get("expectedPid")
                    .and_then(serde_json::Value::as_u64)
                    .is_some_and(|pid| pid != u64::from(std::process::id()))
                {
                    return Err(crate::capability::rpc::error::RpcError::new(
                        "worker.reconnectFailed",
                        "Worker changed before reconnect",
                    ));
                }
                let generation = crate::transport::reverse::state::generation(&paths);
                reverse_reconnect_requested.store(true, Ordering::SeqCst);
                Ok(serde_json::json!({"requested": true, "generation": generation}))
            }),
        );
    }
    let direct = ArtifactDirectTransfer::new(Arc::clone(&payloads), Arc::clone(&receives));
    let devshell_commands =
        devshell_command::DevshellCommandBroker::new(Arc::clone(&notifications));
    handlers.insert(
        "devshell.command.open".to_string(),
        devshell_commands.open_handler(),
    );
    handlers.insert(
        "devshell.command.read".to_string(),
        devshell_commands.read_handler(),
    );
    handlers.insert(
        "devshell.command.output".to_string(),
        devshell_commands.output_handler(),
    );
    handlers.insert(
        "devshell.command.complete".to_string(),
        devshell_commands.complete_handler(),
    );
    handlers.insert(
        "devshell.command.close".to_string(),
        devshell_commands.close_handler(),
    );
    handlers.insert(
        "artifact.receive.direct.open".to_string(),
        artifact::direct_receive_open(Arc::clone(&direct)),
    );
    handlers.insert(
        "artifact.receive.direct.close".to_string(),
        artifact::direct_receive_close(Arc::clone(&direct)),
    );
    handlers.insert(
        "artifact.payload.direct.push".to_string(),
        artifact::direct_payload_push(direct),
    );
    let receive_leases = artifact::new_receive_lease_bindings();
    handlers.insert(
        "artifact.receive.begin".to_string(),
        artifact::receive_begin(
            Arc::clone(&receives),
            Arc::clone(&policy),
            Arc::clone(&leases),
            Arc::clone(&receive_leases),
        ),
    );
    handlers.insert(
        "artifact.receive.finish".to_string(),
        artifact::receive_finish(
            Arc::clone(&receives),
            Arc::clone(&leases),
            Arc::clone(&receive_leases),
        ),
    );
    handlers.insert(
        "artifact.receive.abort".to_string(),
        artifact::receive_abort(receives, Arc::clone(&leases), receive_leases),
    );
    handlers.insert(
        "artifact.operationLease.renew".to_string(),
        host::lifecycle::operation_lease::renew_handler(Arc::clone(&leases)),
    );
    handlers.insert(
        "artifact.operationLease.revoke".to_string(),
        host::lifecycle::operation_lease::revoke_handler(Arc::clone(&leases)),
    );
    handlers.insert(
        "artifact.payload.open".to_string(),
        artifact::payload_open(Arc::clone(&payloads), Arc::clone(&policy)),
    );
    handlers.insert(
        "artifact.payload.close".to_string(),
        artifact::payload_close(Arc::clone(&payloads)),
    );
    handlers.insert(
        "artifact.result.retainText".to_string(),
        artifact::retain_text(Arc::clone(&payloads)),
    );
    handlers.insert(
        "artifact.bundle.commit".to_string(),
        artifact::bundle_commit(Arc::clone(&payloads)),
    );
    handlers.insert(
        "artifact.bundle.inspect".to_string(),
        artifact::bundle_inspect(Arc::clone(&payloads)),
    );
    handlers.insert(
        "artifact.bundle.list".to_string(),
        artifact::bundle_list(payloads),
    );
    handlers.insert(
        "secret.file.read".to_string(),
        secret::file_read(Arc::clone(&policy)),
    );
    handlers.insert(
        "secret.file.write".to_string(),
        secret::file_write(Arc::clone(&policy)),
    );
    handlers.insert("secret.ssh.read".to_string(), secret::ssh_read());
    handlers.insert("secret.ssh.write".to_string(), secret::ssh_write());
    handlers.insert(
        "extension.resource.prepare".to_string(),
        host::resource::prepare(resources),
    );
    handlers.insert(
        "tool.call.cancel".to_string(),
        tool::call::handler(Arc::clone(&active_tool_calls)),
    );
    handlers.insert("tool.session.close".to_string(), tool::session::handler());
    handlers.insert(
        "process.wait.confirm".to_string(),
        process_wait::handler(runtime.instance.clone(), "process.v1.confirmWait"),
    );
    handlers.insert(
        "process.wait.reconcile".to_string(),
        process_wait::handler(runtime.instance.clone(), "process.v1.reconcileWait"),
    );
    let terminal_leases = terminal::new_terminal_lease_bindings();
    handlers.insert(
        "terminal.open".to_string(),
        terminal::open(
            terminals.clone(),
            Arc::clone(&leases),
            Arc::clone(&terminal_leases),
        ),
    );
    handlers.insert(
        "terminal.attach".to_string(),
        terminal::attach(terminals.clone()),
    );
    handlers.insert(
        "terminal.write".to_string(),
        terminal::write(terminals.clone()),
    );
    handlers.insert(
        "terminal.resize".to_string(),
        terminal::resize(terminals.clone()),
    );
    handlers.insert(
        "terminal.kill".to_string(),
        terminal::kill(terminals.clone(), Arc::clone(&leases), terminal_leases),
    );
    handlers.insert(
        "terminal.operationLease.renew".to_string(),
        host::lifecycle::operation_lease::renew_handler(Arc::clone(&leases)),
    );
    handlers.insert(
        "terminal.operationLease.revoke".to_string(),
        host::lifecycle::operation_lease::revoke_handler(Arc::clone(&leases)),
    );
    handlers.insert(
        "terminal.control".to_string(),
        terminal::control(terminals.clone()),
    );
    handlers.insert(
        "terminal.inspect".to_string(),
        terminal::inspect(terminals.clone()),
    );
    handlers.insert(
        "terminal.directOffer".to_string(),
        terminal::direct_offer(terminals.clone()),
    );
    handlers.insert(
        "terminal.directInvalidate".to_string(),
        terminal::direct_invalidate(terminals.clone()),
    );
    handlers.insert("terminal.list".to_string(), terminal::list(terminals));
    handlers.insert(
        "worker.handshake".to_string(),
        host::lifecycle::handshake::handler(config.clone(), runtime.clone()),
    );
    handlers.insert(
        "worker.status".to_string(),
        host::lifecycle::status::handler(runtime.clone()),
    );
    handlers.insert(
        "worker.stop".to_string(),
        host::lifecycle::stop::handler(shutdown_requested, active_tool_calls),
    );
    handlers.insert("worker.ping".to_string(), host::lifecycle::ping::handler());
    handlers.insert(
        "worker.operationLease.renew".to_string(),
        host::lifecycle::operation_lease::renew_handler(Arc::clone(&leases)),
    );
    handlers.insert(
        "worker.operationLease.revoke".to_string(),
        host::lifecycle::operation_lease::revoke_handler(leases),
    );
    handlers.insert(
        "workspace.prepare".to_string(),
        instance::workspace::prepare_handler(),
    );
    handlers.insert(
        "workspace.touchTemporary".to_string(),
        instance::workspace::touch_temporary_handler(),
    );
    handlers.insert(
        "alerts.configure".to_string(),
        instance::alerts::configure_handler(Arc::clone(&alerts)),
    );
    handlers.insert(
        "alerts.read".to_string(),
        instance::alerts::read_handler(Arc::clone(&alerts)),
    );
    handlers.insert(
        "alerts.touch".to_string(),
        instance::alerts::touch_handler(Arc::clone(&alerts)),
    );
    handlers.insert(
        "alerts.release".to_string(),
        instance::alerts::release_handler(alerts),
    );
    handlers.insert("tools.list".to_string(), tool::list_handler(tools));
}
