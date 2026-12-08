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

    let create = runner.run("schtasks", &["/Create", "/TN", &name, "/XML", &path_str, "/F"])?;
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
    if spec.activate_now
        && let Ok(run_out) = runner.run("schtasks", &["/Run", "/TN", &name])
    {
        active = run_out.success;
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
        warning: None,
        next_step: None,
    })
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
        return Err(format!(
            "schtasks /Delete failed for {name}: {}",
            delete.stderr_or_stdout()
        ));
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
            let disabled = lower.contains("status:") && lower.contains("disabled");
            let running = lower.contains("status:") && lower.contains("running");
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

fn windows_quote_arg(raw: &str) -> String {
    if raw.is_empty() || raw.chars().any(|c| c.is_whitespace() || c == '"') {
        let escaped = raw.replace('"', "\\\"");
        format!("\"{escaped}\"")
    } else {
        raw.to_string()
    }
}
