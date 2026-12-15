#[allow(dead_code)]
mod launchd;
pub mod supervisor;
#[allow(dead_code)]
mod systemd;
#[allow(dead_code)]
mod windows_task;

use std::fs;
use std::io::Write;
use std::path::{Path, PathBuf};

use serde::Serialize;

#[cfg(all(unix, not(target_os = "android")))]
use crate::host::home::devshell_home;
#[cfg(any(target_os = "linux", target_os = "macos"))]
use crate::host::home::user_home_directory;
use crate::host::lifecycle::install::install_current_binary;
use crate::instance::InstanceName;
use crate::instance::storage::InstancePaths;

#[derive(Clone, Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ServiceStatus {
    pub manager: &'static str,
    pub supported: bool,
    pub installed: bool,
    pub enabled: bool,
    pub active: bool,
    pub service_name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub definition_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub linger: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_step: Option<String>,
}

#[derive(Clone, Debug)]
pub struct ServiceInstallSpec {
    pub instance: String,
    pub binary_path: PathBuf,
    pub service_log_file: PathBuf,
    pub devshell_home_override: Option<PathBuf>,
    pub activate_now: bool,
}

#[derive(Clone, Debug)]
pub struct CommandOutput {
    pub success: bool,
    pub exit_code: Option<i32>,
    pub stdout: String,
    pub stderr: String,
}

impl CommandOutput {
    pub fn stderr_or_stdout(&self) -> String {
        let stderr = self.stderr.trim();
        if !stderr.is_empty() {
            return stderr.to_string();
        }
        self.stdout.trim().to_string()
    }
}

pub trait CommandRunner {
    fn run(&self, program: &str, args: &[&str]) -> Result<CommandOutput, String>;
}

pub struct SystemCommandRunner;

impl CommandRunner for SystemCommandRunner {
    fn run(&self, program: &str, args: &[&str]) -> Result<CommandOutput, String> {
        let output = crate::daemon::process::platform::hidden_command(program)
            .args(args)
            .output()
            .map_err(|error| format!("failed to run {program}: {error}"))?;
        let stdout = if output.status.success()
            && program == "schtasks"
            && args.first() == Some(&"/Query")
            && args.contains(&"/XML")
        {
            windows_task::decode_task_xml(&output.stdout)?
        } else {
            crate::daemon::process::platform::decode_command_output(&output.stdout)
        };
        Ok(CommandOutput {
            success: output.status.success(),
            exit_code: output.status.code(),
            stdout,
            stderr: crate::daemon::process::platform::decode_command_output(&output.stderr),
        })
    }
}

pub fn install_service(instance: &InstanceName) -> Result<ServiceStatus, String> {
    let paths = InstancePaths::resolve(instance)?;
    let installed = install_current_binary()?;
    let binary_path = resolve_service_binary(&installed);
    let spec = build_spec(instance, &paths, binary_path, true);
    install_with_runner(&SystemCommandRunner, &paths, &spec)
}

/// Best-effort user service installation invoked by `devshell-worker enroll`.
/// Never fails enrollment on unsupported hosts, containers, or isolated test homes.
pub fn install_for_enroll(instance: &InstanceName, installed_binary: &Path) -> ServiceStatus {
    if is_isolated_home_without_service_dir() {
        return ServiceStatus {
            manager: current_manager_name(),
            supported: false,
            installed: false,
            enabled: false,
            active: false,
            service_name: default_service_name(instance.as_str()),
            definition_path: None,
            linger: None,
            warning: Some(
                "Skipped automatic user service installation because PORTABLE_DEVSHELL_HOME is overridden."
                    .to_string(),
            ),
            next_step: Some(format!(
                "Run `devshell-worker service install --instance {}` to register a user service explicitly.",
                instance.as_str()
            )),
        };
    }

    let paths = match InstancePaths::resolve(instance) {
        Ok(paths) => paths,
        Err(error) => {
            return fallback_status(instance.as_str(), error);
        }
    };
    let binary_path = resolve_service_binary(installed_binary);
    let spec = build_spec(instance, &paths, binary_path, true);
    match install_with_runner(&SystemCommandRunner, &paths, &spec) {
        Ok(status) => status,
        Err(error) => fallback_status(instance.as_str(), error),
    }
}

/// Activate the existing native service. No registration or definition rewrite.
pub fn start_service(instance: &InstanceName) -> Result<ServiceStatus, String> {
    let paths = InstancePaths::resolve(instance)?;
    let definition = require_owned_definition(&paths, instance)?;
    let runner = &SystemCommandRunner;
    // A previous ordinary Worker stop may have left its supervisor exiting.
    // Complete that manager stop before requesting a fresh activation.
    if supervisor::is_stopped_by_user(&paths) {
        change_native_service(runner, &definition, instance.as_str(), false)?;
    }
    change_native_service(runner, &definition, instance.as_str(), true)?;
    Ok(status_with_runner(runner, &paths, instance.as_str()))
}

