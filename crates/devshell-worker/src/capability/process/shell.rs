use std::collections::BTreeMap;
use std::ffi::OsString;
use std::path::PathBuf;
use std::process::Command;

use crate::tool::ToolError;

#[derive(Clone, Debug)]
pub struct ShellRuntime {
    pub executable: PathBuf,
    pub kind: String,
    pub version: String,
}

impl ShellRuntime {
    pub fn detect() -> Result<Self, ToolError> {
        detect_shell_runtime()
    }

    #[cfg(windows)]
    pub fn display_name(&self) -> &'static str {
        if self
            .executable
            .file_stem()
            .is_some_and(|name| name == "pwsh")
        {
            "PowerShell"
        } else if cfg!(windows) {
            "Windows PowerShell"
        } else {
            "Bash"
        }
    }
}

#[cfg(windows)]
pub fn powershell_command(command_text: &str) -> String {
    format!(
        "$__devshellUtf8 = [System.Text.UTF8Encoding]::new($false); [Console]::InputEncoding = $__devshellUtf8; [Console]::OutputEncoding = $__devshellUtf8; $OutputEncoding = $__devshellUtf8; {command_text}"
    )
}

#[cfg(unix)]
fn detect_shell_runtime() -> Result<ShellRuntime, ToolError> {
    let executable = PathBuf::from("/bin/bash");
    if !executable.is_file() {
        return Err(ToolError::new(
            "bash.shellUnavailable",
            "/bin/bash is unavailable",
        ));
    }
    let version = Command::new(&executable)
        .arg("--version")
        .output()
        .ok()
        .filter(|output| output.status.success())
        .and_then(|output| String::from_utf8(output.stdout).ok())
        .and_then(|output| output.lines().next().map(str::to_string))
        .unwrap_or_else(|| "unknown".to_string());
    Ok(ShellRuntime {
        executable,
        kind: "bash".to_string(),
        version,
    })
}

#[cfg(windows)]
fn detect_shell_runtime() -> Result<ShellRuntime, ToolError> {
    for executable in ["pwsh.exe", "powershell.exe"] {
        let version_command = powershell_command("$PSVersionTable.PSVersion.ToString()");
        let output = Command::new(executable)
            .args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"])
            .arg(&version_command)
            .output();
        let Ok(output) = output else {
            continue;
        };
        if !output.status.success() {
            continue;
        }
        let version = String::from_utf8_lossy(&output.stdout).trim().to_string();
        return Ok(ShellRuntime {
            executable: PathBuf::from(executable),
            kind: "powershell".to_string(),
            version: if version.is_empty() {
                "unknown".to_string()
            } else {
                version
            },
        });
    }
    Err(ToolError::new(
        "bash.shellUnavailable",
        "neither pwsh.exe nor powershell.exe is available",
    ))
}

const RESERVED_ENV: [&str; 5] = [
    crate::instance::runtime::INTERNAL_INSTANCE_ENV,
    crate::instance::runtime::INTERNAL_SECURITY_MODE_ENV,
    crate::capability::execution::CONFIG_ENV,
    "DEVSHELL_WORKER_INTERNAL_WORKSPACE",
    "DEVSHELL_WORKER_INTERNAL_PROCESS_HOST",
];

/// The managed command's executable, arguments and environment are prepared
/// once, independently of its pipe or PTY transport.
pub(super) struct ShellCommand {
    program: PathBuf,
    args: Vec<OsString>,
    env: BTreeMap<String, Option<String>>,
}

impl ShellCommand {
    pub fn prepare(
        shell: &ShellRuntime,
        command: &str,
        cwd: Option<&std::path::Path>,
        env: &BTreeMap<String, Option<String>>,
        execution: Option<&crate::capability::execution::ExecutionConfig>,
        tty: bool,
    ) -> Result<Self, ToolError> {
        let mut args = Vec::new();
        #[cfg(unix)]
        {
            args.extend(["--noprofile", "--norc", "-c"].map(OsString::from));
            args.push(command.into());
        }
        #[cfg(windows)]
        {
            args.extend(["-NoLogo", "-NoProfile"].map(OsString::from));
            if !tty {
                args.push("-NonInteractive".into());
            }
            args.push("-Command".into());
            args.push(powershell_command(command).into());
        }

        Self::prepare_program(shell.executable.clone(), args, cwd, env, execution, tty)
    }

