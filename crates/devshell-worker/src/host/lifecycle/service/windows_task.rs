use std::fs;
use std::path::{Path, PathBuf};

use super::{CommandRunner, ServiceInstallSpec, ServiceStatus, atomic_write_file, xml_escape};

pub const MANAGER_NAME: &str = "windows-task";

pub fn task_name(instance: &str) -> String {
    format!("\\PortableDevshell\\Worker-{instance}")
}

pub fn xml_path(state_dir: &Path) -> PathBuf {
    if let Some(dir) = std::env::var_os("DEVSHELL_WORKER_SERVICE_DIR")
        && !dir.is_empty()
    {
        return PathBuf::from(dir).join("windows-task.xml");
    }
    state_dir.join("windows-task.xml")
}

pub fn render_task_xml(spec: &ServiceInstallSpec) -> String {
    let binary = xml_escape(&spec.binary_path.display().to_string());
    let raw_args = match &spec.devshell_home_override {
        Some(home) => format!(
            "_service-run --instance {} --home {}",
            spec.instance,
            windows_quote_arg(&home.display().to_string())
        ),
        None => format!("_service-run --instance {}", spec.instance),
    };
    let args = xml_escape(&raw_args);
    let description = xml_escape(&format!("Portable Devshell Worker ({})", spec.instance));
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n\
<Task version=\"1.2\" xmlns=\"http://schemas.microsoft.com/windows/2004/02/mit/task\">\n\
  <RegistrationInfo>\n\
    <Description>{description}</Description>\n\
  </RegistrationInfo>\n\
  <Triggers>\n\
    <LogonTrigger>\n\
      <Enabled>true</Enabled>\n\
    </LogonTrigger>\n\
  </Triggers>\n\
  <Principals>\n\
    <Principal id=\"Author\">\n\
      <LogonType>InteractiveToken</LogonType>\n\
      <RunLevel>LeastPrivilege</RunLevel>\n\
    </Principal>\n\
  </Principals>\n\
  <Settings>\n\
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>\n\
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>\n\
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>\n\
    <AllowHardTerminate>true</AllowHardTerminate>\n\
    <StartWhenAvailable>true</StartWhenAvailable>\n\
    <RunOnlyIfNetworkAvailable>false</RunOnlyIfNetworkAvailable>\n\
    <AllowStartOnDemand>true</AllowStartOnDemand>\n\
    <Enabled>true</Enabled>\n\
    <Hidden>true</Hidden>\n\
    <ExecutionTimeLimit>PT0S</ExecutionTimeLimit>\n\
    <RestartOnFailure>\n\
      <Interval>PT1M</Interval>\n\
      <Count>3</Count>\n\
    </RestartOnFailure>\n\
  </Settings>\n\
  <Actions Context=\"Author\">\n\
    <Exec>\n\
      <Command>{binary}</Command>\n\
      <Arguments>{args}</Arguments>\n\
    </Exec>\n\
  </Actions>\n\
</Task>\n"
    )
}

pub fn install(
    runner: &dyn CommandRunner,
    state_dir: &Path,
    spec: &ServiceInstallSpec,
) -> Result<ServiceStatus, String> {
    let name = task_name(&spec.instance);
    let path = xml_path(state_dir);
    let path_str = path.display().to_string();
    let existed = path.exists();

    let xml = render_task_xml(spec);
    atomic_write_file(&path, xml.as_bytes(), 0o600)?;

    let create = runner.run(
        "schtasks",
        &["/Create", "/TN", &name, "/XML", &path_str, "/F"],
    )?;
    if !create.success {
        if !existed {
            let _ = fs::remove_file(&path);
        }
        return Err(format!(
            "schtasks /Create failed for {name}: {}",
            create.stderr_or_stdout()
        ));
    }

    let mut active = false;
    let mut warning = None;
    if spec.activate_now
        && let Ok(run_out) = runner.run("schtasks", &["/Run", "/TN", &name])
    {
        active = run_out.success;
        if !active {
            warning = Some(format!(
                "Scheduled Task was registered for logon, but immediate start failed: {}",
                run_out.stderr_or_stdout()
            ));
        }
    }

    Ok(ServiceStatus {
        manager: MANAGER_NAME,
        supported: true,
        installed: true,
        enabled: true,
        active,
        service_name: name,
        definition_path: Some(path_str),
        linger: None,
        warning,
        next_step: None,
    })
}