/// Stop supervision before stopping the daemon, including Windows where
/// ending a Scheduled Task does not guarantee graceful child shutdown.
pub fn stop_service(instance: &InstanceName) -> Result<ServiceStatus, String> {
    let paths = InstancePaths::resolve(instance)?;
    let definition = require_owned_definition(&paths, instance)?;
    let runner = &SystemCommandRunner;
    change_native_service(runner, &definition, instance.as_str(), false)?;
    crate::cli::instance::lifecycle::stop::stop_instance(instance)?;
    Ok(status_with_runner(runner, &paths, instance.as_str()))
}

fn require_owned_definition(
    paths: &InstancePaths,
    instance: &InstanceName,
) -> Result<PathBuf, String> {
    let definition = expected_definition_path(paths, instance.as_str())?
        .ok_or_else(|| "native user service is unavailable on this platform".to_string())?;
    let ownership = native_ownership(&SystemCommandRunner, &definition, instance.as_str())?;
    ownership.reject_foreign()?;
    if ownership == Ownership::Missing {
        return Err(format!(
            "service is not installed for {}; run service install first",
            instance.as_str()
        ));
    }
    Ok(definition)
}

fn change_native_service(
    runner: &dyn CommandRunner,
    definition: &Path,
    instance: &str,
    start: bool,
) -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        let _ = definition;
        systemd::change_running(runner, instance, start)
    }
    #[cfg(target_os = "macos")]
    {
        launchd::change_running(runner, definition, instance, current_uid(), start)
    }
    #[cfg(target_os = "windows")]
    {
        let _ = definition;
        windows_task::change_running(runner, instance, start)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    {
        let _ = (runner, definition, instance, start);
        Err("native user service is unavailable on this platform".to_string())
    }
}

pub fn uninstall_service(instance: &InstanceName) -> Result<ServiceStatus, String> {
    uninstall(instance, false)
}

/// Uninstall a matching user service during `devshell-worker retire`.
/// If no service definition matching this home is installed, returns `Ok(())`.
/// If a matching service IS installed and uninstall fails, propagates the error
/// so retirement does not orphan an active OS service.
pub fn uninstall_on_retire(instance: &InstanceName) -> Result<(), String> {
    uninstall(instance, true).map(|_| ())
}

fn uninstall(instance: &InstanceName, skip_foreign: bool) -> Result<ServiceStatus, String> {
    let paths = InstancePaths::resolve(instance)?;
    let name = instance.as_str();
    let definition = expected_definition_path(&paths, name)?;
    if let Some(definition) = &definition {
        let ownership = native_ownership(&SystemCommandRunner, definition, name)?;
        if !skip_foreign {
            ownership.reject_foreign()?;
        }
        if ownership == Ownership::Owned {
            return uninstall_with_runner(&SystemCommandRunner, &paths, name);
        }
    }
    let supported = definition.is_some();
    Ok(ServiceStatus {
        manager: current_manager_name(),
        supported,
        installed: false,
        enabled: false,
        active: false,
        service_name: default_service_name(name),
        definition_path: definition.map(|path| path.display().to_string()),
        linger: None,
        warning: (!supported).then(|| {
            format!("user service management is not supported on {}", std::env::consts::OS)
        }),
        next_step: None,
    })
}

pub fn service_status(instance: &InstanceName) -> Result<ServiceStatus, String> {
    let paths = InstancePaths::resolve(instance)?;
    Ok(status_with_runner(
        &SystemCommandRunner,
        &paths,
        instance.as_str(),
    ))
}

/// Probe the service for `devshell-worker status` without querying the manager
/// when local service state is absent.
pub fn status_if_installed(instance: &InstanceName) -> Option<ServiceStatus> {
    let paths = InstancePaths::resolve(instance).ok()?;
    let def_path = expected_definition_path(&paths, instance.as_str()).ok()??;
    if !def_path.exists()
        || native_ownership(&SystemCommandRunner, &def_path, instance.as_str()).ok()?
            != Ownership::Owned
    {
        return None;
    }
    Some(status_with_runner(
        &SystemCommandRunner,
        &paths,
        instance.as_str(),
    ))
}

