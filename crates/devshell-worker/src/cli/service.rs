use clap::{Args, Subcommand};
use serde::Serialize;

use crate::cli::InstanceArgs;
use crate::host::lifecycle::service::{self, ServiceStatus};
use crate::instance::InstanceName;

#[derive(Args, Debug)]
pub struct ServiceArgs {
    /// Emit machine-readable JSON instead of human-readable status text.
    #[arg(long, global = true)]
    json: bool,
    #[command(subcommand)]
    command: ServiceCommand,
}

#[derive(Subcommand, Debug)]
enum ServiceCommand {
    /// Install and enable the native OS user service for an instance.
    Install(InstanceArgs),
    /// Start the installed native user service without reinstalling it.
    Start(InstanceArgs),
    /// Stop the native user service and its Worker, preserving registration.
    Stop(InstanceArgs),
    /// Disable and remove the native OS user service for an instance.
    Uninstall(InstanceArgs),
    /// Inspect the native OS user service status for an instance.
    Status(InstanceArgs),
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ServiceResponse {
    ok: bool,
    instance: String,
    #[serde(flatten)]
    status: ServiceStatus,
}

pub fn run(args: ServiceArgs) -> Result<String, String> {
    let json = args.json;
    match args.command {
        ServiceCommand::Install(instance_args) => {
            let instance = InstanceName::parse(&instance_args.instance)?;
            let status = service::install_service(&instance)?;
            if json {
                if let Some(warning) = &status.warning {
                    eprintln!("warning: {warning}");
                }
                if let Some(next_step) = &status.next_step {
                    eprintln!("next step: {next_step}");
                }
                serialize_response(true, &instance, status)
            } else {
                Ok(format_human_response("Installed", &instance, &status))
            }
        }
        ServiceCommand::Start(instance_args) => {
            let instance = InstanceName::parse(&instance_args.instance)?;
            let status = service::start_service(&instance)?;
            format_response(json, "Started", &instance, status)
        }
        ServiceCommand::Stop(instance_args) => {
            let instance = InstanceName::parse(&instance_args.instance)?;
            let status = service::stop_service(&instance)?;
            format_response(json, "Stopped", &instance, status)
        }
        ServiceCommand::Uninstall(instance_args) => {
            let instance = InstanceName::parse(&instance_args.instance)?;
            let status = service::uninstall_service(&instance)?;
            format_response(json, "Uninstalled", &instance, status)
        }
        ServiceCommand::Status(instance_args) => {
            let instance = InstanceName::parse(&instance_args.instance)?;
            let status = service::service_status(&instance)?;
            format_response(json, "Status", &instance, status)
        }
    }
}

fn format_response(
    json: bool,
    action: &str,
    instance: &InstanceName,
    status: ServiceStatus,
) -> Result<String, String> {
    if json {
        serialize_response(true, instance, status)
    } else {
        Ok(format_human_response(action, instance, &status))
    }
}

fn format_human_response(action: &str, instance: &InstanceName, status: &ServiceStatus) -> String {
    let state = if !status.supported {
        "unsupported"
    } else if status.active {
        "active"
    } else if status.installed {
        "installed (inactive)"
    } else {
        "not installed"
    };
    let mut lines = vec![
        format!("Service {action}: {} ({})", status.service_name, instance.as_str()),
        format!(
            "  manager: {} | state: {} | enabled: {}",
            status.manager,
            state,
            if status.enabled { "yes" } else { "no" }
        ),
    ];
    if let Some(path) = &status.definition_path {
        lines.push(format!("  definition: {path}"));
    }
    if let Some(linger) = status.linger {
        lines.push(format!(
            "  linger: {}",
            if linger { "enabled" } else { "disabled" }
        ));
    }
    if let Some(warning) = &status.warning {
        lines.push(format!("  warning: {warning}"));
    }
    if let Some(next_step) = &status.next_step {
        lines.push(format!("  next step: {next_step}"));
    }
    lines.join("\n")
}

fn serialize_response(
    ok: bool,
    instance: &InstanceName,
    status: ServiceStatus,
) -> Result<String, String> {
    serde_json::to_string_pretty(&ServiceResponse {
        ok,
        instance: instance.as_str().to_string(),
        status,
    })
    .map_err(|error| error.to_string())
}

#[cfg(test)]
mod tests {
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
        assert!(matches!(status_json.args.command, ServiceCommand::Status(_)));

        let start = Wrapper::try_parse_from(["service", "start", "--instance", "dev"]).unwrap();
        assert!(matches!(start.args.command, ServiceCommand::Start(_)));
        let stop = Wrapper::try_parse_from(["service", "stop", "--instance", "dev"]).unwrap();
        assert!(matches!(stop.args.command, ServiceCommand::Stop(_)));

        let uninstall =
            Wrapper::try_parse_from(["service", "uninstall", "--instance", "dev"]).unwrap();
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
            definition_path: Some("/home/u/.config/systemd/user/devshell-worker-dev-pc.service".to_string()),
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
}
