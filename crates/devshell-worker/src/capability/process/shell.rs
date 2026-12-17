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
pub const POWERSHELL_UTF8_INIT: &str = "$__devshellUtf8 = [System.Text.UTF8Encoding]::new($false); [Console]::InputEncoding = $__devshellUtf8; [Console]::OutputEncoding = $__devshellUtf8; $OutputEncoding = $__devshellUtf8";

#[cfg(windows)]
pub fn powershell_command(command_text: &str) -> String {
    format!("{POWERSHELL_UTF8_INIT}; {command_text}")
}

#[cfg(unix)]
fn detect_shell_runtime() -> Result<ShellRuntime, ToolError> {
    let candidates = unix_shell_candidates();
    for (executable, kind) in candidates {
        if !executable.is_file() {
            continue;
        }
        let version = probe_unix_shell_version(&executable, kind);
        return Ok(ShellRuntime {
            executable,
            kind: kind.to_string(),
            version,
        });
    }
    Err(ToolError::new(
        "bash.shellUnavailable",
        if cfg!(target_os = "android") {
            "no supported shell (bash or /system/bin/sh) is available"
        } else {
            "/bin/bash is unavailable"
        },
    ))
}

#[cfg(unix)]
fn unix_shell_candidates() -> Vec<(PathBuf, &'static str)> {
    let mut candidates = Vec::new();
    #[cfg(target_os = "android")]
    {
        if let Some(prefix) = std::env::var_os("PREFIX") {
            let prefix_path = PathBuf::from(prefix);
            candidates.push((prefix_path.join("bin/bash"), "bash"));
        }
        if let Some(found) = find_executable_in_path("bash") {
            candidates.push((found, "bash"));
        }
        candidates.push((PathBuf::from("/bin/bash"), "bash"));
        if let Some(prefix) = std::env::var_os("PREFIX") {
            let prefix_path = PathBuf::from(prefix);
            candidates.push((prefix_path.join("bin/sh"), "sh"));
        }
        candidates.push((PathBuf::from("/system/bin/sh"), "sh"));
        candidates.push((PathBuf::from("/bin/sh"), "sh"));
    }
    #[cfg(not(target_os = "android"))]
    {
        candidates.push((PathBuf::from("/bin/bash"), "bash"));
        if let Some(found) = find_executable_in_path("bash")
            && found != std::path::Path::new("/bin/bash")
        {
            candidates.push((found, "bash"));
        }
    }
    candidates
}

#[cfg(unix)]
fn find_executable_in_path(name: &str) -> Option<PathBuf> {
    use std::os::unix::fs::PermissionsExt;

    let path_var = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(name);
        if let Ok(meta) = std::fs::metadata(&candidate)
            && meta.is_file()
            && (meta.permissions().mode() & 0o111 != 0)
        {
            return Some(candidate);
        }
    }
    None
}

#[cfg(unix)]
fn probe_unix_shell_version(executable: &PathBuf, kind: &str) -> String {
    if kind != "bash" {
        return "unknown".to_string();
    }
    Command::new(executable)
        .arg("--version")
        .output()
        .ok()
        .filter(|output| output.status.success())
        .and_then(|output| String::from_utf8(output.stdout).ok())
        .and_then(|output| output.lines().next().map(str::to_string))
        .unwrap_or_else(|| "unknown".to_string())
}

