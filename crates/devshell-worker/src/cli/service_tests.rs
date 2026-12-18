use clap::Parser;

use super::{ServiceArgs, ServiceCommand};

#[derive(Parser)]
struct Wrapper {
    #[command(flatten)]
    args: ServiceArgs,
}

#[test]
fn parses_service_install_uninstall_and_status() {
    let install = Wrapper::try_parse_from(["service", "install", "--instance", "dev"]).unwrap();
    assert!(!install.args.json);
    assert!(matches!(install.args.command, ServiceCommand::Install(_)));

    let status_json =
        Wrapper::try_parse_from(["service", "status", "--instance", "dev", "--json"]).unwrap();
    assert!(status_json.args.json);
    assert!(matches!(
        status_json.args.command,
        ServiceCommand::Status(_)
    ));

    let start = Wrapper::try_parse_from(["service", "start", "--instance", "dev"]).unwrap();
    assert!(matches!(start.args.command, ServiceCommand::Start(_)));
    let stop = Wrapper::try_parse_from(["service", "stop", "--instance", "dev"]).unwrap();
    assert!(matches!(stop.args.command, ServiceCommand::Stop(_)));

    let uninstall = Wrapper::try_parse_from(["service", "uninstall", "--instance", "dev"]).unwrap();
    assert!(matches!(
        uninstall.args.command,
        ServiceCommand::Uninstall(_)
    ));

    let status = Wrapper::try_parse_from(["service", "status", "--instance", "dev"]).unwrap();
    assert!(matches!(status.args.command, ServiceCommand::Status(_)));
}

#[test]
fn formats_human_readable_service_summary() {
    let instance = crate::instance::InstanceName::parse("dev-pc").unwrap();
    let status = crate::host::lifecycle::service::ServiceStatus {
        manager: "systemd-user",
        supported: true,
        installed: true,
        enabled: true,
        active: true,
        service_name: "devshell-worker-dev-pc.service".to_string(),
        definition_path: Some(
            "/home/u/.config/systemd/user/devshell-worker-dev-pc.service".to_string(),
        ),
        linger: Some(false),
        warning: Some("user lingering is disabled".to_string()),
        next_step: Some("loginctl enable-linger".to_string()),
    };
    let text = super::format_human_response("Installed", &instance, &status);
    assert!(text.contains("Service Installed: devshell-worker-dev-pc.service (dev-pc)"));
    assert!(text.contains("manager: systemd-user | state: active | enabled: yes"));
    assert!(text.contains("warning: user lingering is disabled"));
    assert!(text.contains("next step: loginctl enable-linger"));
}
