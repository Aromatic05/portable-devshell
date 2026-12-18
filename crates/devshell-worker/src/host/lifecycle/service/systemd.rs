use std::fs;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use regex::Regex;

use super::{
    CommandRunner, Ownership, ServiceInstallSpec, ServiceStatus, atomic_write_file, file_ownership,
};

pub const MANAGER_NAME: &str = "systemd-user";

pub fn service_name(instance: &str) -> String {
    format!("devshell-worker-{instance}.service")
}

pub fn unit_directory(user_home: &Path) -> PathBuf {
    if let Some(dir) = std::env::var_os("DEVSHELL_WORKER_SERVICE_DIR")
        && !dir.is_empty()
    {
        return PathBuf::from(dir);
    }
    if let Some(xdg) = std::env::var_os("XDG_CONFIG_HOME")
        && !xdg.is_empty()
    {
        return PathBuf::from(xdg).join("systemd").join("user");
    }
    user_home.join(".config").join("systemd").join("user")
}

pub fn unit_path(unit_dir: &Path, instance: &str) -> PathBuf {
    unit_dir.join(service_name(instance))
}

fn supervisor_args(instance: &str, home: Option<&Path>) -> String {
    let instance = systemd_quote_arg(instance);
    let mut args = format!("_service-run --instance {instance}");
    if let Some(home) = home {
        args.push_str(&format!(
            " --home {}",
            systemd_quote_arg(&home.display().to_string())
        ));
    }
    args
}

pub(super) fn ownership(
    path: &Path,
    instance: &str,
    home: Option<&Path>,
) -> Result<Ownership, String> {
    // Match the entire generated argument list after its quoted or unquoted executable.
    static EXEC: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r#"^(?:"(?:\\.|[^"\\])*"|[^\s"]+) (.*)$"#).unwrap());
    let expected = supervisor_args(instance, home);
    file_ownership(path, |content| {
        let mut service_section = false;
        let mut found_exec = false;
        for line in content.lines().map(str::trim) {
            if line.starts_with('[') {
                service_section = line == "[Service]";
            }
            if !service_section {
                continue;
            }
            let Some((key, value)) = line.split_once('=') else {
                continue;
            };
            match key.trim_end() {
                "ExecStart" => {
                    let args = EXEC
                        .captures(value.trim())
                        .and_then(|captures| captures.get(1));
                    if found_exec || args.map(|args| args.as_str()) != Some(expected.as_str()) {
                        return false;
                    }
                    found_exec = true;
                }
                "Environment" if home.is_none() && value.contains("PORTABLE_DEVSHELL_HOME") => {
                    return false;
                }
                _ => {}
            }
        }
        found_exec
    })
}

pub fn render_unit_file(spec: &ServiceInstallSpec) -> String {
    let binary = systemd_quote_arg(&spec.binary_path.display().to_string());
    let args = supervisor_args(&spec.instance, spec.devshell_home_override.as_deref());
    let mut env_lines = String::new();
    if let Some(home_override) = &spec.devshell_home_override {
        let escaped = systemd_escape_env_value(&home_override.display().to_string());
        env_lines.push_str(&format!(
            "Environment=\"PORTABLE_DEVSHELL_HOME={escaped}\"\n"
        ));
    }
    format!(
        "[Unit]\n\
Description=Portable Devshell Worker ({instance})\n\
After=network-online.target\n\
Wants=network-online.target\n\
\n\
[Service]\n\
Type=simple\n\
ExecStart={binary} {args}\n\
Restart=on-failure\n\
RestartSec=5s\n\
KillMode=process\n\
{env_lines}\
\n\
[Install]\n\
WantedBy=default.target\n",
        instance = spec.instance,
    )
}