#[cfg(windows)]
fn detect_shell_runtime() -> Result<ShellRuntime, ToolError> {
    for executable in ["pwsh.exe", "powershell.exe"] {
        let version_command = powershell_command("$PSVersionTable.PSVersion.ToString()");
        let output = crate::daemon::process::platform::hidden_command(executable)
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

const RESERVED_ENV: [&str; 6] = [
    crate::instance::runtime::INTERNAL_INSTANCE_ENV,
    crate::instance::runtime::INTERNAL_SECURITY_MODE_ENV,
    crate::capability::execution::CONFIG_ENV,
    "DEVSHELL_WORKER_INTERNAL_WORKSPACE",
    "DEVSHELL_WORKER_INTERNAL_PROCESS_HOST",
    "PORTABLE_DEVSHELL_BUILTIN_EXTENSION_SOURCES",
];

/// The managed command's executable, arguments and environment are prepared
/// once, independently of its pipe or PTY transport.
pub(super) struct ShellCommand {
    program: PathBuf,
    args: Vec<OsString>,
    env: BTreeMap<String, Option<String>>,
    #[cfg(target_os = "linux")]
    pub(super) landlock: Option<crate::capability::sandbox::landlock::PreparedLandlock>,
}

impl ShellCommand {
    #[allow(clippy::too_many_arguments)]
    pub fn prepare(
        shell: &ShellRuntime,
        command: &str,
        workspace_root: Option<&std::path::Path>,
        cwd: Option<&std::path::Path>,
        private_tmp_parent: Option<&std::path::Path>,
        env: &BTreeMap<String, Option<String>>,
        execution: Option<&crate::capability::execution::ExecutionConfig>,
        tty: bool,
    ) -> Result<Self, ToolError> {
        let mut args = Vec::new();
        #[cfg(unix)]
        {
            if shell.kind == "bash" {
                args.extend(["--noprofile", "--norc", "-c"].map(OsString::from));
            } else {
                args.push("-c".into());
            }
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

        Self::prepare_program(
            shell.executable.clone(),
            args,
            workspace_root,
            cwd,
            private_tmp_parent,
            env,
            execution,
            tty,
        )
    }

    #[allow(clippy::too_many_arguments)]
    pub fn prepare_program(
        program: PathBuf,
        program_args: Vec<OsString>,
        workspace_root: Option<&std::path::Path>,
        cwd: Option<&std::path::Path>,
        private_tmp_parent: Option<&std::path::Path>,
        env: &BTreeMap<String, Option<String>>,
        execution: Option<&crate::capability::execution::ExecutionConfig>,
        tty: bool,
    ) -> Result<Self, ToolError> {
        let sandbox = crate::capability::execution::process_sandbox(
            execution,
            crate::capability::sandbox::SandboxContext {
                workspace_root,
                cwd,
                private_tmp_parent,
                env: Some(env),
            },
        )
        .map_err(|error| ToolError::new("execution.sandboxFailed", error))?;
        let mut args: Vec<OsString> = Vec::new();
        let mut sandbox_env_overrides: Vec<(String, String)> = Vec::new();
        #[cfg(target_os = "linux")]
        let mut landlock = None;
        let program = match sandbox {
            Some(crate::capability::sandbox::PreparedSandbox::Wrapper {
                executable,
                args: wrapper_args,
                env_overrides,
            }) => {
                #[cfg(windows)]
                {
                    let _ = (executable, wrapper_args, env_overrides);
                    return Err(ToolError::new(
                        "execution.sandboxFailed",
                        "OS-level process sandbox is unavailable on native Windows; use WSL2 with a Linux Worker for Landlock sandboxing",
                    ));
                }
                #[cfg(unix)]
                {
                    sandbox_env_overrides = env_overrides;
                    args.extend(wrapper_args.into_iter().map(OsString::from));
                    args.push("--".into());
                    args.push(program.as_os_str().to_owned());
                    PathBuf::from(executable)
                }
            }
            #[cfg(target_os = "linux")]
            Some(crate::capability::sandbox::PreparedSandbox::Landlock {
                rules,
                env_overrides,
            }) => {
                sandbox_env_overrides = env_overrides;
                landlock = Some(rules);
                program
            }
            None => program,
        };
        args.extend(program_args);
        let mut env = env.clone();
        for (key, value) in sandbox_env_overrides {
            env.insert(key, Some(value));
        }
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
        Ok(Self {
            program,
            args,
            env,
            #[cfg(target_os = "linux")]
            landlock,
        })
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
            let prepared = ShellCommand::prepare_program(
                PathBuf::from("/bin/sh"),
                Vec::new(),
                None,
                None,
                None,
                &initial,
                None,
                true,
            )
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
        let prepared_tty = ShellCommand::prepare_program(
            PathBuf::from("/bin/sh"),
            Vec::new(),
            None,
            None,
            None,
            &custom,
            None,
            true,
        )
        .expect("prepare tty program");
        assert_eq!(
            prepared_tty.env.get("TERM"),
            Some(&Some("vt100".to_string()))
        );

        let dumb = BTreeMap::from([("TERM".to_string(), Some("dumb".to_string()))]);
        let prepared_pipe = ShellCommand::prepare_program(
            PathBuf::from("/bin/sh"),
            Vec::new(),
            None,
            None,
            None,
            &dumb,
            None,
            false,
        )
        .expect("prepare pipe program");
        assert_eq!(
            prepared_pipe.env.get("TERM"),
            Some(&Some("dumb".to_string()))
        );
    }

    #[cfg(unix)]
    #[test]
    fn std_command_strips_control_builtin_extension_sources_env() {
        let prepared = ShellCommand::prepare_program(
            PathBuf::from("/bin/sh"),
            Vec::new(),
            None,
            None,
            None,
            &BTreeMap::from([(
                "PORTABLE_DEVSHELL_BUILTIN_EXTENSION_SOURCES".to_string(),
                Some("[]".to_string()),
            )]),
            None,
            false,
        )
        .expect("prepare shell program");
        let command = prepared.std_command();
        let removed = command
            .get_envs()
            .find(|(key, _)| *key == "PORTABLE_DEVSHELL_BUILTIN_EXTENSION_SOURCES");
        assert_eq!(
            removed,
            Some((
                std::ffi::OsStr::new("PORTABLE_DEVSHELL_BUILTIN_EXTENSION_SOURCES"),
                None
            ))
        );
    }

    #[cfg(unix)]
    #[test]
    fn posix_sh_uses_dash_c_while_bash_uses_noprofile_norc() {
        use super::ShellRuntime;
        use std::ffi::OsString;

        let bash = ShellRuntime {
            executable: PathBuf::from("/bin/bash"),
            kind: "bash".to_string(),
            version: "5.2".to_string(),
        };
        let prepared_bash =
            ShellCommand::prepare(&bash, "echo hi", None, None, None, &BTreeMap::new(), None, false)
                .expect("prepare bash");
        assert_eq!(
            prepared_bash.args,
            vec![
                OsString::from("--noprofile"),
                OsString::from("--norc"),
                OsString::from("-c"),
                OsString::from("echo hi"),
            ]
        );

        let sh = ShellRuntime {
            executable: PathBuf::from("/system/bin/sh"),
            kind: "sh".to_string(),
            version: "unknown".to_string(),
        };
        let prepared_sh =
            ShellCommand::prepare(&sh, "echo hi", None, None, None, &BTreeMap::new(), None, false)
                .expect("prepare sh");
        assert_eq!(
            prepared_sh.args,
            vec![OsString::from("-c"), OsString::from("echo hi")]
        );
    }
}
