#![cfg_attr(target_os = "android", allow(dead_code))]

pub mod landlock;
pub mod probe;
pub mod seatbelt;

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize, Eq, PartialEq)]
#[serde(rename_all = "kebab-case")]
pub enum SandboxProfile {
    #[default]
    WorkspaceWrite,
    ReadOnly,
    Strict,
}

#[derive(Clone, Debug, Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DeclarativeSandboxConfig {
    #[serde(default)]
    pub profile: SandboxProfile,
    #[serde(default)]
    pub allow_read: Vec<String>,
    #[serde(default)]
    pub allow_write: Vec<String>,
    #[serde(default)]
    pub restrict_network: Option<bool>,
    #[serde(default)]
    pub allow_tcp_connect: Vec<u16>,
    #[serde(default = "default_fail_closed")]
    pub fail_closed: bool,
}

fn default_fail_closed() -> bool {
    true
}

#[derive(Clone, Debug, Deserialize, Serialize, Eq, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ResolvedSandboxPolicy {
    pub profile: SandboxProfile,
    pub read_paths: Vec<String>,
    pub write_paths: Vec<String>,
    pub unix_socket_paths: Vec<String>,
    pub restrict_network: bool,
    pub allow_tcp_connect: Vec<u16>,
    pub fail_closed: bool,
}

#[derive(Clone, Debug)]
pub enum PreparedSandbox {
    Wrapper {
        executable: String,
        args: Vec<String>,
        env_overrides: Vec<(String, String)>,
    },
    #[cfg(target_os = "linux")]
    Landlock {
        rules: landlock::PreparedLandlock,
        env_overrides: Vec<(String, String)>,
    },
}

#[derive(Clone, Copy, Debug, Default)]
pub struct SandboxContext<'a> {
    /// Bound workspace root (preferred over per-command `cwd`).
    pub workspace_root: Option<&'a Path>,
    /// Fallback current working directory when no explicit workspace root is bound.
    pub cwd: Option<&'a Path>,
    /// Private instance-scoped directory where a `0700` sandbox `TMPDIR` can be created.
    pub private_tmp_parent: Option<&'a Path>,
    pub env: Option<&'a BTreeMap<String, Option<String>>>,
}

impl SandboxContext<'_> {
    pub fn effective_workspace(&self) -> Option<&Path> {
        self.workspace_root.or(self.cwd)
    }
}

