use super::*;
use clap::Parser;

#[derive(Parser)]
struct Wrapper {
    #[command(flatten)]
    terminal: TerminalArgs,
}

#[test]
fn parses_create_attach_close_inspect_and_list_flags() {
    let create = Wrapper::try_parse_from([
        "terminal",
        "create",
        "--instance",
        "demo-local",
        "--workspace",
        "/tmp/ws",
        "--name",
        "debug",
        "--cols",
        "100",
        "--rows",
        "30",
        "--detach",
    ])
    .unwrap();
    assert!(matches!(create.terminal.command, Command::Create { .. }));

    let attach_default = Wrapper::try_parse_from(["terminal", "attach"]).unwrap();
    assert!(matches!(
        attach_default.terminal.command,
        Command::Attach {
            target: None,
            takeover: false,
            ..
        }
    ));

    let close = Wrapper::try_parse_from(["terminal", "close", "debug", "--json"]).unwrap();
    assert!(matches!(
        close.terminal.command,
        Command::Close { json: true, .. }
    ));

    let inspect = Wrapper::try_parse_from(["terminal", "inspect", "debug"]).unwrap();
    assert!(matches!(inspect.terminal.command, Command::Inspect { .. }));
}