/// On Windows (which has no mutable bin symlink alias), refresh an existing
/// Scheduled Task definition after a successful Worker self-update.
pub fn refresh_after_update(instance: &InstanceName, installed_binary: &Path) {
    #[cfg(target_os = "windows")]
    {
        if let Ok(paths) = InstancePaths::resolve(instance) {
            let spec = build_spec(instance, &paths, installed_binary.to_path_buf(), false);
            let _ = windows_task::refresh(&SystemCommandRunner, &paths.state_dir, &spec);
        }
    }
    #[cfg(not(target_os = "windows"))]
    {
        let _ = (instance, installed_binary);
    }
}

fn build_spec(
    instance: &InstanceName,
    paths: &InstancePaths,
    binary_path: PathBuf,
    activate_now: bool,
) -> ServiceInstallSpec {
    ServiceInstallSpec {
        instance: instance.as_str().to_string(),
        binary_path,
        service_log_file: paths.logs_dir.join("service.log"),
        devshell_home_override: home_override(),
        activate_now,
    }
}

pub(crate) fn resolve_service_binary(installed_binary: &Path) -> PathBuf {
    #[cfg(all(unix, not(target_os = "android")))]
    {
        if let Ok(home) = devshell_home() {
            let alias = home.join("bin").join("devshell-worker");
            if alias.exists() {
                return alias;
            }
        }
    }
    installed_binary.to_path_buf()
}

fn is_isolated_home_without_service_dir() -> bool {
    std::env::var_os("PORTABLE_DEVSHELL_HOME").is_some()
        && std::env::var_os("DEVSHELL_WORKER_SERVICE_DIR").is_none()
}

