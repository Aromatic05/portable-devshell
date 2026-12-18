use std::fs;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::Duration;

use crate::capability::artifact::payload::ArtifactPayloadStore;
use crate::capability::artifact::receive::ArtifactReceiveStore;
use crate::capability::artifact::store::ArtifactStore;
use crate::capability::artifact::stream::ArtifactStreamFactory;
use crate::capability::rpc::codec::{
    decode_request_frame, read_frame, write_frame, write_response,
};
use crate::capability::rpc::error::RpcError;
use crate::capability::rpc::response::RpcResponse;
use crate::capability::rpc::router::RpcRouter;
use crate::capability::terminal::TerminalStreamFactory;
use crate::daemon::log::append_log;
use crate::daemon::process;
use crate::daemon::tools::builtin_registry;
use crate::instance::storage::InstancePaths;
use crate::instance::storage::{ensure_dir, ensure_file_mode};
use crate::instance::{InstanceLock, InstanceName, read_config};
use crate::transport::endpoint::channel::{EndpointPaths, LocalIpcListener, LocalIpcStream};
use crate::transport::reverse::ReverseConnector;

const FAIL_AFTER_BIND_ENV: &str = "DEVSHELL_WORKER_TEST_FAIL_AFTER_BIND";
const FAIL_ACCEPT_LOOP_ENV: &str = "DEVSHELL_WORKER_TEST_FAIL_ACCEPT_LOOP";
const DELAY_READY_MS_ENV: &str = "DEVSHELL_WORKER_TEST_DELAY_READY_MS";