pub fn change_running(
    runner: &dyn CommandRunner,
    instance: &str,
    start: bool,
) -> Result<(), String> {
    let name = task_name(instance);
    let action = if start { "/Run" } else { "/End" };
    let out = runner.run("schtasks", &[action, "/TN", &name])?;
    let detail = out.stderr_or_stdout();
    let lower = detail.to_ascii_lowercase();
    if out.success
        || (!start && (lower.contains("not running") || lower.contains("not currently running")))
    {
        Ok(())
    } else {
        Err(format!("schtasks {action} {name} failed: {detail}"))
    }
}

pub fn uninstall(
    runner: &dyn CommandRunner,
    state_dir: &Path,
    instance: &str,
) -> Result<ServiceStatus, String> {
    let name = task_name(instance);
    let path = xml_path(state_dir);

    let delete = runner.run("schtasks", &["/Delete", "/TN", &name, "/F"])?;
    if !delete.success && !is_task_not_found_error(&delete.stderr_or_stdout()) {
        // Locale-independent check: if the task still exists in Task Scheduler
        // or access was denied, fail and preserve the local XML definition.
        let detail = delete.stderr_or_stdout();
        let still_exists = runner
            .run("schtasks", &["/Query", "/TN", &name])
            .is_ok_and(|out| out.success);
        if still_exists || is_access_denied_error(&detail) {
            return Err(format!("schtasks /Delete failed for {name}: {detail}"));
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
        service_name: name,
        definition_path: Some(path.display().to_string()),
        linger: None,
        warning: None,
        next_step: None,
    })
}

pub fn status(runner: &dyn CommandRunner, state_dir: &Path, instance: &str) -> ServiceStatus {
    let name = task_name(instance);
    let path = xml_path(state_dir);
    let query = runner.run("schtasks", &["/Query", "/TN", &name, "/FO", "LIST"]);
    let (installed, enabled, active) = match query {
        Ok(out) if out.success => {
            let lower = out.stdout.to_ascii_lowercase();
            let disabled = lower.contains("disabled")
                || out.stdout.contains("已禁用")
                || out.stdout.contains("無効");
            let running = lower.contains("running")
                || out.stdout.contains("正在运行")
                || out.stdout.contains("実行中");
            (true, !disabled, running)
        }
        _ => (false, false, false),
    };
    ServiceStatus {
        manager: MANAGER_NAME,
        supported: true,
        installed,
        enabled,
        active,
        service_name: name,
        definition_path: Some(path.display().to_string()),
        linger: None,
        warning: None,
        next_step: None,
    }
}

fn is_task_not_found_error(detail: &str) -> bool {
    let lower = detail.to_ascii_lowercase();
    lower.contains("cannot find the file")
        || lower.contains("cannot find the path")
        || lower.contains("does not exist")
        || lower.contains("not found")
}

fn is_access_denied_error(detail: &str) -> bool {
    let lower = detail.to_ascii_lowercase();
    lower.contains("access is denied")
        || lower.contains("access denied")
        || lower.contains("privilege")
        || detail.contains("拒绝访问")
        || detail.contains("アクセスが拒否")
}

fn windows_quote_arg(raw: &str) -> String {
    if !raw.is_empty() && !raw.chars().any(|c| c.is_whitespace() || c == '"') {
        return raw.to_string();
    }
    let mut out = String::from("\"");
    let mut backslashes = 0usize;
    for ch in raw.chars() {
        match ch {
            '\\' => backslashes += 1,
            '"' => {
                for _ in 0..(backslashes * 2 + 1) {
                    out.push('\\');
                }
                out.push('"');
                backslashes = 0;
            }
            other => {
                for _ in 0..backslashes {
                    out.push('\\');
                }
                backslashes = 0;
                out.push(other);
            }
        }
    }
    for _ in 0..(backslashes * 2) {
        out.push('\\');
    }
    out.push('"');
    out
}