fn home_override() -> Option<PathBuf> {
    std::env::var_os("PORTABLE_DEVSHELL_HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Ownership {
    Missing,
    Owned,
    Foreign,
}

impl Ownership {
    fn reject_foreign(self) -> Result<(), String> {
        if self == Self::Foreign {
            return Err(
                "service definition belongs to another DevShell home or ownership cannot be verified"
                    .to_string(),
            );
        }
        Ok(())
    }
}

fn file_ownership(path: &Path, matches_home: impl FnOnce(&str) -> bool) -> Result<Ownership, String> {
    match fs::read_to_string(path) {
        Ok(content) if matches_home(&content) => Ok(Ownership::Owned),
        Ok(_) => Ok(Ownership::Foreign),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(Ownership::Missing),
        Err(error) => Err(format!(
            "failed to read service definition {}: {error}",
            path.display()
        )),
    }
}

fn native_ownership(
    runner: &dyn CommandRunner,
    definition: &Path,
    instance: &str,
) -> Result<Ownership, String> {
    #[cfg(target_os = "linux")]
    {
        let _ = runner;
        systemd::ownership(definition, instance, home_override().as_deref())
    }
    #[cfg(target_os = "macos")]
    {
        let _ = runner;
        launchd::ownership(definition, instance, home_override().as_deref())
    }
    #[cfg(target_os = "windows")]
    {
        let _ = definition;
        windows_task::ownership(runner, instance, home_override().as_deref())
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    {
        let _ = (runner, definition, instance);
        Ok(Ownership::Missing)
    }
}

fn current_manager_name() -> &'static str {
    #[cfg(target_os = "linux")]
    {
        systemd::MANAGER_NAME
    }
    #[cfg(target_os = "macos")]
    {
        launchd::MANAGER_NAME
    }
    #[cfg(target_os = "windows")]
    {
        windows_task::MANAGER_NAME
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    {
        "unsupported"
    }
}

fn default_service_name(instance: &str) -> String {
    #[cfg(target_os = "linux")]
    {
        systemd::service_name(instance)
    }
    #[cfg(target_os = "macos")]
    {
        launchd::service_label(instance)
    }
    #[cfg(target_os = "windows")]
    {
        windows_task::task_name(instance)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    {
        format!("devshell-worker-{instance}")
    }
}

fn expected_definition_path(paths: &InstancePaths, instance: &str) -> Result<Option<PathBuf>, String> {
    #[cfg(target_os = "linux")]
    {
        let _ = paths;
        let home = user_home_directory()?;
        Ok(Some(systemd::unit_path(
            &systemd::unit_directory(&home),
            instance,
        )))
    }
    #[cfg(target_os = "macos")]
    {
        let _ = paths;
        let home = user_home_directory()?;
        Ok(Some(launchd::plist_path(
            &launchd::agents_directory(&home),
            instance,
        )))
    }
    #[cfg(target_os = "windows")]
    {
        let _ = instance;
        Ok(Some(windows_task::xml_path(&paths.state_dir)))
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    {
        let _ = (paths, instance);
        Ok(None)
    }
}

fn fallback_status(instance: &str, reason: String) -> ServiceStatus {
    ServiceStatus {
        manager: current_manager_name(),
        supported: false,
        installed: false,
        enabled: false,
        active: false,
        service_name: default_service_name(instance),
        definition_path: None,
        linger: None,
        warning: Some(format!(
            "User service could not be installed ({reason}); the worker daemon is still running."
        )),
        next_step: Some(format!(
            "After fixing the service manager environment, run: devshell-worker service install --instance {instance}"
        )),
    }
}

fn install_with_runner(
    runner: &dyn CommandRunner,
    paths: &InstancePaths,
    spec: &ServiceInstallSpec,
) -> Result<ServiceStatus, String> {
    #[cfg(target_os = "linux")]
    {
        let _ = paths;
        let home = user_home_directory()?;
        let unit_dir = systemd::unit_directory(&home);
        let user = current_username();
        systemd::install(runner, &unit_dir, spec, user.as_deref())
    }
    #[cfg(target_os = "macos")]
    {
        let _ = paths;
        let home = user_home_directory()?;
        let agents_dir = launchd::agents_directory(&home);
        let uid = current_uid();
        launchd::install(runner, &agents_dir, spec, uid)
    }
    #[cfg(target_os = "windows")]
    {
        windows_task::install(runner, &paths.state_dir, spec)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    {
        let _ = (runner, paths, spec);
        Err(format!(
            "user service management is not supported on {}",
            std::env::consts::OS
        ))
    }
}

fn uninstall_with_runner(
    runner: &dyn CommandRunner,
    paths: &InstancePaths,
    instance: &str,
) -> Result<ServiceStatus, String> {
    #[cfg(target_os = "linux")]
    {
        let _ = paths;
        let home = user_home_directory()?;
        let unit_dir = systemd::unit_directory(&home);
        systemd::uninstall(runner, &unit_dir, instance)
    }
    #[cfg(target_os = "macos")]
    {
        let _ = paths;
        let home = user_home_directory()?;
        let agents_dir = launchd::agents_directory(&home);
        let uid = current_uid();
        launchd::uninstall(runner, &agents_dir, instance, uid)
    }
    #[cfg(target_os = "windows")]
    {
        windows_task::uninstall(runner, &paths.state_dir, instance)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    {
        let _ = (runner, paths, instance);
        Err("native user service is unavailable on this platform".to_string())
    }
}

fn status_with_runner(
    runner: &dyn CommandRunner,
    paths: &InstancePaths,
    instance: &str,
) -> ServiceStatus {
    #[cfg(target_os = "linux")]
    {
        let _ = paths;
        let Ok(home) = user_home_directory() else {
            return fallback_status(
                instance,
                "failed to resolve user home directory".to_string(),
            );
        };
        let unit_dir = systemd::unit_directory(&home);
        let user = current_username();
        systemd::status(runner, &unit_dir, instance, user.as_deref())
    }
    #[cfg(target_os = "macos")]
    {
        let _ = paths;
        let Ok(home) = user_home_directory() else {
            return fallback_status(
                instance,
                "failed to resolve user home directory".to_string(),
            );
        };
        let agents_dir = launchd::agents_directory(&home);
        let uid = current_uid();
        launchd::status(runner, &agents_dir, instance, uid)
    }
    #[cfg(target_os = "windows")]
    {
        windows_task::status(runner, &paths.state_dir, instance)
    }
    #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "windows")))]
    {
        let _ = (runner, paths);
        ServiceStatus {
            manager: "unsupported",
            supported: false,
            installed: false,
            enabled: false,
            active: false,
            service_name: default_service_name(instance),
            definition_path: None,
            linger: None,
            warning: Some(format!(
                "user service management is not supported on {}",
                std::env::consts::OS
            )),
            next_step: None,
        }
    }
}

#[cfg(target_os = "linux")]
fn current_username() -> Option<String> {
    std::env::var("USER")
        .or_else(|_| std::env::var("LOGNAME"))
        .ok()
        .map(|v| v.trim().to_string())
        .filter(|v| !v.is_empty())
}

#[cfg(target_os = "macos")]
fn current_uid() -> u32 {
    unsafe { libc::geteuid() }
}

fn atomic_write_file(path: &Path, bytes: &[u8], mode: u32, replace: bool) -> Result<(), String> {
    let parent = path.parent().unwrap_or_else(|| Path::new("."));
    fs::create_dir_all(parent)
        .map_err(|error| format!("failed to create {}: {error}", parent.display()))?;
    let mut builder = tempfile::Builder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(fs::Permissions::from_mode(mode));
    }
    #[cfg(not(unix))]
    let _ = mode;
    let mut tmp = builder
        .tempfile_in(parent)
        .map_err(|error| format!("failed to stage {}: {error}", path.display()))?;
    tmp.write_all(bytes)
        .and_then(|()| tmp.as_file().sync_all())
        .map_err(|error| format!("failed to write {}: {error}", path.display()))?;
    let persisted = if replace {
        tmp.persist(path)
    } else {
        tmp.persist_noclobber(path)
    };
    persisted.map(|_| ()).map_err(|error| {
        format!("failed to move {} into place: {}", path.display(), error.error)
    })
}

pub(crate) fn xml_escape(raw: &str) -> String {
    let mut out = String::with_capacity(raw.len());
    for ch in raw.chars() {
        match ch {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&apos;"),
            other => out.push(other),
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;
    use std::path::PathBuf;

    use super::{
        CommandOutput, CommandRunner, Ownership, ServiceInstallSpec, launchd, systemd, windows_task,
    };

    type MockHandler = Box<dyn Fn(&str, &[&str]) -> Result<CommandOutput, String>>;

    struct MockRunner {
        calls: RefCell<Vec<(String, Vec<String>)>>,
        handler: MockHandler,
    }

    impl MockRunner {
        fn new<F>(handler: F) -> Self
        where
            F: Fn(&str, &[&str]) -> Result<CommandOutput, String> + 'static,
        {
            Self {
                calls: RefCell::new(Vec::new()),
                handler: Box::new(handler),
            }
        }

        fn recorded(&self) -> Vec<(String, Vec<String>)> {
            self.calls.borrow().clone()
        }
    }

    impl CommandRunner for MockRunner {
        fn run(&self, program: &str, args: &[&str]) -> Result<CommandOutput, String> {
            self.calls.borrow_mut().push((
                program.to_string(),
                args.iter().map(|s| (*s).to_string()).collect(),
            ));
            (self.handler)(program, args)
        }
    }

    fn ok_out(stdout: &str) -> Result<CommandOutput, String> {
        Ok(CommandOutput {
            success: true,
            exit_code: Some(0),
            stdout: stdout.to_string(),
            stderr: String::new(),
        })
    }

    fn err_out(stderr: &str) -> Result<CommandOutput, String> {
        err_out_with_code(stderr, 1)
    }

    fn err_out_with_code(stderr: &str, exit_code: i32) -> Result<CommandOutput, String> {
        Ok(CommandOutput {
            success: false,
            exit_code: Some(exit_code),
            stdout: String::new(),
            stderr: stderr.to_string(),
        })
    }

    fn sample_spec(base: &std::path::Path) -> ServiceInstallSpec {
        ServiceInstallSpec {
            instance: "mac-studio".to_string(),
            binary_path: base.join("bin/devshell worker%1"),
            service_log_file: base.join("instances/mac-studio/logs/service.log"),
            devshell_home_override: None,
            activate_now: true,
        }
    }

    #[test]
    fn systemd_unit_escapes_spaces_and_percent_and_warns_when_linger_disabled() {
        let dir = crate::testing::temp_dir();
        let spec = sample_spec(dir.path());
        let unit_text = systemd::render_unit_file(&spec);
        assert!(unit_text.contains("Type=simple"));
        assert!(unit_text.contains("KillMode=process"));
        assert!(unit_text.contains("Restart=on-failure"));
        assert!(unit_text.contains("devshell worker%%1\" _service-run --instance mac-studio"));

        let runner = MockRunner::new(|prog, args| match (prog, args) {
            ("systemctl", ["--user", "show-environment"]) => ok_out("HOME=/home/alice\n"),
            ("systemctl", ["--user", "daemon-reload"]) => ok_out(""),
            ("systemctl", ["--user", "enable", _]) => ok_out(""),
            ("systemctl", ["--user", "start", _]) => ok_out(""),
            ("loginctl", ["show-user", "alice", "--property=Linger"]) => ok_out("Linger=no\n"),
            _ => ok_out(""),
        });

        let status = systemd::install(&runner, dir.path(), &spec, Some("alice")).unwrap();
        assert!(status.supported);
        assert!(status.installed);
        assert!(status.enabled);
        assert!(status.active);
        assert_eq!(status.linger, Some(false));
        assert!(status.warning.as_deref().unwrap().contains("lingering"));
        assert_eq!(
            status.next_step.as_deref(),
            Some("sudo loginctl enable-linger alice")
        );
        assert!(systemd::unit_path(dir.path(), "mac-studio").exists());

        let removed = systemd::uninstall(&runner, dir.path(), "mac-studio").unwrap();
        assert!(!removed.installed);
        assert!(!systemd::unit_path(dir.path(), "mac-studio").exists());
    }

    #[test]
    fn systemd_install_fails_gracefully_when_user_bus_unavailable() {
        let dir = crate::testing::temp_dir();
        let spec = sample_spec(dir.path());
        let runner = MockRunner::new(|prog, args| match (prog, args) {
            ("systemctl", ["--user", "show-environment"]) => {
                err_out("Failed to connect to bus: No medium found")
            }
            _ => ok_out(""),
        });
        let err = systemd::install(&runner, dir.path(), &spec, Some("alice")).unwrap_err();
        assert!(err.contains("session bus is unavailable"));
        assert!(!systemd::unit_path(dir.path(), "mac-studio").exists());
    }

    #[test]
    fn systemd_uninstall_preserves_unit_and_errors_on_real_failure() {
        let dir = crate::testing::temp_dir();
        let spec = sample_spec(dir.path());
        let install_runner = MockRunner::new(|prog, args| match (prog, args) {
            ("systemctl", ["--user", "show-environment"]) => ok_out(""),
            ("systemctl", ["--user", "daemon-reload"]) => ok_out(""),
            ("systemctl", ["--user", "enable", _]) => ok_out(""),
            ("systemctl", ["--user", "start", _]) => ok_out(""),
            ("loginctl", ["show-user", "alice", "--property=Linger"]) => ok_out("Linger=yes\n"),
            _ => ok_out(""),
        });
        let status = systemd::install(&install_runner, dir.path(), &spec, Some("alice")).unwrap();
        assert!(status.installed);
        assert!(status.active);
        assert!(
            install_runner
                .recorded()
                .iter()
                .any(|(_, args)| args.iter().any(|a| a == "start"))
        );

        let failing_runner = MockRunner::new(|prog, args| match (prog, args) {
            ("systemctl", ["--user", "show-environment"]) => ok_out(""),
            ("systemctl", ["--user", "disable", "--now", _]) => err_out("Access denied"),
            _ => ok_out(""),
        });
        let err = systemd::uninstall(&failing_runner, dir.path(), "mac-studio").unwrap_err();
        assert!(err.contains("Access denied"));
        assert!(systemd::unit_path(dir.path(), "mac-studio").exists());
    }

    #[test]
    fn launchd_plist_renders_supervisor_home_and_reports_uninstall_error() {
        let dir = crate::testing::temp_dir();
        let mut spec = sample_spec(dir.path());
        spec.binary_path = PathBuf::from("/Users/a&b/bin/devshell-worker");
        spec.devshell_home_override = Some(PathBuf::from("/Users/a&b/custom-home"));
        let plist = launchd::render_plist(&spec);
        assert!(plist.contains("<string>dev.portable-devshell.worker.mac-studio</string>"));
        assert!(plist.contains("<string>/Users/a&amp;b/bin/devshell-worker</string>"));
        assert!(plist.contains("<string>_service-run</string>"));
        assert!(plist.contains("<string>--home</string>"));
        assert!(plist.contains("<string>/Users/a&amp;b/custom-home</string>"));
        assert!(plist.contains("<key>AbandonProcessGroup</key>"));
        assert!(plist.contains("<key>RunAtLoad</key>"));

        let runner = MockRunner::new(|_, _| ok_out(""));
        let status = launchd::install(&runner, dir.path(), &spec, 501).unwrap();
        let path = launchd::plist_path(dir.path(), &spec.instance);
        assert_eq!(
            launchd::ownership(&path, &spec.instance, spec.devshell_home_override.as_deref())
                .unwrap(),
            Ownership::Owned,
        );
        assert_eq!(
            launchd::ownership(&path, &spec.instance, None).unwrap(),
            Ownership::Foreign,
        );
        let mut other_spec = spec.clone();
        other_spec.devshell_home_override = Some(PathBuf::from("/Users/a&b/custom"));
        let before = runner.recorded();
        assert!(
            launchd::install(&runner, dir.path(), &other_spec, 501)
                .unwrap_err()
                .contains("another DevShell home")
        );
        assert_eq!(runner.recorded(), before);
        assert_eq!(std::fs::read_to_string(&path).unwrap(), plist);

        assert!(status.installed);
        assert!(status.active);
        assert!(launchd::plist_path(dir.path(), "mac-studio").exists());

        let failing = MockRunner::new(|_, _| err_out("Operation not permitted"));
        let err = launchd::uninstall(&failing, dir.path(), "mac-studio", 501).unwrap_err();
        assert!(err.contains("Operation not permitted"));
        assert!(launchd::plist_path(dir.path(), "mac-studio").exists());

        // `5: Input/output error` when service is STILL loaded must NOT silently delete plist.
        let io_err_still_loaded = MockRunner::new(|prog, args| match (prog, args) {
            ("launchctl", ["bootout", ..]) => err_out("Boot-out failed: 5: Input/output error"),
            ("launchctl", ["print", ..]) => ok_out("state = running"),
            ("launchctl", ["unload", ..]) => err_out("Unload failed: 5: Input/output error"),
            _ => ok_out(""),
        });
        let err =
            launchd::uninstall(&io_err_still_loaded, dir.path(), "mac-studio", 501).unwrap_err();
        assert!(err.contains("Input/output error"));
        assert!(launchd::plist_path(dir.path(), "mac-studio").exists());

        let removed = launchd::uninstall(&runner, dir.path(), "mac-studio", 501).unwrap();
        assert!(!removed.installed);
        assert!(!launchd::plist_path(dir.path(), "mac-studio").exists());
    }

    #[test]
    fn windows_task_preserves_custom_home_and_reports_uninstall_error() {
        let dir = crate::testing::temp_dir();
        let mut spec = sample_spec(dir.path());
        spec.binary_path = PathBuf::from(r"C:\Users\Alice & Bob\devshell-worker.exe");
        spec.devshell_home_override = Some(PathBuf::from(r"D:\Portable DevShell\Home\"));
        let xml = windows_task::render_task_xml(&spec);
        assert!(xml.starts_with("<?xml version=\"1.0\" encoding=\"UTF-16\"?>"));
        assert!(xml.contains("<LogonTrigger>"));
        assert!(xml.contains("<Hidden>true</Hidden>"));
        assert!(xml.contains("<Command>conhost.exe</Command>"));
        assert!(xml.contains("Alice &amp; Bob"));
        assert!(xml.contains(
            "<Arguments>--headless &quot;C:\\Users\\Alice &amp; Bob\\devshell-worker.exe&quot; _service-run --instance mac-studio --home &quot;D:\\Portable DevShell\\Home\\\\&quot;</Arguments>"
        ));

        let runner = MockRunner::new(|prog, args| match (prog, args) {
            ("schtasks", ["/Query", "/TN", _, "/XML", "/HRESULT"]) => {
                err_out_with_code("task is absent", 0x80070002_u32 as i32)
            }
            ("schtasks", ["/Create", "/TN", _, "/XML", _]) => ok_out("SUCCESS"),
            ("schtasks", ["/Run", ..]) => ok_out("SUCCESS"),
            ("schtasks", ["/Query", ..]) => {
                ok_out("TaskName: \\PortableDevshell\\Worker-mac-studio\nStatus: Running\n")
            }
            ("schtasks", ["/Delete", ..]) => ok_out("SUCCESS"),
            _ => panic!("unexpected native service command: {prog} {args:?}"),
        });
        let status = windows_task::install(&runner, dir.path(), &spec).unwrap();
        assert!(status.installed);
        assert!(status.enabled);
        assert!(status.active);
        let written_xml = std::fs::read(windows_task::xml_path(dir.path())).unwrap();
        assert!(written_xml.starts_with(&[0xff, 0xfe]));
        assert_eq!(windows_task::decode_task_xml(&written_xml).unwrap(), xml);

        let queried = windows_task::status(&runner, dir.path(), "mac-studio");
        assert!(queried.installed);
        assert!(queried.enabled);
        assert!(queried.active);

        let failing = MockRunner::new(|_, _| err_out("ERROR: Access is denied."));
        let err = windows_task::uninstall(&failing, dir.path(), "mac-studio").unwrap_err();
        assert!(err.contains("Access is denied"));
        assert!(windows_task::xml_path(dir.path()).exists());

        let removed = windows_task::uninstall(&runner, dir.path(), "mac-studio").unwrap();
        assert!(!removed.installed);
        assert!(!windows_task::xml_path(dir.path()).exists());
    }

    #[test]
    fn windows_task_uses_registered_arguments_even_when_local_xml_matches() {
        let dir = crate::testing::temp_dir();
        let mut other = sample_spec(dir.path());
        other.devshell_home_override = Some(PathBuf::from(r"D:\Portable Dévshell & Home"));
        let mut owner = other.clone();
        owner.devshell_home_override = Some(PathBuf::from(r"D:\Portable Dévshell & Home-owner\"));
        let local_xml = windows_task::render_task_xml(&other);
        let path = windows_task::xml_path(dir.path());
        std::fs::write(&path, &local_xml).unwrap();
        let registered_xml = windows_task::render_task_xml(&owner);
        let utf16: Vec<_> = std::iter::once(0xfeff)
            .chain(registered_xml.encode_utf16())
            .flat_map(u16::to_le_bytes)
            .collect();
        let registered = windows_task::decode_task_xml(&utf16).unwrap();
        let runner = MockRunner::new(move |program, args| match (program, args) {
            (
                "schtasks",
                ["/Query", "/TN", r"\PortableDevshell\Worker-mac-studio", "/XML", "/HRESULT"],
            ) => ok_out(&registered),
            _ => panic!("foreign task must not be mutated: {program} {args:?}"),
        });
        assert_eq!(
            windows_task::ownership(&runner, &owner.instance, owner.devshell_home_override.as_deref())
                .unwrap(),
            Ownership::Owned,
        );
        assert_eq!(
            windows_task::ownership(&runner, &other.instance, other.devshell_home_override.as_deref())
                .unwrap(),
            Ownership::Foreign,
        );
        assert!(
            windows_task::install(&runner, dir.path(), &other)
                .unwrap_err()
                .contains("another DevShell home")
        );
        windows_task::refresh(&runner, dir.path(), &other).unwrap();
        assert_eq!(std::fs::read_to_string(&path).unwrap(), local_xml);

        let denied = MockRunner::new(|program, args| match (program, args) {
            ("schtasks", ["/Query", "/TN", _, "/XML", "/HRESULT"]) => {
                err_out_with_code("Access is denied", 0x80070005_u32 as i32)
            }
            _ => panic!("unverified task must not be mutated: {program} {args:?}"),
        });
        assert!(
            windows_task::install(&denied, dir.path(), &other)
                .unwrap_err()
                .contains("Access is denied")
        );
        assert_eq!(std::fs::read_to_string(&path).unwrap(), local_xml);

        let legacy_xml = registered_xml
            .replace("<Command>conhost.exe</Command>", r"<Command>C:\devshell-worker.exe</Command>")
            .replace(
                &format!(
                    "<Arguments>--headless {} ",
                    super::xml_escape(&owner.binary_path.display().to_string())
                ),
                "<Arguments>",
            )
            .replace(
                &format!(
                    "<Arguments>--headless &quot;{}&quot; ",
                    super::xml_escape(&owner.binary_path.display().to_string())
                ),
                "<Arguments>",
            );
        assert!(!legacy_xml.contains("--headless"), "legacy XML must omit --headless: {legacy_xml}");
        let legacy_runner = MockRunner::new(move |program, args| match (program, args) {
            (
                "schtasks",
                ["/Query", "/TN", r"\PortableDevshell\Worker-mac-studio", "/XML", "/HRESULT"],
            ) => ok_out(&legacy_xml),
            _ => panic!("unexpected command: {program} {args:?}"),
        });
        assert_eq!(
            windows_task::ownership(
                &legacy_runner,
                &owner.instance,
                owner.devshell_home_override.as_deref()
            )
            .unwrap(),
            Ownership::Owned,
        );
    }

    #[test]
    fn explicit_native_start_stop_preserve_service_registration() {
        let dir = crate::testing::temp_dir();
        let definition = dir.path().join("service.plist");
        std::fs::write(&definition, "existing definition").unwrap();
        let systemd_runner = MockRunner::new(|program, args| match (program, args) {
            ("systemctl", ["--user", "show-environment" | "start" | "stop", ..]) => ok_out(""),
            _ => err_out("unexpected native service mutation"),
        });
        systemd::change_running(&systemd_runner, "mac-studio", true).unwrap();
        systemd::change_running(&systemd_runner, "mac-studio", false).unwrap();

        let launchd_runner = MockRunner::new(|program, args| match (program, args) {
            ("launchctl", ["print", _]) => ok_out("state = not running\n"),
            ("launchctl", ["kickstart" | "bootout", _]) => ok_out(""),
            _ => err_out("unexpected native service mutation"),
        });
        launchd::change_running(&launchd_runner, &definition, "mac-studio", 501, true).unwrap();
        launchd::change_running(&launchd_runner, &definition, "mac-studio", 501, false).unwrap();

        let windows_runner = MockRunner::new(|program, args| match (program, args) {
            ("schtasks", ["/Run" | "/End", "/TN", _]) => ok_out("SUCCESS"),
            _ => err_out("unexpected native service mutation"),
        });
        windows_task::change_running(&windows_runner, "mac-studio", true).unwrap();
        windows_task::change_running(&windows_runner, "mac-studio", false).unwrap();
        assert_eq!(
            std::fs::read_to_string(&definition).unwrap(),
            "existing definition"
        );
    }

    #[test]
    fn launchd_start_does_not_restart_running_supervisor() {
        let dir = crate::testing::temp_dir();
        let definition = launchd::plist_path(dir.path(), "mac-studio");
        let runner = MockRunner::new(|program, args| match (program, args) {
            ("launchctl", ["print", _]) => ok_out("state = running\n"),
            _ => err_out("running service must not be restarted"),
        });
        launchd::change_running(&runner, &definition, "mac-studio", 501, true).unwrap();
        assert_eq!(runner.recorded().len(), 1);
    }
}
