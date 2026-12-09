use clap::{Args, Subcommand};
use serde::Serialize;

use crate::cli::InstanceArgs;
use crate::host::lifecycle::service::{self, ServiceStatus};
use crate::instance::InstanceName;

#[derive(Args, Debug)]
pub struct ServiceArgs {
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
    match args.command {
        ServiceCommand::Install(instance_args) => {
            let instance = InstanceName::parse(&instance_args.instance)?;
            let status = service::install_service(&instance)?;
            if let Some(warning) = &status.warning {
                eprintln!("warning: {warning}");
            }
            if let Some(next_step) = &status.next_step {
                eprintln!("next step: {next_step}");
            }
            serialize_response(true, &instance, status)
        }
        ServiceCommand::Start(instance_args) => {
            let instance = InstanceName::parse(&instance_args.instance)?;
            serialize_response(true, &instance, service::start_service(&instance)?)
        }
        ServiceCommand::Stop(instance_args) => {
            let instance = InstanceName::parse(&instance_args.instance)?;
            serialize_response(true, &instance, service::stop_service(&instance)?)
        }
        ServiceCommand::Uninstall(instance_args) => {
            let instance = InstanceName::parse(&instance_args.instance)?;
            let status = service::uninstall_service(&instance)?;
            serialize_response(true, &instance, status)
        }
        ServiceCommand::Status(instance_args) => {
            let instance = InstanceName::parse(&instance_args.instance)?;
            let status = service::service_status(&instance)?;
            serialize_response(true, &instance, status)
        }
    }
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
        assert!(matches!(install.args.command, ServiceCommand::Install(_)));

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
}
