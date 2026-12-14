pub mod lifecycle;
pub(crate) mod platform;
#[cfg(windows)]
use std::ffi::OsStr;
use std::fs;
#[cfg(unix)]
use std::fs::OpenOptions;
use std::path::Path;
#[cfg(unix)]
use std::process::{Child, Command, Stdio};

#[cfg(unix)]
use self::platform::configure_daemon_command;
use self::platform::process_is_running;
#[cfg(windows)]
use self::platform::spawn_daemon_process;
use crate::capability::rpc::bridge::send_request_with_timeout;
use crate::capability::rpc::request::RpcRequest;
use crate::instance::InstanceName;
pub use crate::instance::runtime::{
    INTERNAL_INSTANCE_ENV, INTERNAL_SECURITY_MODE_ENV, PlatformInfo, WorkerRuntimeContext,
};
use crate::instance::sandbox::SecurityMode;
use crate::instance::storage::InstancePaths;
#[cfg(unix)]
use crate::instance::storage::ensure_file_mode;
use crate::transport::endpoint::channel::EndpointPaths;

pub const SECURITY_MODE_ENV: &str = "DEVSHELL_WORKER_SECURITY_MODE";

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum DaemonState {
    Running,
    Stopped,
    Stale,
}

pub struct SpawnedDaemon {
    pid: u32,
    #[cfg(unix)]
    child: Child,
}

impl SpawnedDaemon {
    pub fn pid(&self) -> u32 {
        self.pid
    }

    pub fn has_exited(&mut self) -> bool {
        #[cfg(unix)]
        {
            match self.child.try_wait() {
                Ok(Some(_)) => true,
                Ok(None) => false,
                Err(_) => !process_is_running(self.pid),
            }
        }
        #[cfg(windows)]
        {
            !process_is_running(self.pid)
        }
    }
}

pub fn spawn_executable(
    instance: &InstanceName,
    paths: &InstancePaths,
    runtime: &WorkerRuntimeContext,
    executable: &Path,
) -> Result<SpawnedDaemon, String> {
    let execution = crate::capability::execution::ExecutionConfig::from_env()?;
    #[cfg(unix)]
    {
        let log_file = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&paths.log_file)
            .map_err(|error| format!("failed to open {}: {error}", paths.log_file.display()))?;
        ensure_file_mode(&paths.log_file, 0o600)?;
        let stdout_file = log_file
            .try_clone()
            .map_err(|error| format!("failed to clone {}: {error}", paths.log_file.display()))?;

        let environment = match execution.as_ref() {
            Some(config) => config.environment_for(&paths.instance_root, "daemon")?,
            None => Default::default(),
        };
        let sandbox = crate::capability::execution::daemon_sandbox(
            execution.as_ref(),
            crate::capability::sandbox::SandboxContext {
                workspace_root: Some(paths.instance_root.as_path()),
                cwd: Some(paths.instance_root.as_path()),
                private_tmp_parent: Some(paths.instance_root.as_path()),
                env: Some(&environment),
            },
        )?;
        let prepare = || {
            let mut command = match &sandbox {
                Some(crate::capability::sandbox::PreparedSandbox::Wrapper {
                    executable: driver,
                    args,
                    env_overrides,
                }) => {
                    let mut wrapped = Command::new(driver);
                    wrapped.args(args).arg("--").arg(executable);
                    for (k, v) in env_overrides {
                        wrapped.env(k, v);
                    }
                    wrapped
                }
                #[cfg(target_os = "linux")]
                Some(crate::capability::sandbox::PreparedSandbox::Landlock {
                    rules,
                    env_overrides,
                }) => {
                    use std::os::unix::process::CommandExt;
                    let mut cmd = Command::new(executable);
                    for (k, v) in env_overrides {
                        cmd.env(k, v);
                    }
                    let rules = rules.clone();
                    unsafe {
                        cmd.pre_exec(move || rules.apply_in_pre_exec());
                    }
                    cmd
                }
                None => Command::new(executable),
            };
            for (name, value) in &environment {
                match value {
                    Some(value) => {
                        command.env(name, value);
                    }
                    None => {
                        command.env_remove(name);
                    }
                }
            }
            if let Ok(value) = std::env::var(crate::capability::execution::CONFIG_ENV) {
                command.env(crate::capability::execution::CONFIG_ENV, value);
            }
            command
        };
        if sandbox.is_some() {
            crate::capability::process::client::ProcessHostClient::ensure_for_daemon(
                instance,
                &runtime.security_mode,
                prepare(),
            )?;
        }
        let mut command = prepare();
        command
            .env(INTERNAL_INSTANCE_ENV, instance.as_str())
            .env(
                INTERNAL_SECURITY_MODE_ENV,
                match runtime.security_mode {
                    SecurityMode::Disabled => "disabled",
                    SecurityMode::Workspace => "workspace",
                },
            )
            .current_dir(&paths.instance_root)
            .stdin(Stdio::null())
            .stdout(Stdio::from(stdout_file))
            .stderr(Stdio::from(log_file));
        configure_daemon_command(&mut command);
        let child = command
            .spawn()
            .map_err(|error| format!("failed to spawn daemon process: {error}"))?;
        let pid = child.id();
        self::platform::isolate_daemon_in_systemd_scope(pid, "worker", instance.as_str());
        Ok(SpawnedDaemon { pid, child })
    }
    #[cfg(windows)]
    {
        if execution.as_ref().is_some_and(|config| {
            config
                .environment
                .iter()
                .any(|provider| provider.phase == "daemon")
                || config
                    .sandbox
                    .as_ref()
                    .is_some_and(|sandbox| sandbox.phase == "daemon")
        }) {
            return Err(
                "daemon-phase execution providers require a supported Windows launcher".to_string(),
            );
        }
        let _ = paths;
        let security_mode = OsStr::new(match runtime.security_mode {
            SecurityMode::Disabled => "disabled",
            SecurityMode::Workspace => "workspace",
        });
        let pid = spawn_daemon_process(
            &executable,
            &paths.instance_root,
            &[
                (INTERNAL_INSTANCE_ENV, OsStr::new(instance.as_str())),
                (INTERNAL_SECURITY_MODE_ENV, security_mode),
            ],
        )?;
        Ok(SpawnedDaemon { pid })
    }
}

