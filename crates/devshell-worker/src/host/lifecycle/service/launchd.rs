use std::fs;
use std::path::{Path, PathBuf};

use super::{CommandRunner, ServiceInstallSpec, ServiceStatus, atomic_write_file, xml_escape};

pub const MANAGER_NAME: &str = "launchd";

pub fn service_label(instance: &str) -> String {
    format!("dev.portable-devshell.worker.{instance}")
}

pub fn agents_directory(user_home: &Path) -> PathBuf {
    if let Some(dir) = std::env::var_os("DEVSHELL_WORKER_SERVICE_DIR")
        && !dir.is_empty()
    {
        return PathBuf::from(dir);
    }
    user_home.join("Library").join("LaunchAgents")
}

pub fn plist_path(agents_dir: &Path, instance: &str) -> PathBuf {
    agents_dir.join(format!("{}.plist", service_label(instance)))
}

pub fn render_plist(spec: &ServiceInstallSpec) -> String {
    let label = xml_escape(&service_label(&spec.instance));
    let binary = xml_escape(&spec.binary_path.display().to_string());
    let instance = xml_escape(&spec.instance);
    let log_path = xml_escape(&spec.service_log_file.display().to_string());
    let home_args = match &spec.devshell_home_override {
        Some(home) => {
            let escaped = xml_escape(&home.display().to_string());
            format!("    <string>--home</string>\n    <string>{escaped}</string>\n")
        }
        None => String::new(),
    };
    let env_section = match &spec.devshell_home_override {
        Some(home) => {
            let escaped = xml_escape(&home.display().to_string());
            format!(
                "  <key>EnvironmentVariables</key>\n\
  <dict>\n\
    <key>PORTABLE_DEVSHELL_HOME</key>\n\
    <string>{escaped}</string>\n\
  </dict>\n"
            )
        }
        None => String::new(),
    };
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
<!DOCTYPE plist PUBLIC \"-//Apple//DTD PLIST 1.0//EN\" \"http://www.apple.com/DTDs/PropertyList-1.0.dtd\">\n\
<plist version=\"1.0\">\n\
<dict>\n\
  <key>Label</key>\n\
  <string>{label}</string>\n\
  <key>ProgramArguments</key>\n\
  <array>\n\
    <string>{binary}</string>\n\
    <string>_service-run</string>\n\
    <string>--instance</string>\n\
    <string>{instance}</string>\n\
{home_args}\
  </array>\n\
  <key>RunAtLoad</key>\n\
  <true/>\n\
  <key>AbandonProcessGroup</key>\n\
  <true/>\n\
  <key>KeepAlive</key>\n\
  <dict>\n\
    <key>SuccessfulExit</key>\n\
    <false/>\n\
  </dict>\n\
  <key>StandardOutPath</key>\n\
  <string>{log_path}</string>\n\
  <key>StandardErrorPath</key>\n\
  <string>{log_path}</string>\n\
{env_section}\
</dict>\n\
</plist>\n"
    )
}

pub fn install(
    runner: &dyn CommandRunner,
    agents_dir: &Path,
    spec: &ServiceInstallSpec,
    uid: u32,
) -> Result<ServiceStatus, String> {
    let label = service_label(&spec.instance);
    let path = plist_path(agents_dir, &spec.instance);
    let plist_str = path.display().to_string();
    let domain = format!("gui/{uid}");
    let target = format!("{domain}/{label}");

    let content = render_plist(spec);
    let unchanged = fs::read(&path).is_ok_and(|bytes| bytes == content.as_bytes());
    atomic_write_file(&path, content.as_bytes(), 0o644)?;

    let mut active = false;
    let mut warning = None;
    if spec.activate_now {
        if unchanged {
            change_running(runner, &path, &spec.instance, uid, true)?;
            return Ok(status(runner, agents_dir, &spec.instance, uid));
        }
        let _ = runner.run("launchctl", &["bootout", &domain, &plist_str]);
        let boot = runner.run("launchctl", &["bootstrap", &domain, &plist_str]);
        match boot {
            Ok(out) if out.success => {
                active = true;
            }
            Ok(out) => {
                // Fallback for older macOS or headless SSH sessions without a GUI domain.
                let load = runner.run("launchctl", &["load", "-w", &plist_str]);
                match load {
                    Ok(load_out) if load_out.success => {
                        active = true;
                    }
                    _ => {
                        warning = Some(format!(
                            "LaunchAgent plist was written and will run at next login, but launchctl could not load it in the current session: {}",
                            out.stderr_or_stdout()
                        ));
                    }
                }
            }
            Err(error) => {
                return Err(format!("launchctl is unavailable: {error}"));
            }
        }
    } else {
        // Ensure the label is enabled in launchd's override database without double-starting.
        let _ = runner.run("launchctl", &["enable", &target]);
        active = runner
            .run("launchctl", &["print", &target])
            .is_ok_and(|out| out.success);
    }

    Ok(ServiceStatus {
        manager: MANAGER_NAME,
        supported: true,
        installed: true,
        enabled: true,
        active,
        service_name: label,
        definition_path: Some(plist_str),
        linger: None,
        warning,
        next_step: None,
    })
}

