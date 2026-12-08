mod attach;
mod create;
mod discover;
mod format;

use std::io::{self, IsTerminal};
use std::path::PathBuf;
use std::time::{Duration, Instant};

use clap::{Args, Subcommand};
use serde::Deserialize;
use serde_json::{Value, json};

use create::{CreateOptions, run_create};
use discover::{
    discover_filtered, list_descriptors, list_raw, resolve_resource, resolve_sole_running_pty,
};
use format::{display_label, format_table};

const RPC_TIMEOUT: Duration = Duration::from_secs(10);
const CLOSE_WAIT_TIMEOUT: Duration = Duration::from_secs(1);

#[derive(Args, Debug)]
pub struct TerminalArgs {
    #[command(subcommand)]
    command: Command,
}

#[derive(Subcommand, Debug)]
enum Command {
    /// List process tasks and persistent terminals on this machine.
    List {
        /// Filter to a single instance name.
        #[arg(long)]
        instance: Option<String>,
        /// Include completed (non-running, non-persistent) tasks in table output.
        #[arg(long)]
        all: bool,
        /// Force JSON output.
        #[arg(long, conflicts_with = "table")]
        json: bool,
        /// Force human-readable table output even when stdout is not a TTY.
        #[arg(long, conflicts_with = "json")]
        table: bool,
    },
    /// Create a persistent interactive terminal and attach with exclusive control.
    /// Detach (Ctrl-]) or release control (Ctrl-] t) to hand it off to models.
    Create {
        /// Target instance name (auto-selected when only one running instance exists).
        #[arg(long)]
        instance: Option<String>,
        /// Workspace path to bind so models in that workspace see this terminal (defaults to cwd).
        #[arg(long, conflicts_with = "stateless")]
        workspace: Option<PathBuf>,
        /// Bind to the instance's stateless scope instead of a workspace.
        #[arg(long, conflicts_with = "workspace")]
        stateless: bool,
        /// Optional human-readable name (1-64 ASCII alphanumeric or ._-).
        #[arg(long)]
        name: Option<String>,
        /// Initial working directory (defaults to workspace or current directory).
        #[arg(long)]
        cwd: Option<PathBuf>,
        /// Optional shell executable (defaults to user login shell).
        #[arg(long)]
        shell: Option<String>,
        /// Initial terminal columns (defaults to local terminal width or 120).
        #[arg(long)]
        cols: Option<u16>,
        /// Initial terminal rows (defaults to local terminal height or 36).
        #[arg(long)]
        rows: Option<u16>,
        /// Create without attaching interactively.
        #[arg(short, long)]
        detach: bool,
        /// Force JSON output when used with --detach.
        #[arg(long)]
        json: bool,
    },
    /// Attach to a task or terminal by ID, short ID prefix, or name.
    /// Omit TARGET when only one running PTY exists. Ctrl-] detaches; Ctrl-] t toggles takeover.
    Attach {
        /// Process ID, unique ID prefix, or terminal name.
        target: Option<String>,
        /// Filter target lookup to a single instance.
        #[arg(long)]
        instance: Option<String>,
        /// Request exclusive input control on attach (can also be toggled live with Ctrl-] t).
        #[arg(long)]
        takeover: bool,
    },
    /// Inspect the current visible PTY screen without entering attach mode.
    Inspect {
        /// Process ID, unique ID prefix, or terminal name.
        target: String,
        /// Filter target lookup to a single instance.
        #[arg(long)]
        instance: Option<String>,
        /// Force JSON output.
        #[arg(long)]
        json: bool,
    },
    /// Request termination of a task or persistent terminal.
    Close {
        /// Process ID, unique ID prefix, or terminal name.
        target: String,
        /// Filter target lookup to a single instance.
        #[arg(long)]
        instance: Option<String>,
        /// Force JSON output.
        #[arg(long)]
        json: bool,
    },
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProcessExit {
    #[serde(default)]
    exit_code: Option<i64>,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProcessDescriptor {
    #[serde(default)]
    id: String,
    #[serde(default)]
    instance: Option<String>,
    #[serde(default)]
    name: Option<String>,
    #[serde(default)]
    state: Option<String>,
    #[serde(default)]
    persistent: bool,
    #[serde(default)]
    tty: bool,
    #[serde(default)]
    pty: bool,
    #[serde(default)]
    human_control: bool,
    #[serde(default)]
    workspace: Option<String>,
    #[serde(default)]
    command: Option<String>,
    #[serde(default)]
    created_at_ms: Option<u64>,
    #[serde(default)]
    latest_seq: Option<u64>,
    #[serde(default)]
    exit: Option<ProcessExit>,
}

impl ProcessDescriptor {
    fn is_running(&self) -> bool {
        self.state.as_deref() == Some("running")
    }

    fn is_tty(&self) -> bool {
        self.tty || self.pty
    }

    fn state_str(&self) -> &str {
        self.state.as_deref().unwrap_or("unknown")
    }
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct InspectSnapshot {
    #[serde(default)]
    seq: Value,
    #[serde(default)]
    cols: Value,
    #[serde(default)]
    rows: Value,
    #[serde(default)]
    cursor_row: Value,
    #[serde(default)]
    cursor_col: Value,
    #[serde(default)]
    alternate_screen: Value,
    #[serde(default)]
    text: String,
}

#[derive(Debug, Deserialize)]
struct ReadPage {
    process: ProcessDescriptor,
}

pub fn run(args: TerminalArgs) -> Result<String, String> {
    match args.command {
        Command::List {
            instance,
            all,
            json,
            table,
        } => run_list(instance.as_deref(), all, json, table),
        Command::Create {
            instance,
            workspace,
            stateless,
            name,
            cwd,
            shell,
            cols,
            rows,
            detach,
            json,
        } => run_create(CreateOptions {
            instance,
            workspace,
            stateless,
            name,
            cwd,
            shell,
            cols,
            rows,
            detach,
            json,
        }),
        Command::Attach {
            target,
            instance,
            takeover,
        } => run_attach(target.as_deref(), instance.as_deref(), takeover),
        Command::Inspect {
            target,
            instance,
            json,
        } => run_inspect(&target, instance.as_deref(), json),
        Command::Close {
            target,
            instance,
            json,
        } => run_close(&target, instance.as_deref(), json),
    }
}

fn run_list(
    instance_filter: Option<&str>,
    all: bool,
    force_json: bool,
    force_table: bool,
) -> Result<String, String> {
    let clients = discover_filtered(instance_filter)?;
    let use_table = force_table || (!force_json && io::stdout().is_terminal());
    if !use_table {
        let mut resources = Vec::new();
        for client in clients {
            for mut resource in list_raw(&client)? {
                if let Value::Object(map) = &mut resource {
                    map.insert("instance".into(), Value::String(client.instance().into()));
                }
                resources.push(resource);
            }
        }
        return serde_json::to_string_pretty(&resources).map_err(|error| error.to_string());
    }
    let mut resources = Vec::new();
    for client in clients {
        resources.extend(list_descriptors(&client)?);
    }
    Ok(format_table(&resources, all))
}

fn run_attach(
    target: Option<&str>,
    instance_filter: Option<&str>,
    takeover: bool,
) -> Result<String, String> {
    let found = match target {
        Some(query) => resolve_resource(query, instance_filter)?,
        None => resolve_sole_running_pty(instance_filter)?,
    };
    if found.descriptor.id.is_empty() {
        return Err("resource descriptor missing id".to_string());
    }
    let label = display_label(&found.descriptor);
    let tty = found.descriptor.is_tty();
    attach::run(found.client, &found.descriptor.id, &label, tty, takeover)?;
    Ok(String::new())
}

fn run_inspect(
    target: &str,
    instance_filter: Option<&str>,
    force_json: bool,
) -> Result<String, String> {
    let found = resolve_resource(target, instance_filter)?;
    if found.descriptor.id.is_empty() {
        return Err("resource descriptor missing id".to_string());
    }
    let snapshot_value = found.client.call(
        "process.v1.inspect",
        json!({ "id": found.descriptor.id }),
        RPC_TIMEOUT,
    )?;
    let snapshot: InspectSnapshot =
        serde_json::from_value(snapshot_value).map_err(|error| error.to_string())?;
    if force_json || !io::stdout().is_terminal() {
        return serde_json::to_string_pretty(&json!({
            "instance": found.client.instance(),
            "task": found.descriptor.id,
            "name": found.descriptor.name,
            "state": found.descriptor.state,
            "humanControl": found.descriptor.human_control,
            "seq": snapshot.seq,
            "cols": snapshot.cols,
            "rows": snapshot.rows,
            "cursorRow": snapshot.cursor_row,
            "cursorCol": snapshot.cursor_col,
            "alternateScreen": snapshot.alternate_screen,
            "text": snapshot.text,
        }))
        .map_err(|error| error.to_string());
    }
    Ok(snapshot.text)
}

fn run_close(
    target: &str,
    instance_filter: Option<&str>,
    force_json: bool,
) -> Result<String, String> {
    let found = resolve_resource(target, instance_filter)?;
    if found.descriptor.id.is_empty() {
        return Err("resource descriptor missing id".to_string());
    }
    let id = found.descriptor.id.clone();
    let label = display_label(&found.descriptor);
    found
        .client
        .call("process.v1.kill", json!({ "id": id }), RPC_TIMEOUT)?;
    let mut descriptor = found.descriptor;
    let deadline = Instant::now() + CLOSE_WAIT_TIMEOUT;
    let mut seq = descriptor.latest_seq.unwrap_or(0);
    while descriptor.is_running() && Instant::now() < deadline {
        let remaining = deadline
            .saturating_duration_since(Instant::now())
            .as_millis() as u64;
        if remaining == 0 {
            break;
        }
        let page_value = found.client.call(
            "process.v1.read",
            json!({ "id": id, "fromSeq": seq, "waitMs": remaining.min(100) }),
            RPC_TIMEOUT,
        )?;
        let page: ReadPage =
            serde_json::from_value(page_value).map_err(|error| error.to_string())?;
        descriptor = page.process;
        seq = descriptor.latest_seq.unwrap_or(seq);
    }
    let state = descriptor.state_str().to_string();
    if force_json || !io::stdout().is_terminal() {
        return serde_json::to_string_pretty(&json!({
            "instance": found.client.instance(),
            "taskId": id,
            "killRequested": true,
            "state": state,
        }))
        .map_err(|error| error.to_string());
    }
    if state == "running" {
        Ok(format!(
            "Termination requested for {label} ({id}); state is still running — check with `devshell-worker terminal list`"
        ))
    } else {
        Ok(format!("Closed {label} ({id}; state: {state})"))
    }
}

#[cfg(test)]
mod tests {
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
}
