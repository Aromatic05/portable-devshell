use std::fs;
use std::path::{Path, PathBuf};

use super::{
    CommandRunner, Ownership, ServiceInstallSpec, ServiceStatus, atomic_write_file, xml_escape,
};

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

fn supervisor_args(instance: &str, home: Option<&Path>) -> String {
    let mut args = format!("_service-run --instance {instance}");
    if let Some(home) = home {
        args.push_str(&format!(
            " --home {}",
            windows_quote_arg(&home.display().to_string())
        ));
    }
    args
}

fn headless_arguments(binary: &Path, instance: &str, home: Option<&Path>) -> String {
    format!(
        "--headless {} {}",
        windows_quote_arg(&binary.display().to_string()),
        supervisor_args(instance, home)
    )
}

fn is_conhost_command(command: &str) -> bool {
    let trimmed = command.trim().trim_matches('"');
    trimmed.eq_ignore_ascii_case("conhost.exe")
        || trimmed
            .rsplit(['\\', '/'])
            .next()
            .is_some_and(|name| name.eq_ignore_ascii_case("conhost.exe"))
}

fn is_owned_headless_arguments(arguments: &str, expected_supervisor_args: &str) -> bool {
    let Some(rest) = arguments.strip_prefix("--headless ") else {
        return false;
    };
    let Some(binary_part) = rest.strip_suffix(expected_supervisor_args) else {
        return false;
    };
    let Some(binary_part) = binary_part.strip_suffix(' ') else {
        return false;
    };
    !binary_part.trim().is_empty() && !binary_part.contains("_service-run")
}

fn encode_task_xml(xml: &str) -> Vec<u8> {
    // `schtasks /Create /XML` loads the XML file into a UTF-16 BSTR before passing it to
    // MSXML, which rejects `encoding="UTF-8"` with `(1,40): Unable to switch the encoding`.
    std::iter::once(0xfeff_u16)
        .chain(xml.encode_utf16())
        .flat_map(u16::to_le_bytes)
        .collect()
}

pub(super) fn decode_task_xml(bytes: &[u8]) -> Result<String, String> {
    let (bytes, little_endian) = match bytes {
        [0xff, 0xfe, rest @ ..] => (rest, true),
        [0xfe, 0xff, rest @ ..] => (rest, false),
        [b'<', 0, ..] => (bytes, true),
        [0, b'<', ..] => (bytes, false),
        _ => {
            return String::from_utf8(bytes.to_vec())
                .map_err(|error| format!("invalid Scheduled Task XML encoding: {error}"));
        }
    };
    if bytes.len() % 2 != 0 {
        return Err("invalid UTF-16 Scheduled Task XML length".to_string());
    }
    let decode = if little_endian {
        u16::from_le_bytes
    } else {
        u16::from_be_bytes
    };
    let units: Vec<_> = bytes
        .chunks_exact(2)
        .map(|pair| decode([pair[0], pair[1]]))
        .collect();
    String::from_utf16(&units)
        .map_err(|error| format!("invalid Scheduled Task XML encoding: {error}"))
}

pub(super) fn ownership(
    runner: &dyn CommandRunner,
    instance: &str,
    home: Option<&Path>,
) -> Result<Ownership, String> {
    let name = task_name(instance);
    // The working XML file is not authoritative: the task name is shared by all homes.
    let query = runner.run("schtasks", &["/Query", "/TN", &name, "/XML", "/HRESULT"])?;
    if !query.success {
        // HRESULT_FROM_WIN32(ERROR_FILE_NOT_FOUND / ERROR_PATH_NOT_FOUND).
        if matches!(
            query.exit_code.map(|code| code as u32),
            Some(0x80070002 | 0x80070003)
        ) {
            return Ok(Ownership::Missing);
        }
        return Err(format!(
            "cannot verify Scheduled Task {name}: {}",
            query.stderr_or_stdout()
        ));
    }
    let document = roxmltree::Document::parse(query.stdout.trim())
        .map_err(|error| format!("invalid Scheduled Task XML for {name}: {error}"))?;
    const NS: &str = "http://schemas.microsoft.com/windows/2004/02/mit/task";
    let task = document.root_element();
    let expected = supervisor_args(instance, home);
    let owned = task.has_tag_name((NS, "Task"))
        && task
            .children()
            .find(|node| node.has_tag_name((NS, "Actions")))
            .is_some_and(|actions| {
                let mut actions = actions.children().filter(|node| node.is_element());
                actions.next().is_some_and(|exec| {
                    if !exec.has_tag_name((NS, "Exec")) {
                        return false;
                    }
                    let command = exec
                        .children()
                        .find(|node| node.has_tag_name((NS, "Command")))
                        .and_then(|node| node.text())
                        .unwrap_or("");
                    let arguments = exec
                        .children()
                        .find(|node| node.has_tag_name((NS, "Arguments")))
                        .and_then(|node| node.text())
                        .unwrap_or("");
                    arguments == expected.as_str()
                        || (is_conhost_command(command)
                            && is_owned_headless_arguments(arguments, &expected))
                }) && actions.next().is_none()
            });
    Ok(if owned {
        Ownership::Owned
    } else {
        Ownership::Foreign
    })
}

pub fn render_task_xml(spec: &ServiceInstallSpec) -> String {
    let args = xml_escape(&headless_arguments(
        &spec.binary_path,
        &spec.instance,
        spec.devshell_home_override.as_deref(),
    ));
    let description = xml_escape(&format!("Portable Devshell Worker ({})", spec.instance));
    format!(
        "<?xml version=\"1.0\" encoding=\"UTF-16\"?>\n\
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
      <Command>conhost.exe</Command>\n\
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
    let owner = ownership(
        runner,
        &spec.instance,
        spec.devshell_home_override.as_deref(),
    )?;
    owner.reject_foreign()?;
    write_task(runner, state_dir, spec, owner == Ownership::Owned)
}

pub fn refresh(
    runner: &dyn CommandRunner,
    state_dir: &Path,
    spec: &ServiceInstallSpec,
) -> Result<(), String> {
    if ownership(
        runner,
        &spec.instance,
        spec.devshell_home_override.as_deref(),
    )? == Ownership::Owned
    {
        write_task(runner, state_dir, spec, true)?;
    }
    Ok(())
}

fn write_task(
    runner: &dyn CommandRunner,
    state_dir: &Path,
    spec: &ServiceInstallSpec,
    replace: bool,
) -> Result<ServiceStatus, String> {
    let name = task_name(&spec.instance);
    let path = xml_path(state_dir);
    let path_str = path.display().to_string();
    let existed = path.exists();

    let xml = render_task_xml(spec);
    let encoded = encode_task_xml(&xml);
    atomic_write_file(&path, &encoded, 0o600, true)?;

    let mut args = vec!["/Create", "/TN", &name, "/XML", &path_str];
    if replace {
        args.push("/F");
    }
    let create = runner.run("schtasks", &args)?;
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