pub fn change_running(
    runner: &dyn CommandRunner,
    definition: &Path,
    instance: &str,
    uid: u32,
    start: bool,
) -> Result<(), String> {
    let domain = format!("gui/{uid}");
    let target = format!("{domain}/{}", service_label(instance));
    let current = runner.run("launchctl", &["print", &target])?;
    if start {
        if current.success && launchd_is_running(&current.stdout) {
            return Ok(());
        }
        let out = if current.success {
            runner.run("launchctl", &["kickstart", &target])?
        } else if is_launchd_not_loaded_error(&current.stderr_or_stdout()) {
            runner.run(
                "launchctl",
                &["bootstrap", &domain, &definition.display().to_string()],
            )?
        } else {
            return Err(format!(
                "launchctl print {target} failed: {}",
                current.stderr_or_stdout()
            ));
        };
        if !out.success {
            return Err(format!(
                "launchctl start {target} failed: {}",
                out.stderr_or_stdout()
            ));
        }
    } else if current.success {
        let out = runner.run("launchctl", &["bootout", &target])?;
        if !out.success && !is_launchd_not_loaded_error(&out.stderr_or_stdout()) {
            return Err(format!(
                "launchctl bootout {target} failed: {}",
                out.stderr_or_stdout()
            ));
        }
    } else if !is_launchd_not_loaded_error(&current.stderr_or_stdout()) {
        return Err(format!(
            "launchctl print {target} failed: {}",
            current.stderr_or_stdout()
        ));
    }
    Ok(())
}

fn launchd_is_running(output: &str) -> bool {
    output.lines().any(|line| line.trim() == "state = running")
}

pub fn uninstall(
    runner: &dyn CommandRunner,
    agents_dir: &Path,
    instance: &str,
    uid: u32,
) -> Result<ServiceStatus, String> {
    let label = service_label(instance);
    let path = plist_path(agents_dir, instance);
    let plist_str = path.display().to_string();
    let domain = format!("gui/{uid}");
    let target = format!("{domain}/{label}");
    let existed = path.exists();

    let bootout = runner.run("launchctl", &["bootout", &domain, &plist_str])?;
    if !bootout.success && !is_launchd_not_loaded_error(&bootout.stderr_or_stdout()) {
        // Verify via `launchctl print` whether the service is actually still loaded
        // (since `bootout` returns `5: Input/output error` both when not loaded and on real errors).
        let still_loaded = runner
            .run("launchctl", &["print", &target])
            .is_ok_and(|out| out.success);
        if still_loaded {
            let unload = runner.run("launchctl", &["unload", "-w", &plist_str])?;
            if !unload.success && !is_launchd_not_loaded_error(&unload.stderr_or_stdout()) {
                return Err(format!(
                    "launchctl failed to unload {label}: {}",
                    unload.stderr_or_stdout()
                ));
            }
        } else if existed
            && bootout
                .stderr_or_stdout()
                .to_ascii_lowercase()
                .contains("operation not permitted")
        {
            return Err(format!(
                "launchctl failed to bootout {label}: {}",
                bootout.stderr_or_stdout()
            ));
        }
    }

    match fs::remove_file(&path) {
        Ok(()) => {}
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => {
            return Err(format!("failed to remove {}: {error}", path.display()));
        }
    }

    Ok(ServiceStatus {
        manager: MANAGER_NAME,
        supported: true,
        installed: false,
        enabled: false,
        active: false,
        service_name: label,
        definition_path: Some(plist_str),
        linger: None,
        warning: None,
        next_step: None,
    })
}

pub fn status(
    runner: &dyn CommandRunner,
    agents_dir: &Path,
    instance: &str,
    uid: u32,
) -> ServiceStatus {
    let label = service_label(instance);
    let path = plist_path(agents_dir, instance);
    let installed = path.exists();
    let target = format!("gui/{uid}/{label}");
    let active = if installed {
        runner
            .run("launchctl", &["print", &target])
            .is_ok_and(|out| out.success && launchd_is_running(&out.stdout))
    } else {
        false
    };
    ServiceStatus {
        manager: MANAGER_NAME,
        supported: true,
        installed,
        enabled: installed,
        active,
        service_name: label,
        definition_path: Some(path.display().to_string()),
        linger: None,
        warning: None,
        next_step: None,
    }
}

fn is_launchd_not_loaded_error(detail: &str) -> bool {
    let lower = detail.to_ascii_lowercase();
    lower.contains("could not find specified service")
        || lower.contains("no such process")
        || lower.contains("not found")
        || lower.contains("no such file")
        || lower.contains("could not find service")
}