impl ResolvedSandboxPolicy {
    pub fn from_config(
        config: &DeclarativeSandboxConfig,
        ctx: SandboxContext<'_>,
        private_tmp_dir: Option<&Path>,
    ) -> Result<Self, String> {
        let workspace_path = ctx.effective_workspace();
        let workspace = workspace_path.map(|p| p.to_string_lossy().into_owned());
        let home = ctx
            .env
            .and_then(|e| e.get("HOME").and_then(|v| v.clone()))
            .or_else(|| std::env::var("HOME").ok());

        let mut read_set = BTreeSet::new();
        let mut write_set = BTreeSet::new();
        let mut unix_socket_set = BTreeSet::new();

        // System runtime paths required for shells and standard tooling.
        for path in default_system_read_paths() {
            read_set.insert((*path).to_string());
        }

        // Device nodes needed by shells, pipes, and PTYs.
        for dev in default_device_write_paths() {
            read_set.insert((*dev).to_string());
            write_set.insert((*dev).to_string());
        }

        // Workspace access according to profile, plus linked git worktree metadata.
        if let Some(ws_path) = workspace_path {
            let ws_str = ws_path.to_string_lossy().into_owned();
            read_set.insert(ws_str.clone());
            let allow_ws_write = matches!(
                config.profile,
                SandboxProfile::WorkspaceWrite | SandboxProfile::Strict
            );
            if allow_ws_write {
                write_set.insert(ws_str);
            }
            for git_dir in discover_git_worktree_dirs(ws_path) {
                read_set.insert(git_dir.clone());
                if allow_ws_write {
                    write_set.insert(git_dir);
                }
            }
        }

        // Dedicated private TMPDIR (never grant global /tmp or /var/tmp write access,
        // which would expose sibling ssh-agent / tmux sockets).
        if let Some(tmp_dir) = private_tmp_dir {
            let tmp_str = tmp_dir.to_string_lossy().into_owned();
            read_set.insert(tmp_str.clone());
            write_set.insert(tmp_str);
        }

        // Worker-managed immutable real directory Artifacts are explicitly read-only accessible.
        if let Some(instance_root) = ctx.private_tmp_parent {
            let bundles_dir = instance_root.join("artifacts").join("bundles");
            if bundles_dir.exists() {
                let canonical = std::fs::canonicalize(&bundles_dir).unwrap_or(bundles_dir);
                read_set.insert(canonical.to_string_lossy().into_owned());
            }
        }

        // Allow only the exact model-cli socket file and bin directory (never the entire parent
        // runtime directory where sibling daemon state/tokens may reside).
        if let Some(env_map) = ctx.env {
            if let Some(Some(sock)) = env_map.get("DEVSHELL_MODEL_CLI_SOCKET")
                && !sock.is_empty()
            {
                read_set.insert(sock.clone());
                write_set.insert(sock.clone());
                unix_socket_set.insert(sock.clone());
            }
            if let Some(Some(path_var)) = env_map.get("PATH")
                && let Some(first) = path_var.split(':').next()
                && first.ends_with("model-cli/bin")
            {
                read_set.insert(first.to_string());
            }
        }

        // Non-strict profiles allow read-only access to common user toolchain/config directories
        // while keeping ~/.ssh, ~/.aws, ~/.gnupg, ~/.kube, ~/.docker, ~/.config/gh, ~/.devshell
        // inaccessible.
        if config.profile != SandboxProfile::Strict
            && let Some(home_dir) = &home
        {
            for rel in [
                ".gitconfig",
                ".config/git",
                ".npmrc",
                ".cargo",
                ".rustup",
                ".nvm",
                ".fnm",
                ".volta",
                ".local",
                ".pyenv",
                ".rbenv",
                ".asdf",
                ".mise",
                ".pnpm-store",
                ".npm",
                ".cache",
                "go",
                ".m2",
                ".gradle",
            ] {
                let candidate = PathBuf::from(home_dir).join(rel);
                if candidate.exists() {
                    read_set.insert(candidate.to_string_lossy().into_owned());
                }
            }
        }

        // User-declared allowRead / allowWrite (expanding ${WORKSPACE} and ${HOME}).
        for raw in &config.allow_read {
            let expanded = expand_policy_path(raw, workspace.as_deref(), home.as_deref())?;
            read_set.insert(expanded);
        }
        for raw in &config.allow_write {
            let expanded = expand_policy_path(raw, workspace.as_deref(), home.as_deref())?;
            read_set.insert(expanded.clone());
            write_set.insert(expanded);
        }

        let restrict_network = config
            .restrict_network
            .unwrap_or(config.profile == SandboxProfile::Strict);
        let mut allow_tcp_connect = config.allow_tcp_connect.clone();
        allow_tcp_connect.sort_unstable();
        allow_tcp_connect.dedup();

        Ok(Self {
            profile: config.profile,
            read_paths: read_set.into_iter().collect(),
            write_paths: write_set.into_iter().collect(),
            unix_socket_paths: unix_socket_set.into_iter().collect(),
            restrict_network,
            allow_tcp_connect,
            fail_closed: config.fail_closed,
        })
    }
}

fn default_system_read_paths() -> &'static [&'static str] {
    #[cfg(target_os = "macos")]
    {
        &[
            "/usr",
            "/bin",
            "/sbin",
            "/System",
            "/System/Volumes/Preboot/Cryptexes",
            "/private/preboot/Cryptexes",
            "/Library",
            "/opt/homebrew",
            "/usr/local",
            "/private/etc",
            "/etc",
            "/private/var/db/dyld",
            "/private/var/select",
            "/private/var/run",
            "/dev",
        ]
    }
    #[cfg(not(target_os = "macos"))]
    {
        &[
            "/usr",
            "/lib",
            "/lib64",
            "/lib32",
            "/bin",
            "/sbin",
            "/etc",
            "/proc",
            "/sys/devices/system/cpu",
            "/nix",
            "/opt",
        ]
    }
}

