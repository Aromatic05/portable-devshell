pub mod landlock;
pub mod seatbelt;

use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

pub const LANDLOCK_WRAPPER_ARG: &str = "__sandbox-landlock";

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
    pub restrict_network: bool,
    pub allow_tcp_connect: Vec<u16>,
    pub fail_closed: bool,
}

impl ResolvedSandboxPolicy {
    pub fn from_config(
        config: &DeclarativeSandboxConfig,
        cwd: Option<&Path>,
        env: Option<&BTreeMap<String, Option<String>>>,
    ) -> Result<Self, String> {
        let workspace = cwd.map(|p| p.to_string_lossy().into_owned());
        let home = env
            .and_then(|e| e.get("HOME").and_then(|v| v.clone()))
            .or_else(|| std::env::var("HOME").ok());

        let mut read_set = BTreeSet::new();
        let mut write_set = BTreeSet::new();

        // System runtime paths required for shells and standard tooling.
        for path in default_system_read_paths() {
            read_set.insert((*path).to_string());
        }

        // Device nodes needed by shells, pipes, and PTYs.
        for dev in ["/dev/null", "/dev/zero", "/dev/urandom", "/dev/random", "/dev/tty", "/dev/pts", "/dev/fd"] {
            read_set.insert(dev.to_string());
            write_set.insert(dev.to_string());
        }

        // Workspace access according to profile.
        if let Some(ws) = &workspace {
            read_set.insert(ws.clone());
            if matches!(config.profile, SandboxProfile::WorkspaceWrite | SandboxProfile::Strict) {
                write_set.insert(ws.clone());
            }
        }

        // Temporary directories.
        for tmp in ["/tmp", "/var/tmp"] {
            read_set.insert(tmp.to_string());
            write_set.insert(tmp.to_string());
        }
        if let Some(tmpdir) = env
            .and_then(|e| e.get("TMPDIR").and_then(|v| v.clone()))
            .or_else(|| std::env::var("TMPDIR").ok())
            && !tmpdir.is_empty()
        {
            read_set.insert(tmpdir.clone());
            write_set.insert(tmpdir);
        }

        // Allow model-cli shim binary & Unix socket directory if present in env so
        // `devshell` model commands continue working inside the sandbox.
        if let Some(env_map) = env {
            if let Some(Some(sock)) = env_map.get("DEVSHELL_MODEL_CLI_SOCKET")
                && let Some(parent) = Path::new(sock).parent()
            {
                let parent_str = parent.to_string_lossy().into_owned();
                read_set.insert(parent_str.clone());
                write_set.insert(parent_str);
            }
            if let Some(Some(path_var)) = env_map.get("PATH")
                && let Some(first) = path_var.split(':').next()
                && first.ends_with("model-cli/bin")
            {
                read_set.insert(first.to_string());
            }
        }

        // Non-strict profiles allow read-only access to common user toolchain directories
        // while still blocking ~/.ssh, ~/.aws, ~/.gnupg, ~/.devshell, etc.
        if config.profile != SandboxProfile::Strict
            && let Some(home_dir) = &home
        {
            for rel in [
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
            "/Library",
            "/opt/homebrew",
            "/private/etc",
            "/etc",
            "/private/var/run",
            "/private/tmp",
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

fn expand_policy_path(
    raw: &str,
    workspace: Option<&str>,
    home: Option<&str>,
) -> Result<String, String> {
    let mut expanded = raw.to_string();
    if expanded.contains("${WORKSPACE}") {
        let ws = workspace.ok_or("sandbox path uses ${WORKSPACE} but no cwd/workspace is bound")?;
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
    cwd: Option<&Path>,
    env: Option<&BTreeMap<String, Option<String>>>,
) -> Result<Option<(String, Vec<String>)>, String> {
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
            #[cfg(not(any(target_os = "linux", target_os = "macos")))]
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
            #[cfg(not(target_os = "linux"))]
            {
                let _ = (content, cwd, env);
                Err("landlock process sandbox is only supported on Linux (on Windows, use WSL2 with a Linux Worker)".into())
            }
            #[cfg(target_os = "linux")]
            {
                let cfg: DeclarativeSandboxConfig = if content.is_null() {
                    DeclarativeSandboxConfig::default()
                } else {
                    serde_json::from_value(content.clone())
                        .map_err(|e| format!("invalid landlock sandbox content: {e}"))?
                };
                let policy = ResolvedSandboxPolicy::from_config(&cfg, cwd, env)?;
                let policy_json = serde_json::to_string(&policy)
                    .map_err(|e| format!("failed to serialize landlock policy: {e}"))?;
                let exe = std::env::current_exe()
                    .map_err(|e| format!("failed to resolve devshell-worker executable: {e}"))?;
                Ok(Some((
                    exe.to_string_lossy().into_owned(),
                    vec![LANDLOCK_WRAPPER_ARG.to_string(), policy_json],
                )))
            }
        }
        "seatbelt" => {
            #[cfg(not(target_os = "macos"))]
            {
                let _ = (content, cwd, env);
                Err("seatbelt process sandbox is only supported on macOS".into())
            }
            #[cfg(target_os = "macos")]
            {
                let cfg: DeclarativeSandboxConfig = if content.is_null() {
                    DeclarativeSandboxConfig::default()
                } else {
                    serde_json::from_value(content.clone())
                        .map_err(|e| format!("invalid seatbelt sandbox content: {e}"))?
                };
                let policy = ResolvedSandboxPolicy::from_config(&cfg, cwd, env)?;
                let profile = seatbelt::compile_seatbelt_profile(&policy)?;
                Ok(Some((
                    "/usr/bin/sandbox-exec".to_string(),
                    vec!["-p".to_string(), profile],
                )))
            }
        }
        _ => Ok(None),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_workspace_write_and_read_only_profiles() {
        let ws = Path::new("/tmp/test-workspace");
        let env = BTreeMap::from([("HOME".into(), Some("/nonexistent-home-for-test".into()))]);

        let cfg = DeclarativeSandboxConfig {
            profile: SandboxProfile::WorkspaceWrite,
            allow_read: vec!["${WORKSPACE}/extra".into()],
            allow_write: vec!["${HOME}/cache".into()],
            restrict_network: None,
            allow_tcp_connect: vec![],
            fail_closed: true,
        };
        let resolved = ResolvedSandboxPolicy::from_config(&cfg, Some(ws), Some(&env)).unwrap();
        assert!(resolved.write_paths.contains(&"/tmp/test-workspace".to_string()));
        assert!(resolved.write_paths.contains(&"/nonexistent-home-for-test/cache".to_string()));
        assert!(resolved.read_paths.contains(&"/tmp/test-workspace/extra".to_string()));
        assert!(!resolved.restrict_network);

        let ro_cfg = DeclarativeSandboxConfig {
            profile: SandboxProfile::ReadOnly,
            ..Default::default()
        };
        let ro = ResolvedSandboxPolicy::from_config(&ro_cfg, Some(ws), Some(&env)).unwrap();
        assert!(ro.read_paths.contains(&"/tmp/test-workspace".to_string()));
        assert!(!ro.write_paths.contains(&"/tmp/test-workspace".to_string()));

        let strict_cfg = DeclarativeSandboxConfig {
            profile: SandboxProfile::Strict,
            ..Default::default()
        };
        let strict = ResolvedSandboxPolicy::from_config(&strict_cfg, Some(ws), Some(&env)).unwrap();
        assert!(strict.restrict_network);
    }
}