pub fn is_available(runner: &dyn CommandRunner) -> Result<(), String> {
    match runner.run("systemctl", &["--user", "show-environment"]) {
        Ok(output) if output.success => Ok(()),
        Ok(output) => {
            let detail = output.stderr_or_stdout();
            Err(if detail.is_empty() {
                "systemd --user session bus is unavailable".to_string()
            } else {
                format!("systemd --user session bus is unavailable: {detail}")
            })
        }
        Err(error) => Err(format!("systemctl is unavailable: {error}")),
    }
}

pub fn check_linger(runner: &dyn CommandRunner, user: Option<&str>) -> Option<bool> {
    let user = user.map(str::trim).filter(|value| !value.is_empty())?;
    if let Ok(output) = runner.run("loginctl", &["show-user", user, "--property=Linger"])
        && output.success
    {
        for line in output.stdout.lines() {
            let trimmed = line.trim();
            if let Some(value) = trimmed.strip_prefix("Linger=") {
                return Some(value.eq_ignore_ascii_case("yes"));
            }
        }
    }
    let marker = Path::new("/var/lib/systemd/linger").join(user);
    if marker.exists() {
        return Some(true);
    }
    None
}

pub fn install(
    runner: &dyn CommandRunner,
    unit_dir: &Path,
    spec: &ServiceInstallSpec,
    user: Option<&str>,
) -> Result<ServiceStatus, String> {
    let unit = service_name(&spec.instance);
    let path = unit_path(unit_dir, &spec.instance);
    let owner = ownership(
        &path,
        &spec.instance,
        spec.devshell_home_override.as_deref(),
    )?;
    owner.reject_foreign()?;
    is_available(runner)?;

    let existed = owner == Ownership::Owned;
    let content = render_unit_file(spec);
    atomic_write_file(&path, content.as_bytes(), 0o644, existed)?;

    let reload = runner.run("systemctl", &["--user", "daemon-reload"])?;
    if !reload.success {
        if !existed {
            let _ = fs::remove_file(&path);
        }
        return Err(format!(
            "systemctl --user daemon-reload failed: {}",
            reload.stderr_or_stdout()
        ));
    }

    let enable = runner.run("systemctl", &["--user", "enable", &unit])?;
    if !enable.success {
        if !existed {
            let _ = fs::remove_file(&path);
            let _ = runner.run("systemctl", &["--user", "daemon-reload"]);
        }
        return Err(format!(
            "systemctl --user enable {unit} failed: {}",
            enable.stderr_or_stdout()
        ));
    }

    let mut active = false;
    if spec.activate_now {
        let start = runner.run("systemctl", &["--user", "start", &unit])?;
        if !start.success {
            return Err(format!(
                "systemctl --user start {unit} failed: {}",
                start.stderr_or_stdout()
            ));
        }
        active = true;
    } else if let Ok(out) = runner.run("systemctl", &["--user", "is-active", &unit]) {
        active = out.success && out.stdout.trim() == "active";
    }

    let linger = check_linger(runner, user);
    let (warning, next_step) = linger_advisory(linger, user);

    Ok(ServiceStatus {
        manager: MANAGER_NAME,
        supported: true,
        installed: true,
        enabled: true,
        active,
        service_name: unit,
        definition_path: Some(path.display().to_string()),
        linger,
        warning,
        next_step,
    })
}

pub fn change_running(
    runner: &dyn CommandRunner,
    instance: &str,
    start: bool,
) -> Result<(), String> {
    is_available(runner)?;
    let unit = service_name(instance);
    let action = if start { "start" } else { "stop" };
    let out = runner.run("systemctl", &["--user", action, &unit])?;
    if out.success {
        Ok(())
    } else {
        Err(format!(
            "systemctl --user {action} {unit} failed: {}",
            out.stderr_or_stdout()
        ))
    }
}