fn default_device_write_paths() -> &'static [&'static str] {
    #[cfg(target_os = "macos")]
    {
        &[
            "/dev/null",
            "/dev/zero",
            "/dev/urandom",
            "/dev/random",
            "/dev/tty",
            "/dev/dtracehelper",
            "/dev/ptmx",
        ]
    }
    #[cfg(not(target_os = "macos"))]
    {
        &[
            "/dev/null",
            "/dev/zero",
            "/dev/urandom",
            "/dev/random",
            "/dev/tty",
            "/dev/pts",
            "/dev/fd",
        ]
    }
}

/// If `workspace_root/.git` is a git worktree pointer file (`gitdir: <path>`),
/// return the resolved worktree gitdir and its common `.git` directory so git
/// commands continue working inside worktrees without opening the whole parent repo.
fn discover_git_worktree_dirs(workspace_root: &Path) -> Vec<String> {
    let dot_git = workspace_root.join(".git");
    let Ok(meta) = std::fs::metadata(&dot_git) else {
        return Vec::new();
    };
    if !meta.is_file() || meta.len() > 4096 {
        return Vec::new();
    }
    let Ok(content) = std::fs::read_to_string(&dot_git) else {
        return Vec::new();
    };
    let Some(raw_gitdir) = content
        .lines()
        .find_map(|line| line.trim().strip_prefix("gitdir:"))
        .map(str::trim)
        .filter(|s| !s.is_empty())
    else {
        return Vec::new();
    };
    let gitdir_path = {
        let p = PathBuf::from(raw_gitdir);
        let joined = if p.is_absolute() {
            p
        } else {
            workspace_root.join(p)
        };
        std::fs::canonicalize(&joined).unwrap_or(joined)
    };
    let mut dirs = vec![gitdir_path.to_string_lossy().into_owned()];
    let commondir_file = gitdir_path.join("commondir");
    if let Ok(common_raw) = std::fs::read_to_string(&commondir_file) {
        let trimmed = common_raw.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            let joined = if p.is_absolute() {
                p
            } else {
                gitdir_path.join(p)
            };
            let canonical = std::fs::canonicalize(&joined).unwrap_or(joined);
            dirs.push(canonical.to_string_lossy().into_owned());
        }
    }
    dirs
}

#[cfg(unix)]
fn ensure_private_sandbox_tmp(parent: Option<&Path>) -> Result<PathBuf, String> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};

    let dir = match parent {
        Some(base) => base.join("sandbox-tmp"),
        None => {
            let uid = unsafe { nix::libc::geteuid() };
            std::env::temp_dir().join(format!("devshell-sandbox-tmp-{uid}"))
        }
    };
    if !dir.exists() {
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(&dir)
            .map_err(|e| {
                format!(
                    "failed to create private sandbox tmpdir {}: {e}",
                    dir.display()
                )
            })?;
    }
    let meta = std::fs::symlink_metadata(&dir)
        .map_err(|e| format!("failed to inspect sandbox tmpdir {}: {e}", dir.display()))?;
    if !meta.is_dir() || meta.file_type().is_symlink() {
        return Err(format!(
            "sandbox tmpdir {} must be a real directory",
            dir.display()
        ));
    }
    let my_uid = unsafe { nix::libc::geteuid() };
    if meta.uid() != my_uid {
        return Err(format!(
            "sandbox tmpdir {} is not owned by current user",
            dir.display()
        ));
    }
    let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    Ok(std::fs::canonicalize(&dir).unwrap_or(dir))
}

#[cfg(unix)]
fn tmp_env_overrides(tmp_dir: &Path) -> Vec<(String, String)> {
    let val = tmp_dir.to_string_lossy().into_owned();
    vec![
        ("TMPDIR".to_string(), val.clone()),
        ("TEMP".to_string(), val.clone()),
        ("TMP".to_string(), val),
    ]
}

