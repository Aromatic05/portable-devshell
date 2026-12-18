pub mod enroll;
pub mod instance;
pub mod service;
mod terminal;

use clap::{Args, Parser, Subcommand};

#[derive(Parser, Debug)]
#[command(name = "devshell-worker", version = env!("CARGO_PKG_VERSION"))]
struct Cli {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand, Debug)]
enum Command {
    Enroll(EnrollArgs),
    Start(InstanceArgs),
    Stop(InstanceArgs),
    Status(InstanceArgs),
    #[cfg(target_os = "linux")]
    #[command(name = "_android-arch", hide = true)]
    AndroidArch {
        #[arg(long)]
        instance: Option<String>,
        #[arg(long, requires = "instance")]
        start: bool,
    },
    Logs(InstanceArgs),
    Transport(InstanceArgs),
    Retire(InstanceArgs),
    Gc(GcArgs),
    /// Manage the native OS user service for an instance (systemd --user, LaunchAgent, Scheduled Task).
    Service(service::ServiceArgs),
    Terminal(terminal::TerminalArgs),
    /// Probe OS-level process sandbox capabilities on this host.
    #[command(name = "probe-sandbox")]
    ProbeSandbox,
    #[command(name = "_process-host", hide = true)]
    ProcessHost(InstanceArgs),
    #[command(name = "_upgrade-restart", hide = true)]
    UpgradeRestart(UpgradeRestartArgs),
    #[command(name = "_service-run", hide = true)]
    ServiceRun(ServiceRunArgs),
    #[command(name = "_webrtc-bridge", hide = true)]
    WebRtcBridge,
}

#[derive(Args, Debug)]
pub struct InstanceArgs {
    #[arg(long)]
    pub instance: String,
}

#[derive(Args, Debug)]
pub struct EnrollArgs {
    #[arg(long)]
    pub controller: String,
    #[arg(long)]
    pub device_code: Option<String>,
    #[arg(long)]
    pub invite: Option<String>,
    #[arg(long)]
    pub instance: Option<String>,
    #[arg(long)]
    pub proxy: Option<String>,
    /// Allow replacing a running Worker, terminating its managed processes.
    #[arg(long)]
    pub replace_running: bool,
    /// Skip installing the native OS user service (auto-start on boot/login).
    #[arg(long)]
    pub no_service: bool,
    #[arg(long, hide = true, conflicts_with = "replace_running")]
    pub enroll_only: bool,
}

#[derive(Args, Debug)]
pub struct GcArgs {
    #[arg(long, default_value_t = false)]
    pub dry_run: bool,
}

#[derive(Args, Debug)]
pub struct UpgradeRestartArgs {
    #[arg(long)]
    pub instance: String,
    #[arg(long)]
    pub expected_pid: u32,
    #[arg(long)]
    pub expected_generation: u64,
}

#[derive(Args, Debug)]
pub struct ServiceRunArgs {
    #[arg(long)]
    pub instance: String,
    #[arg(long)]
    pub home: Option<String>,
}

pub fn run() -> Result<String, String> {
    let cli = Cli::parse();
    match cli.command {
        Command::Enroll(args) => enroll::run(args),
        Command::Start(args) => instance::lifecycle::start::run(args),
        Command::Stop(args) => instance::lifecycle::stop::run(args),
        Command::Status(args) => instance::observe::status::run(args),
        #[cfg(target_os = "linux")]
        Command::AndroidArch { instance, start } => {
            crate::host::lifecycle::android::run(instance, start)
        }
        Command::Logs(args) => instance::observe::logs::run(args),
        Command::Transport(args) => crate::transport::run(&args.instance),
        Command::Retire(args) => instance::maintain::retire::run(args),
        Command::Gc(args) => instance::maintain::gc::run(args),
        Command::Service(args) => service::run(args),
        Command::Terminal(args) => terminal::run(args),
        Command::ProbeSandbox => {
            let report = crate::capability::sandbox::probe::probe_sandbox();
            serde_json::to_string_pretty(&report)
                .map_err(|error| format!("failed to serialize sandbox probe report: {error}"))
        }
        Command::ProcessHost(args) => {
            let instance = crate::instance::InstanceName::parse(&args.instance)?;
            let preferred = crate::instance::storage::InstancePaths::resolve(&instance)
                .ok()
                .map(|paths| paths.instance_root);
            let _ = crate::host::home::set_stable_working_directory(preferred.as_deref());
            crate::capability::process::host::serve(&instance)?;
            Ok(String::new())
        }
        Command::UpgradeRestart(args) => crate::host::lifecycle::update::restart(crate::host::lifecycle::update::UpgradeRestartOptions { instance: args.instance, expected_pid: args.expected_pid, expected_generation: args.expected_generation }),
        Command::ServiceRun(args) => {
            crate::host::lifecycle::service::supervisor::run(&args.instance, args.home.as_deref())
        }
        Command::WebRtcBridge => crate::transport::webrtc_bridge::run_stdio(),
    }
}

#[cfg(test)]
mod tests {
    use clap::Parser;

    use super::{Cli, Command};

    #[test]
    fn probe_sandbox_subcommand_parses() {
        let cli = Cli::try_parse_from(["devshell-worker", "probe-sandbox"]).unwrap();
        assert!(matches!(cli.command, Command::ProbeSandbox));
    }

    #[test]
    fn enroll_accepts_an_explicit_reverse_proxy() {
        let cli = Cli::try_parse_from([
            "devshell-worker",
            "enroll",
            "--controller",
            "https://controller.example",
            "--device-code",
            "device-code",
            "--proxy",
            "socks5h://127.0.0.1:1080",
        ])
        .unwrap();
        let Command::Enroll(args) = cli.command else {
            panic!("expected enroll command");
        };
        assert_eq!(args.proxy.as_deref(), Some("socks5h://127.0.0.1:1080"));
        assert!(!args.replace_running);
    }

    #[test]
    fn enroll_accepts_explicit_running_worker_replacement() {
        let cli = Cli::try_parse_from([
            "devshell-worker",
            "enroll",
            "--controller",
            "https://controller.example",
            "--device-code",
            "fixture",
            "--replace-running",
        ])
        .unwrap();
        let Command::Enroll(args) = cli.command else {
            panic!("expected enroll");
        };
        assert!(args.replace_running);
        assert!(!args.no_service);
    }

    #[test]
    fn enroll_accepts_no_service_flag_and_service_subcommand_parses() {
        let cli = Cli::try_parse_from([
            "devshell-worker",
            "enroll",
            "--controller",
            "https://controller.example",
            "--invite",
            "inv-123",
            "--no-service",
        ])
        .unwrap();
        let Command::Enroll(args) = cli.command else {
            panic!("expected enroll");
        };
        assert!(args.no_service);

        let svc = Cli::try_parse_from([
            "devshell-worker",
            "service",
            "status",
            "--instance",
            "dev",
        ])
        .unwrap();
        assert!(matches!(svc.command, Command::Service(_)));
    }
}
