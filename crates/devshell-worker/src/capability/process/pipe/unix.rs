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
mod tests {
    use std::collections::BTreeMap;
    use std::fs;
    use std::os::unix::fs::symlink;

    use crate::capability::process::shell::ShellRuntime;
    use crate::instance::sandbox::path::{parse_requested_path, resolve_existing_target};

    use super::spawn_shell;

    #[test]
    fn spawned_shell_uses_the_anchored_directory_after_parent_swap() {
        let root = crate::testing::temp_dir();
        let outside = crate::testing::temp_dir();
        let workspace = root.path().join("workspace");
        fs::create_dir_all(workspace.join("safe")).unwrap();
        fs::write(workspace.join("safe/marker.txt"), "inside").unwrap();
        fs::write(outside.path().join("marker.txt"), "outside").unwrap();
        let requested = parse_requested_path("./safe").unwrap();
        let resolved = resolve_existing_target(&workspace, &requested).unwrap();

        fs::rename(workspace.join("safe"), workspace.join("safe-old")).unwrap();
        symlink(outside.path(), workspace.join("safe")).unwrap();

        let output = spawn_shell(
            &ShellRuntime::detect().unwrap(),
            "cat marker.txt",
            &resolved,
            Some(&workspace),
            None,
            &BTreeMap::new(),
            None,
        )
        .unwrap()
        .wait_with_output()
        .unwrap();
        assert!(output.status.success());
        assert_eq!(String::from_utf8(output.stdout).unwrap().trim(), "inside");
    }

    #[test]
    fn spawned_shell_cannot_inherit_worker_internal_environment() {
        let root = crate::testing::temp_dir();
        let workspace = root.path().join("workspace");
        fs::create_dir_all(&workspace).unwrap();
        let requested = parse_requested_path("./").unwrap();
        let resolved = resolve_existing_target(&workspace, &requested).unwrap();
        let mut env = BTreeMap::new();
        env.insert(
            crate::instance::runtime::INTERNAL_INSTANCE_ENV.to_string(),
            Some("aromatic-pc".to_string()),
        );
        env.insert(
            crate::instance::runtime::INTERNAL_SECURITY_MODE_ENV.to_string(),
            Some("disabled".to_string()),
        );
        env.insert(
            "DEVSHELL_WORKER_INTERNAL_WORKSPACE".to_string(),
            Some("workspace".to_string()),
        );

        let output = spawn_shell(
            &ShellRuntime::detect().unwrap(),
            "printf '%s' \"${DEVSHELL_WORKER_INTERNAL_INSTANCE-}${DEVSHELL_WORKER_INTERNAL_SECURITY_MODE-}${DEVSHELL_WORKER_INTERNAL_WORKSPACE-}\"",
            &resolved,
            Some(&workspace),
            None,
            &env,
            None,
        )
        .unwrap()
        .wait_with_output()
        .unwrap();

        assert!(output.status.success());
        assert!(output.stdout.is_empty());
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn spawned_shell_enforces_landlock_on_workspace_root_even_from_subdirectory_cwd() {
        if crate::capability::sandbox::landlock::probe_landlock_abi().is_err() {
            return;
        }
        let root = crate::testing::temp_dir();
        let outside = crate::testing::temp_dir();
        let workspace = root.path().join("workspace");
        let subdir = workspace.join("packages/sub");
        let tmp_parent = root.path().join("runtime");
        fs::create_dir_all(&subdir).unwrap();
        fs::create_dir_all(&tmp_parent).unwrap();
        fs::write(workspace.join("root-file.txt"), "root-ok").unwrap();
        fs::write(outside.path().join("secret.txt"), "outside-secret").unwrap();

        let requested = parse_requested_path("./packages/sub").unwrap();
        let resolved = resolve_existing_target(&workspace, &requested).unwrap();
        let execution: crate::capability::execution::ExecutionConfig =
            serde_json::from_value(serde_json::json!({
                "sandbox": {
                    "name": "landlock",
                    "content": { "profile": "workspace-write" }
                }
            }))
            .unwrap();
        let script = format!(
            "cat ../../root-file.txt && echo ok > ../../written.txt && echo tmpok > \"$TMPDIR/t.txt\" && (! echo bad > '{}/escape.txt' 2>/dev/null) && (! cat '{}/secret.txt' 2>/dev/null) && echo SANDBOX_OK",
            outside.path().display(),
            outside.path().display(),
        );
        let output = spawn_shell(
            &ShellRuntime::detect().unwrap(),
            &script,
            &resolved,
            Some(&workspace),
            Some(&tmp_parent),
            &BTreeMap::new(),
            Some(&execution),
        )
        .unwrap()
        .wait_with_output()
        .unwrap();
        assert!(
            output.status.success(),
            "stderr: {}",
            String::from_utf8_lossy(&output.stderr)
        );
        let stdout = String::from_utf8_lossy(&output.stdout);
        assert!(stdout.contains("root-ok"));
        assert!(stdout.contains("SANDBOX_OK"));
        assert_eq!(
            fs::read_to_string(workspace.join("written.txt"))
                .unwrap()
                .trim(),
            "ok"
        );
    }
}
