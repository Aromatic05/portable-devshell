use std::path::PathBuf;

use crate::host::home::devshell_home;
use crate::instance::InstanceName;

#[derive(Clone, Debug)]
pub struct InstancePaths {
    pub home_root: PathBuf,
    pub instance_root: PathBuf,
    pub artifacts_dir: PathBuf,
    pub config_file: PathBuf,
    pub logs_dir: PathBuf,
    pub log_file: PathBuf,
    pub state_dir: PathBuf,
    pub pid_file: PathBuf,
    pub lock_file: PathBuf,
    pub daemon_lock_file: PathBuf,
}

impl InstancePaths {
    pub fn resolve(instance: &InstanceName) -> Result<Self, String> {
        let home_root = devshell_home()?;
        let instance_root = home_root.join(instance.as_str());
        let logs_dir = instance_root.join("logs");
        let state_dir = instance_root.join("state");
        Ok(Self {
            home_root,
            artifacts_dir: instance_root.join("artifacts"),
            config_file: instance_root.join("config.toml"),
            log_file: logs_dir.join("worker.log"),
            pid_file: state_dir.join("worker.pid"),
            daemon_lock_file: state_dir.join("worker-daemon.lock"),
            lock_file: state_dir.join("worker.lock"),
            instance_root,
            logs_dir,
            state_dir,
        })
    }
}