    pub fn prepare_program(
        program: PathBuf,
        program_args: Vec<OsString>,
        cwd: Option<&std::path::Path>,
        env: &BTreeMap<String, Option<String>>,
        execution: Option<&crate::capability::execution::ExecutionConfig>,
        tty: bool,
    ) -> Result<Self, ToolError> {
        let sandbox = crate::capability::execution::process_sandbox(execution, cwd, Some(env))
            .map_err(|error| ToolError::new("execution.sandboxFailed", error))?;
        let mut args: Vec<OsString> = Vec::new();
        let program = if let Some((wrapper, wrapper_args)) = sandbox {
            #[cfg(windows)]
            {
                let _ = (wrapper, wrapper_args);
                return Err(ToolError::new(
                    "execution.sandboxFailed",
                    "OS-level process sandbox is unavailable on native Windows; use WSL2 with a Linux Worker for Landlock sandboxing",
                ));
            }
            #[cfg(unix)]
            {
                args.extend(wrapper_args.into_iter().map(OsString::from));
                args.push("--".into());
                args.push(program.as_os_str().to_owned());
                PathBuf::from(wrapper)
            }
        } else {
            program
        };
        args.extend(program_args);
        let mut env = env.clone();
        #[cfg(unix)]
        env.entry("BASH_ENV".to_string()).or_insert(None);
        if tty {
            let needs_default_term = match env.get("TERM") {
                None | Some(None) => true,
                Some(Some(value)) => {
                    let trimmed = value.trim();
                    trimmed.is_empty() || trimmed.eq_ignore_ascii_case("dumb")
                }
            };
            if needs_default_term {
                env.insert("TERM".to_string(), Some("xterm-256color".to_string()));
            }
            let needs_default_colorterm = match env.get("COLORTERM") {
                None | Some(None) => true,
                Some(Some(value)) => value.trim().is_empty(),
            };
            if needs_default_colorterm {
                env.insert("COLORTERM".to_string(), Some("truecolor".to_string()));
            }
        }
        Ok(Self { program, args, env })
    }

    pub fn std_command(&self) -> Command {
        let mut command = Command::new(&self.program);
        command.args(&self.args);
        for (key, value) in &self.env {
            match value {
                Some(value) => {
                    command.env(key, value);
                }
                None => {
                    command.env_remove(key);
                }
            }
        }
        for key in RESERVED_ENV {
            command.env_remove(key);
        }
        command
    }

    #[cfg(windows)]
    pub fn pty_command(&self) -> portable_pty::CommandBuilder {
        let mut command = portable_pty::CommandBuilder::new(&self.program);
        for arg in &self.args {
            command.arg(arg);
        }
        for (key, value) in &self.env {
            match value {
                Some(value) => command.env(key, value),
                None => command.env_remove(key),
            }
        }
        for key in RESERVED_ENV {
            command.env_remove(key);
        }
        command
    }
}

#[cfg(test)]
mod tests {
    use super::ShellCommand;
    use std::collections::BTreeMap;
    use std::path::PathBuf;

    #[test]
    fn tty_upgrades_missing_empty_or_dumb_term_to_xterm_256color() {
        for initial in [
            BTreeMap::new(),
            BTreeMap::from([("TERM".to_string(), None)]),
            BTreeMap::from([("TERM".to_string(), Some("".to_string()))]),
            BTreeMap::from([("TERM".to_string(), Some("dumb".to_string()))]),
            BTreeMap::from([("TERM".to_string(), Some("DUMB".to_string()))]),
        ] {
            let prepared =
                ShellCommand::prepare_program(PathBuf::from("/bin/sh"), Vec::new(), None, &initial, None, true)
                    .expect("prepare tty program");
            assert_eq!(
                prepared.env.get("TERM"),
                Some(&Some("xterm-256color".to_string()))
            );
            assert_eq!(
                prepared.env.get("COLORTERM"),
                Some(&Some("truecolor".to_string()))
            );
        }
    }

    #[test]
    fn tty_preserves_explicit_non_dumb_term_and_pipe_leaves_dumb_untouched() {
        let custom = BTreeMap::from([("TERM".to_string(), Some("vt100".to_string()))]);
        let prepared_tty =
            ShellCommand::prepare_program(PathBuf::from("/bin/sh"), Vec::new(), None, &custom, None, true)
                .expect("prepare tty program");
        assert_eq!(prepared_tty.env.get("TERM"), Some(&Some("vt100".to_string())));

        let dumb = BTreeMap::from([("TERM".to_string(), Some("dumb".to_string()))]);
        let prepared_pipe =
            ShellCommand::prepare_program(PathBuf::from("/bin/sh"), Vec::new(), None, &dumb, None, false)
                .expect("prepare pipe program");
        assert_eq!(prepared_pipe.env.get("TERM"), Some(&Some("dumb".to_string())));
    }
}