pub fn uninstall(
    runner: &dyn CommandRunner,
    unit_dir: &Path,
    instance: &str,
) -> Result<ServiceStatus, String> {
    let unit = service_name(instance);
    let path = unit_path(unit_dir, instance);
    let existed = path.exists();
    let availability = is_available(runner);
    if let Err(reason) = &availability {
        if existed {
            return Err(format!(
                "cannot uninstall {unit} cleanly because {reason}; unit file preserved at {}",
                path.display()
            ));
        }
        return Ok(ServiceStatus {
            manager: MANAGER_NAME,
            supported: false,
            installed: false,
            enabled: false,
            active: false,
            service_name: unit,
            definition_path: Some(path.display().to_string()),
            linger: None,
            warning: Some(reason.clone()),
            next_step: None,
        });
    }

    let disable = runner.run("systemctl", &["--user", "disable", "--now", &unit])?;
    if !disable.success && !is_unit_not_found_error(&disable.stderr_or_stdout()) {
        return Err(format!(
            "systemctl --user disable --now {unit} failed: {}",
            disable.stderr_or_stdout()
        ));
    }
    match fs::remove_file(&path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(format!("failed to remove {}: {error}", path.display()));
        }
    }
    let reload = runner.run("systemctl", &["--user", "daemon-reload"])?;
    if !reload.success {
        return Err(format!(
            "systemctl --user daemon-reload failed after removing {unit}: {}",
            reload.stderr_or_stdout()
        ));
    }
    Ok(ServiceStatus {
        manager: MANAGER_NAME,
        supported: true,
        installed: false,
        enabled: false,
        active: false,
        service_name: unit,
        definition_path: Some(path.display().to_string()),
        linger: None,
        warning: None,
        next_step: None,
    })
}

pub fn status(
    runner: &dyn CommandRunner,
    unit_dir: &Path,
    instance: &str,
    user: Option<&str>,
) -> ServiceStatus {
    let unit = service_name(instance);
    let path = unit_path(unit_dir, instance);
    let installed = path.exists();
    let available = is_available(runner);
    let supported = available.is_ok();
    let enabled = if supported && installed {
        runner
            .run("systemctl", &["--user", "is-enabled", &unit])
            .is_ok_and(|out| out.success && out.stdout.trim() == "enabled")
    } else {
        false
    };
    let active = if supported && installed {
        runner
            .run("systemctl", &["--user", "is-active", &unit])
            .is_ok_and(|out| out.success && out.stdout.trim() == "active")
    } else {
        false
    };
    let linger = if supported {
        check_linger(runner, user)
    } else {
        None
    };
    let (warning, next_step) = match available {
        Err(reason) => (Some(reason), None),
        Ok(()) if installed => linger_advisory(linger, user),
        Ok(()) => (None, None),
    };
    ServiceStatus {
        manager: MANAGER_NAME,
        supported,
        installed,
        enabled,
        active,
        service_name: unit,
        definition_path: Some(path.display().to_string()),
        linger,
        warning,
        next_step,
    }
}

fn linger_advisory(linger: Option<bool>, user: Option<&str>) -> (Option<String>, Option<String>) {
    if linger == Some(false) {
        let cmd = match user.map(str::trim).filter(|v| !v.is_empty()) {
            Some(u) => format!("sudo loginctl enable-linger {u}"),
            None => "sudo loginctl enable-linger $USER".to_string(),
        };
        (
            Some(
                "systemd user lingering is disabled; the worker service will stop after logout and will not start at boot until lingering is enabled."
                    .to_string(),
            ),
            Some(cmd),
        )
    } else {
        (None, None)
    }
}

fn is_unit_not_found_error(detail: &str) -> bool {
    let lower = detail.to_ascii_lowercase();
    lower.contains("does not exist")
        || lower.contains("not loaded")
        || lower.contains("not found")
        || lower.contains("no such file")
}

fn systemd_escape_env_value(raw: &str) -> String {
    raw.replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('%', "%%")
}

fn systemd_quote_arg(raw: &str) -> String {
    let escaped = raw
        .replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('%', "%%");
    if raw.is_empty()
        || raw
            .chars()
            .any(|c| c.is_whitespace() || matches!(c, '"' | '\'' | '\\' | '$' | ';'))
    {
        format!("\"{escaped}\"")
    } else {
        escaped
    }
}