pub fn serve(instance: InstanceName) -> Result<(), String> {
    let instance_paths = InstancePaths::resolve(&instance)?;
    let socket_paths = EndpointPaths::resolve(&instance)?;
    ensure_dir(&instance_paths.logs_dir, 0o700)?;
    ensure_dir(&instance_paths.artifacts_dir, 0o700)?;
    ensure_dir(&instance_paths.state_dir, 0o700)?;
    ensure_dir(&socket_paths.instance_runtime_dir, 0o700)?;
    let _daemon_lock = InstanceLock::acquire_daemon(&instance_paths)?;
    let config = read_config(&instance_paths, &instance)?;
    let runtime_guard = RuntimeFilesGuard::new(instance_paths.clone(), socket_paths.clone());

    process::remove_ipc_endpoint_if_exists(&socket_paths.socket_file)?;
    process::remove_ipc_endpoint_if_exists(&socket_paths.transport_socket_file)?;
    process::write_pid(&instance_paths, std::process::id())?;
    let _signal_guard = TerminationSignalGuard::install();
    append_log(&instance_paths, "daemon starting")?;
    // Publish ownership before hashing the executable, which can outlast a
    // caller's readiness deadline for large debug builds. The guard also
    // covers errors during runtime context initialization.
    let runtime = process::read_runtime_context()?;

    let rpc_listener = match LocalIpcListener::bind(&socket_paths.socket_file) {
        Ok(listener) => listener,
        Err(error) => {
            let _ = process::clear_runtime_files(&instance_paths, &socket_paths);
            return Err(format!(
                "failed to bind {}: {error}",
                socket_paths.socket_file.display()
            ));
        }
    };
    let transport_listener =
        LocalIpcListener::bind(&socket_paths.transport_socket_file).map_err(|error| {
            format!(
                "failed to bind {}: {error}",
                socket_paths.transport_socket_file.display()
            )
        })?;
    if test_flag_enabled(FAIL_AFTER_BIND_ENV) {
        return Err("forced failure after bind for testing".to_string());
    }
    ensure_file_mode(&socket_paths.socket_file, 0o600)?;
    ensure_file_mode(&socket_paths.transport_socket_file, 0o600)?;
    rpc_listener
        .set_nonblocking(true)
        .map_err(|error| format!("failed to set RPC listener nonblocking: {error}"))?;
    transport_listener
        .set_nonblocking(true)
        .map_err(|error| format!("failed to set transport listener nonblocking: {error}"))?;
    if let Some(delay_ms) = std::env::var(DELAY_READY_MS_ENV)
        .ok()
        .and_then(|value| value.parse::<u64>().ok())
    {
        thread::sleep(Duration::from_millis(delay_ms));
    }

    let artifacts =
        ArtifactStore::new(instance_paths.artifacts_dir.clone()).map_err(|error| error.message)?;
    let payloads = ArtifactPayloadStore::new(
        instance_paths.artifacts_dir.join("payloads"),
        Arc::clone(&artifacts),
    )
    .map_err(|error| error.message)?;
    let receives = ArtifactReceiveStore::new(instance_paths.artifacts_dir.join("receives"))
        .map_err(|error| error.message)?;
    let resources = Arc::new(
        crate::instance::storage::ExtensionResourceStore::with_home_root(
            instance_paths.instance_root.clone(),
            instance_paths.home_root.clone(),
        ),
    );
    let builtin_tools = builtin_registry(
        &instance_paths,
        &socket_paths,
        &runtime,
        Arc::clone(&artifacts),
    )
    .map_err(|error| error.message)?;
    let tools = Arc::new(builtin_tools);
    let payload_maintenance = Arc::clone(&payloads);
    let router = Arc::new(RpcRouter::new(
        config.clone(),
        runtime,
        tools,
        Arc::clone(&payloads),
        Arc::clone(&receives),
        resources,
    ));
    let endpoint_context =
        crate::transport::endpoint::EndpointContext::new(&config.instance, Arc::clone(&router) as Arc<dyn devshell_worker_core::rpc::RpcDispatcher>)
            .with_stream_factory(ArtifactStreamFactory::new(payloads, receives))
            .with_message_stream_factory(TerminalStreamFactory::new(router.terminals()));
    payload_maintenance.schedule_maintenance();
    if config.reverse.is_some() {
        let _ = crate::transport::reverse::state::write(&instance_paths, "connecting", None, None);
    }
    let _reverse_connector = config.reverse.clone().map(|reverse| {
        ReverseConnector::new(
            instance.clone(),
            instance_paths.clone(),
            reverse,
            socket_paths.transport_socket_file.clone(),
            Arc::clone(&router) as Arc<dyn devshell_worker_core::rpc::RpcDispatcher>,
            router.reverse_reconnect_signal(),
        )
        .spawn()
    });

    while !router.shutdown_requested() && received_termination_signal().is_none() {
        if test_flag_enabled(FAIL_ACCEPT_LOOP_ENV) {
            return Err("forced accept loop failure for testing".to_string());
        }
        let mut accepted = false;
        match rpc_listener.accept() {
            Ok(stream) => {
                accepted = true;
                stream
                    .set_nonblocking(false)
                    .map_err(|error| format!("failed to set accepted stream blocking: {error}"))?;
                let router = Arc::clone(&router);
                let instance_paths = instance_paths.clone();
                thread::spawn(move || {
                    if let Err(error) = handle_connection(stream, router) {
                        let _ = append_log(&instance_paths, &format!("connection error: {error}"));
                    }
                });
            }
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::Interrupted
                ) => {}
            Err(error) => {
                return Err(format!("failed to accept RPC connection: {error}"));
            }
        }
        match transport_listener.accept() {
            Ok(stream) => {
                accepted = true;
                stream.set_nonblocking(false).map_err(|error| {
                    format!("failed to set accepted transport stream blocking: {error}")
                })?;
                let endpoint_context = endpoint_context.clone();
                let instance_paths = instance_paths.clone();
                thread::spawn(move || {
                    if let Err(error) =
                        crate::transport::endpoint::serve_ipc(stream, endpoint_context)
                    {
                        let _ = append_log(
                            &instance_paths,
                            &format!("transport connection error: {error}"),
                        );
                    }
                });
            }
            Err(error)
                if matches!(
                    error.kind(),
                    std::io::ErrorKind::WouldBlock | std::io::ErrorKind::Interrupted
                ) => {}
            Err(error) => {
                return Err(format!("failed to accept transport connection: {error}"));
            }
        }
        if !accepted {
            thread::sleep(Duration::from_millis(50));
        }
    }

    if let Some(signal_name) = received_termination_signal() {
        append_log(
            &instance_paths,
            &format!("daemon stopping (signal: {signal_name})"),
        )?;
    } else {
        append_log(&instance_paths, "daemon stopping")?;
    }
    runtime_guard.disarm();
    process::clear_runtime_files(&instance_paths, &socket_paths)?;
    remove_model_cli_dir(&socket_paths.instance_runtime_dir);
    remove_empty_runtime_dir(&socket_paths.instance_runtime_dir);
    Ok(())
}

