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