fn expand_policy_path(
    raw: &str,
    workspace: Option<&str>,
    home: Option<&str>,
) -> Result<String, String> {
    let mut expanded = raw.to_string();
    if expanded.contains("${WORKSPACE}") {
        let ws = workspace.ok_or("sandbox path uses ${WORKSPACE} but no workspace/cwd is bound")?;
        expanded = expanded.replace("${WORKSPACE}", ws);
    }
    if expanded.contains("${HOME}") {
        let h = home.ok_or("sandbox path uses ${HOME} but HOME is unset")?;
        expanded = expanded.replace("${HOME}", h);
    }
    if expanded.is_empty() || expanded.contains('\0') {
        return Err("sandbox path must be non-empty and cannot contain NUL".into());
    }
    if !Path::new(&expanded).is_absolute() {
        return Err(format!("sandbox path must be absolute: {expanded}"));
    }
    Ok(expanded)
}

pub fn resolve_builtin_sandbox(
    name: &str,
    content: &serde_json::Value,
    ctx: SandboxContext<'_>,
) -> Result<Option<PreparedSandbox>, String> {
    let effective = match name {
        "auto" => {
            #[cfg(target_os = "linux")]
            {
                "landlock"
            }
            #[cfg(target_os = "macos")]
            {
                "seatbelt"
            }
            #[cfg(target_os = "android")]
            {
                return Err(
                    "OS-level process sandbox is unavailable on Android; Android targets run without an OS process sandbox".into(),
                );
            }
            #[cfg(not(any(target_os = "linux", target_os = "macos", target_os = "android")))]
            {
                return Err(
                    "OS-level process sandbox is unavailable on native Windows; use WSL2 with a Linux Worker for Landlock sandboxing".into(),
                );
            }
        }
        other => other,
    };

    match effective {
        "landlock" => {
            #[cfg(target_os = "android")]
            {
                let _ = (content, ctx);
                Err("landlock process sandbox is unavailable on Android".into())
            }
            #[cfg(not(any(target_os = "linux", target_os = "android")))]
            {
                let _ = (content, ctx);
                Err("landlock process sandbox is only supported on Linux (on Windows, use WSL2 with a Linux Worker)".into())
            }
            #[cfg(target_os = "linux")]
            {
                let cfg: DeclarativeSandboxConfig = if content.is_null() {
                    DeclarativeSandboxConfig::default()
                } else {
                    serde_json::from_value(content.clone())
                        .map_err(|e| format!("invalid landlock sandbox config: {e}"))?
                };
                let tmp_dir = ensure_private_sandbox_tmp(ctx.private_tmp_parent)?;
                let policy = ResolvedSandboxPolicy::from_config(&cfg, ctx, Some(&tmp_dir))?;
                match landlock::PreparedLandlock::prepare(&policy)? {
                    Some(rules) => Ok(Some(PreparedSandbox::Landlock {
                        rules,
                        env_overrides: tmp_env_overrides(&tmp_dir),
                    })),
                    None => Ok(None),
                }
            }
        }
        "seatbelt" => {
            #[cfg(not(target_os = "macos"))]
            {
                let _ = (content, ctx);
                Err("seatbelt process sandbox is only supported on macOS (on Windows, use WSL2 with a Linux Worker)".into())
            }
            #[cfg(target_os = "macos")]
            {
                let cfg: DeclarativeSandboxConfig = if content.is_null() {
                    DeclarativeSandboxConfig::default()
                } else {
                    serde_json::from_value(content.clone())
                        .map_err(|e| format!("invalid seatbelt sandbox config: {e}"))?
                };
                let tmp_dir = ensure_private_sandbox_tmp(ctx.private_tmp_parent)?;
                let policy = ResolvedSandboxPolicy::from_config(&cfg, ctx, Some(&tmp_dir))?;
                let profile = seatbelt::compile_seatbelt_profile(&policy)?;
                Ok(Some(PreparedSandbox::Wrapper {
                    executable: "/usr/bin/sandbox-exec".to_string(),
                    args: vec!["-p".to_string(), profile],
                    env_overrides: tmp_env_overrides(&tmp_dir),
                }))
            }
        }
        _ => Ok(None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_workspace_root_private_tmp_and_exact_model_cli_socket() {
        let cfg: DeclarativeSandboxConfig = serde_json::from_value(serde_json::json!({
            "profile": "workspace-write",
            "allowRead": ["${HOME}/docs"],
            "allowWrite": ["${WORKSPACE}/out"]
        }))
        .unwrap();
        let env = BTreeMap::from([
            ("HOME".into(), Some("/home/tester".into())),
            (
                "DEVSHELL_MODEL_CLI_SOCKET".into(),
                Some("/run/user/1000/devshell/model-cli.sock".into()),
            ),
        ]);
        let policy = ResolvedSandboxPolicy::from_config(
            &cfg,
            SandboxContext {
                workspace_root: Some(Path::new("/repo")),
                cwd: Some(Path::new("/repo/packages/control")),
                private_tmp_parent: None,
                env: Some(&env),
            },
            Some(Path::new("/var/lib/devshell/sandbox-tmp")),
        )
        .unwrap();

        assert!(policy.write_paths.contains(&"/repo".to_string()));
        assert!(policy.write_paths.contains(&"/repo/out".to_string()));
        assert!(policy.read_paths.contains(&"/home/tester/docs".to_string()));
        assert!(
            policy
                .write_paths
                .contains(&"/var/lib/devshell/sandbox-tmp".to_string())
        );
        // Global /tmp and /var/tmp must NOT be writable by default.
        assert!(!policy.write_paths.contains(&"/tmp".to_string()));
        assert!(!policy.write_paths.contains(&"/var/tmp".to_string()));
        // Only exact socket path is allowed, never its parent directory.
        assert!(
            policy
                .write_paths
                .contains(&"/run/user/1000/devshell/model-cli.sock".to_string())
        );
        assert!(
            !policy
                .write_paths
                .contains(&"/run/user/1000/devshell".to_string())
        );
        assert_eq!(
            policy.unix_socket_paths,
            vec!["/run/user/1000/devshell/model-cli.sock".to_string()]
        );
        assert!(!policy.restrict_network);

        let ro_cfg: DeclarativeSandboxConfig =
            serde_json::from_value(serde_json::json!({ "profile": "read-only" })).unwrap();
        let ro_policy = ResolvedSandboxPolicy::from_config(
            &ro_cfg,
            SandboxContext {
                workspace_root: Some(Path::new("/repo")),
                cwd: Some(Path::new("/repo")),
                private_tmp_parent: None,
                env: Some(&env),
            },
            Some(Path::new("/var/lib/devshell/sandbox-tmp")),
        )
        .unwrap();
        assert!(ro_policy.read_paths.contains(&"/repo".to_string()));
        assert!(!ro_policy.write_paths.contains(&"/repo".to_string()));
    }

    #[test]
    fn discovers_linked_git_worktree_and_common_git_dir() {
        let base =
            std::env::temp_dir().join(format!("devshell-worktree-discover-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let common_git = base.join("main-repo/.git");
        let worktree_git = common_git.join("worktrees/feat");
        let worktree_root = base.join("wt-feat");
        std::fs::create_dir_all(&worktree_git).unwrap();
        std::fs::create_dir_all(&worktree_root).unwrap();
        std::fs::write(worktree_git.join("commondir"), "../..\n").unwrap();
        std::fs::write(
            worktree_root.join(".git"),
            format!("gitdir: {}\n", worktree_git.display()),
        )
        .unwrap();

        let discovered = discover_git_worktree_dirs(&worktree_root);
        let expected_wt = std::fs::canonicalize(&worktree_git)
            .unwrap()
            .to_string_lossy()
            .into_owned();
        let expected_common = std::fs::canonicalize(&common_git)
            .unwrap()
            .to_string_lossy()
            .into_owned();
        assert!(discovered.contains(&expected_wt));
        assert!(discovered.contains(&expected_common));

        let _ = std::fs::remove_dir_all(&base);
    }
}