fn handle_connection(stream: LocalIpcStream, router: Arc<RpcRouter>) -> Result<(), String> {
    let mut reader = stream
        .try_clone()
        .map_err(|error| format!("failed to clone rpc connection: {error}"))?;
    let writer = Arc::new(Mutex::new(stream));
    let mut notification_pump: Option<NotificationPump> = None;

    loop {
        let frame = match read_frame(&mut reader) {
            Ok(Some(frame)) => frame,
            Ok(None) => return Ok(()),
            Err(error) => {
                if error.starts_with("rpc.frameTooLarge:") {
                    let response = RpcResponse::failure(
                        String::new(),
                        RpcError::new(
                            "rpc.frameTooLarge",
                            format!(
                                "RPC frame exceeds maximum allowed size of {} bytes.",
                                crate::capability::rpc::codec::MAX_FRAME_SIZE
                            ),
                        ),
                    );
                    let _ = write_serialized_response(&writer, &response);
                }
                return Err(error);
            }
        };

        match decode_request_frame(&frame) {
            Ok(request) if request.method == "worker.notifications.subscribe" => {
                let response =
                    RpcResponse::success(request.id, serde_json::json!({ "subscribed": true }));
                write_serialized_response(&writer, &response)?;
                if notification_pump.is_none() {
                    notification_pump = Some(NotificationPump::start(
                        Arc::clone(&router),
                        Arc::clone(&writer),
                    ));
                }
            }
            Ok(request) if router.is_control_method(&request.method) => {
                if router.is_cancellable_control_method(&request.method) {
                    match router.acquire_control_permit(&request) {
                        Ok(permit) => {
                            let router = Arc::clone(&router);
                            let writer = Arc::clone(&writer);
                            thread::spawn(move || {
                                let response = router.dispatch_cancellable_control(request, permit);
                                let _ = write_serialized_response(&writer, &response);
                            });
                        }
                        Err(error) => {
                            let response = RpcResponse::failure(request.id, error);
                            write_serialized_response(&writer, &response)?;
                        }
                    }
                    continue;
                }
                let response = router.dispatch_control(request);
                write_serialized_response(&writer, &response)?;
                if router.shutdown_requested() {
                    if let Ok(stream) = writer.lock() {
                        let _ = stream.shutdown_both();
                    }
                    return Ok(());
                }
            }
            Ok(request) => match router.acquire_tool_permit(&request) {
                Ok(permit) => {
                    let router = Arc::clone(&router);
                    let writer = Arc::clone(&writer);
                    thread::spawn(move || {
                        let response = router.dispatch_tool(request, permit);
                        let _ = write_serialized_response(&writer, &response);
                    });
                }
                Err(error) => {
                    let response = RpcResponse::failure(request.id, error);
                    write_serialized_response(&writer, &response)?;
                }
            },
            Err(error) => {
                let response = RpcResponse::failure(error.id, error.error);
                write_serialized_response(&writer, &response)?;
            }
        }
    }
}

struct NotificationPump {
    active: Arc<AtomicBool>,
    thread: Option<thread::JoinHandle<()>>,
}

impl NotificationPump {
    fn start(router: Arc<RpcRouter>, writer: Arc<Mutex<LocalIpcStream>>) -> Self {
        let active = Arc::new(AtomicBool::new(true));
        let running = Arc::clone(&active);
        let thread = thread::spawn(move || {
            while running.load(Ordering::SeqCst) {
                match router.try_pop_notification() {
                    Ok(Some(notification)) => {
                        let result = writer
                            .lock()
                            .map_err(|_| "rpc connection writer lock poisoned".to_string())
                            .and_then(|mut stream| {
                                let frame =
                                    crate::capability::rpc::codec::encode_json(&notification)?;
                                write_frame(&mut *stream, &frame)
                            });
                        if result.is_err() {
                            return;
                        }
                    }
                    Ok(None) => thread::sleep(Duration::from_millis(5)),
                    Err(_) => return,
                }
            }
        });
        Self {
            active,
            thread: Some(thread),
        }
    }
}

