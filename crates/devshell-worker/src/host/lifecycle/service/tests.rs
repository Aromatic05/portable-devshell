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
        launchd::ownership(
            &path,
            &spec.instance,
            spec.devshell_home_override.as_deref()
        )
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
    let err = launchd::uninstall(&io_err_still_loaded, dir.path(), "mac-studio", 501).unwrap_err();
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
            [
                "/Query",
                "/TN",
                r"\PortableDevshell\Worker-mac-studio",
                "/XML",
                "/HRESULT",
            ],
        ) => ok_out(&registered),
        _ => panic!("foreign task must not be mutated: {program} {args:?}"),
    });
    assert_eq!(
        windows_task::ownership(
            &runner,
            &owner.instance,
            owner.devshell_home_override.as_deref()
        )
        .unwrap(),
        Ownership::Owned,
    );
    assert_eq!(
        windows_task::ownership(
            &runner,
            &other.instance,
            other.devshell_home_override.as_deref()
        )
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
        .replace(
            "<Command>conhost.exe</Command>",
            r"<Command>C:\devshell-worker.exe</Command>",
        )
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
    assert!(
        !legacy_xml.contains("--headless"),
        "legacy XML must omit --headless: {legacy_xml}"
    );
    let legacy_runner = MockRunner::new(move |program, args| match (program, args) {
        (
            "schtasks",
            [
                "/Query",
                "/TN",
                r"\PortableDevshell\Worker-mac-studio",
                "/XML",
                "/HRESULT",
            ],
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
