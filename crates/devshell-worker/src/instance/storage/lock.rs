use std::path::Path;

#[cfg(unix)]
#[path = "lock/unix.rs"]
mod platform;
#[cfg(windows)]
#[path = "lock/windows.rs"]
mod platform;

use platform::PlatformInstanceLock;

use crate::instance::storage::InstancePaths;

pub struct InstanceLock {
    _platform: PlatformInstanceLock,
}

impl InstanceLock {
    pub fn acquire(paths: &InstancePaths) -> Result<Self, String> {
        Self::acquire_path(&paths.lock_file, false)?
            .ok_or_else(|| format!("failed to lock {}", paths.lock_file.display()))
    }

    pub fn acquire_daemon(paths: &InstancePaths) -> Result<Self, String> {
        Self::acquire_path(&paths.daemon_lock_file, false)?
            .ok_or_else(|| format!("failed to lock {}", paths.daemon_lock_file.display()))
    }

    pub fn try_acquire(paths: &InstancePaths) -> Result<Option<Self>, String> {
        Self::acquire_path(&paths.lock_file, true)
    }

    pub fn try_acquire_daemon(paths: &InstancePaths) -> Result<Option<Self>, String> {
        Self::acquire_path(&paths.daemon_lock_file, true)
    }

    pub(crate) fn acquire_path(path: &Path, nonblocking: bool) -> Result<Option<Self>, String> {
        Ok(
            PlatformInstanceLock::acquire(path, nonblocking)?.map(|platform| Self {
                _platform: platform,
            }),
        )
    }
}
