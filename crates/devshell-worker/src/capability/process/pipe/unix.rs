use std::collections::BTreeMap;
use std::os::unix::process::CommandExt;
use std::process::{Child, Stdio};

use nix::unistd::{Pid, fchdir, setpgid};

use crate::capability::process::shell::{ShellCommand, ShellRuntime};
use crate::instance::sandbox::path::ResolvedPath;
use crate::tool::ToolError;

pub fn spawn_shell(
    shell: &ShellRuntime,
    command_text: &str,
    cwd: &ResolvedPath,
    workspace_root: Option<&std::path::Path>,
    private_tmp_parent: Option<&std::path::Path>,
    env: &BTreeMap<String, Option<String>>,
    execution: Option<&crate::capability::execution::ExecutionConfig>,
) -> Result<Child, ToolError> {
    let anchored_cwd = cwd
        .cloned_directory_file()
        .map_err(|error| ToolError::new("bash.invalidCwd", error.to_string()))?;
    let prepared = ShellCommand::prepare(
        shell,
        command_text,
        workspace_root,
        Some(cwd.canonical.as_path()),
        private_tmp_parent,
        env,
        execution,
        false,
    )?;
    let mut command = prepared.std_command();
    #[cfg(target_os = "linux")]
    let landlock = prepared.landlock;
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if anchored_cwd.is_none() {
        command.current_dir(cwd.access_path());
    }
    unsafe {
        command.pre_exec(move || {
            if let Some(directory) = &anchored_cwd {
                fchdir(directory).map_err(std::io::Error::other)?;
            }
            setpgid(Pid::from_raw(0), Pid::from_raw(0)).map_err(std::io::Error::other)?;
            #[cfg(target_os = "linux")]
            if let Some(rules) = &landlock {
                rules.apply_in_pre_exec()?;
            }
            Ok(())
        });
    }
    command.spawn().map_err(|error| {
        ToolError::new("bash.spawnFailed", format!("failed to spawn bash: {error}"))
    })
}

#[cfg(test)]
#[path = "unix_tests.rs"]
mod tests;