impl Drop for NotificationPump {
    fn drop(&mut self) {
        self.active.store(false, Ordering::SeqCst);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

fn write_serialized_response(
    writer: &Arc<Mutex<LocalIpcStream>>,
    response: &RpcResponse,
) -> Result<(), String> {
    let mut stream = writer
        .lock()
        .map_err(|_| "rpc connection writer lock poisoned".to_string())?;
    write_response(&mut *stream, response)
}

fn remove_empty_runtime_dir(path: &std::path::Path) {
    match fs::remove_dir(path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => {}
    }
}

fn remove_model_cli_dir(runtime_dir: &std::path::Path) {
    match fs::remove_dir_all(runtime_dir.join("model-cli")) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(_) => {}
    }
}

struct RuntimeFilesGuard {
    instance_paths: InstancePaths,
    socket_paths: EndpointPaths,
    armed: bool,
}

impl RuntimeFilesGuard {
    fn new(instance_paths: InstancePaths, socket_paths: EndpointPaths) -> Self {
        Self {
            instance_paths,
            socket_paths,
            armed: true,
        }
    }

    fn disarm(mut self) {
        self.armed = false;
    }
}

impl Drop for RuntimeFilesGuard {
    fn drop(&mut self) {
        if self.armed {
            let _ = process::clear_runtime_files(&self.instance_paths, &self.socket_paths);
            remove_model_cli_dir(&self.socket_paths.instance_runtime_dir);
            remove_empty_runtime_dir(&self.socket_paths.instance_runtime_dir);
        }
    }
}

fn test_flag_enabled(name: &str) -> bool {
    std::env::var_os(name).is_some()
}

#[cfg(unix)]
mod termination_signal {
    use std::sync::atomic::{AtomicI32, Ordering};

    use nix::libc;
    use nix::sys::signal::{SaFlags, SigAction, SigHandler, SigSet, Signal, sigaction};

    static RECEIVED_SIGNAL: AtomicI32 = AtomicI32::new(0);

    extern "C" fn handle_termination_signal(signal: libc::c_int) {
        let _ = RECEIVED_SIGNAL.compare_exchange(0, signal, Ordering::SeqCst, Ordering::SeqCst);
    }

    pub(super) struct TerminationSignalGuard {
        previous_sigterm: Option<SigAction>,
        previous_sigint: Option<SigAction>,
    }

    impl TerminationSignalGuard {
        pub(super) fn install() -> Self {
            RECEIVED_SIGNAL.store(0, Ordering::SeqCst);
            let action = SigAction::new(
                SigHandler::Handler(handle_termination_signal),
                SaFlags::empty(),
                SigSet::empty(),
            );
            let previous_sigterm = unsafe { sigaction(Signal::SIGTERM, &action) }.ok();
            let previous_sigint = unsafe { sigaction(Signal::SIGINT, &action) }.ok();
            Self {
                previous_sigterm,
                previous_sigint,
            }
        }
    }

    impl Drop for TerminationSignalGuard {
        fn drop(&mut self) {
            if let Some(previous) = self.previous_sigterm {
                let _ = unsafe { sigaction(Signal::SIGTERM, &previous) };
            }
            if let Some(previous) = self.previous_sigint {
                let _ = unsafe { sigaction(Signal::SIGINT, &previous) };
            }
        }
    }

    pub(super) fn received_termination_signal() -> Option<&'static str> {
        match RECEIVED_SIGNAL.load(Ordering::SeqCst) {
            0 => None,
            libc::SIGTERM => Some("SIGTERM"),
            libc::SIGINT => Some("SIGINT"),
            _ => Some("signal"),
        }
    }
}

#[cfg(not(unix))]
mod termination_signal {
    pub(super) struct TerminationSignalGuard;

    impl TerminationSignalGuard {
        pub(super) fn install() -> Self {
            Self
        }
    }

    pub(super) fn received_termination_signal() -> Option<&'static str> {
        None
    }
}

use self::termination_signal::{TerminationSignalGuard, received_termination_signal};
