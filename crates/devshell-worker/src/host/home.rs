use std::path::{Path, PathBuf};

#[cfg(unix)]
#[path = "home/unix.rs"]
mod platform;
#[cfg(windows)]
#[path = "home/windows.rs"]
mod platform;

pub fn devshell_home() -> Result<PathBuf, String> {
    if let Some(override_home) = std::env::var_os("PORTABLE_DEVSHELL_HOME") {
        return Ok(PathBuf::from(override_home));
    }

    Ok(platform::user_home()?.join(".devshell"))
}

pub fn user_home_directory() -> Result<PathBuf, String> {
    platform::user_home()
}

/// Move a long-lived worker process out of an arbitrary/ephemeral caller
/// working directory into a persistent directory so deleting the caller's
/// directory cannot leave this process with a deleted `cwd`.
pub fn set_stable_working_directory(preferred: Option<&Path>) -> Option<PathBuf> {
    for candidate in stable_working_directory_candidates(preferred) {
        if candidate.is_dir() && std::env::set_current_dir(&candidate).is_ok() {
            return Some(candidate);
        }
    }
    None
}

fn stable_working_directory_candidates(preferred: Option<&Path>) -> Vec<PathBuf> {
    let mut candidates: Vec<PathBuf> = Vec::with_capacity(4);
    if let Some(path) = preferred {
        candidates.push(path.to_path_buf());
    }
    if let Ok(path) = devshell_home() {
        candidates.push(path);
    }
    if let Ok(path) = user_home_directory() {
        candidates.push(path);
    }
    candidates.push(root_working_directory());
    candidates
}

fn root_working_directory() -> PathBuf {
    #[cfg(windows)]
    {
        std::env::current_exe()
            .ok()
            .and_then(|exe| exe.ancestors().last().map(Path::to_path_buf))
            .unwrap_or_else(|| PathBuf::from(r"C:\"))
    }
    #[cfg(not(windows))]
    {
        PathBuf::from("/")
    }
}

#[cfg(test)]
mod tests {
    use super::stable_working_directory_candidates;

    #[test]
    fn stable_working_directory_prefers_existing_preferred_directory() {
        let temp = crate::testing::temp_dir();
        let preferred = temp.path().join("instance");
        std::fs::create_dir_all(&preferred).unwrap();

        let candidates = stable_working_directory_candidates(Some(&preferred));
        let selected = candidates.into_iter().find(|path| path.is_dir());
        assert_eq!(selected.as_deref(), Some(preferred.as_path()));
    }

    #[test]
    fn stable_working_directory_falls_back_when_preferred_directory_is_missing() {
        let temp = crate::testing::temp_dir();
        let missing = temp.path().join("does-not-exist");

        let candidates = stable_working_directory_candidates(Some(&missing));
        let selected = candidates.into_iter().find(|path| path.is_dir());
        assert!(selected.is_some());
        assert_ne!(selected.as_deref(), Some(missing.as_path()));
    }
}