pub fn read_runtime_context() -> Result<WorkerRuntimeContext, String> {
    let instance = std::env::var(INTERNAL_INSTANCE_ENV)
        .map_err(|_| "internal daemon instance is missing".to_string())?;
    let instance = InstanceName::parse(&instance)?;
    Ok(WorkerRuntimeContext {
        instance,
        platform: PlatformInfo {
            os: std::env::consts::OS,
            arch: std::env::consts::ARCH,
        },
        security_mode: read_security_mode_from_env(),
        worker_sha256: current_worker_sha256(),
    })
}

pub fn current_worker_sha256() -> Option<String> {
    use ring::digest;
    use std::io::Read;
    static SHA: std::sync::OnceLock<Option<String>> = std::sync::OnceLock::new();
    SHA.get_or_init(|| {
        #[cfg(any(target_os = "linux", target_os = "android"))]
        let executable = std::path::PathBuf::from("/proc/self/exe");
        #[cfg(not(any(target_os = "linux", target_os = "android")))]
        let executable = std::env::current_exe().ok()?;
        let mut file = fs::File::open(executable).ok()?;
        let mut context = digest::Context::new(&digest::SHA256);
        let mut buffer = [0_u8; 64 * 1024];
        loop {
            let count = match file.read(&mut buffer) {
                Ok(0) => break,
                Ok(count) => count,
                Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(_) => return None,
            };
            context.update(&buffer[..count]);
        }
        Some(
            context
                .finish()
                .as_ref()
                .iter()
                .map(|byte| format!("{byte:02x}"))
                .collect(),
        )
    })
    .clone()
}

pub fn current_security_mode() -> SecurityMode {
    read_security_mode_from_env()
}

pub(crate) fn read_security_mode_from_env() -> SecurityMode {
    let raw = std::env::var(INTERNAL_SECURITY_MODE_ENV)
        .ok()
        .or_else(|| std::env::var(SECURITY_MODE_ENV).ok());
    match raw.as_deref() {
        Some("workspace") => SecurityMode::Workspace,
        _ => SecurityMode::Disabled,
    }
}

pub fn read_pid(paths: &InstancePaths) -> Option<u32> {
    let text = fs::read_to_string(&paths.pid_file).ok()?;
    text.trim().parse::<u32>().ok()
}

pub fn write_pid(paths: &InstancePaths, pid: u32) -> Result<(), String> {
    fs::write(&paths.pid_file, format!("{pid}\n"))
        .map_err(|error| format!("failed to write {}: {error}", paths.pid_file.display()))
}

pub fn clear_pid(paths: &InstancePaths) -> Result<(), String> {
    remove_if_exists(&paths.pid_file)
}

pub fn clear_runtime_files(
    instance_paths: &InstancePaths,
    socket_paths: &EndpointPaths,
) -> Result<(), String> {
    clear_pid(instance_paths)?;
    remove_ipc_endpoint_if_exists(&socket_paths.socket_file)?;
    remove_ipc_endpoint_if_exists(&socket_paths.transport_socket_file)
}

pub fn daemon_is_responsive(socket_paths: &EndpointPaths) -> bool {
    matches!(
        send_request_with_timeout(
            &socket_paths.socket_file,
            &RpcRequest::request("ping-1", "worker.ping", serde_json::json!({})),
            std::time::Duration::from_millis(500),
        ),
        Ok(response) if response.ok
    )
}

pub fn daemon_state(instance_paths: &InstancePaths, socket_paths: &EndpointPaths) -> DaemonState {
    if daemon_is_responsive(socket_paths) {
        return DaemonState::Running;
    }

    if has_runtime_residue(instance_paths, socket_paths) {
        DaemonState::Stale
    } else {
        DaemonState::Stopped
    }
}

pub fn has_runtime_residue(instance_paths: &InstancePaths, socket_paths: &EndpointPaths) -> bool {
    instance_paths.pid_file.exists()
        || unix_socket_exists(&socket_paths.socket_file)
        || read_pid(instance_paths)
            .map(process_is_running)
            .unwrap_or(false)
}

pub fn remove_if_exists(path: &Path) -> Result<(), String> {
    match fs::remove_file(path) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(format!("failed to remove {}: {error}", path.display())),
    }
}

#[cfg(unix)]
fn unix_socket_exists(path: &Path) -> bool {
    path.exists()
}

#[cfg(windows)]
fn unix_socket_exists(_path: &Path) -> bool {
    false
}

pub fn remove_ipc_endpoint_if_exists(path: &Path) -> Result<(), String> {
    #[cfg(windows)]
    if path.to_string_lossy().starts_with(r"\\.\pipe\") {
        return Ok(());
    }
    remove_if_exists(path)
}

#[cfg(test)]
mod content_identity_tests {
    use ring::digest;

    #[test]
    fn streaming_identity_matches_full_executable_sha256() {
        let executable = std::env::current_exe().unwrap();
        let bytes = std::fs::read(executable).unwrap();
        assert!(bytes.len() > 64 * 1024, "exercise multiple hash chunks");
        let expected: String = digest::digest(&digest::SHA256, &bytes)
            .as_ref()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect();
        assert_eq!(super::current_worker_sha256(), Some(expected));
    }
}
