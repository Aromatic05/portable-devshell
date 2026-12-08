#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod windows;

#[cfg(unix)]
pub use unix::{
    configure_daemon_command, isolate_daemon_in_systemd_scope, process_is_running,
    terminate_process, terminate_process_group,
};
#[cfg(windows)]
pub use windows::{
    process_is_running, spawn_daemon_process, terminate_process, terminate_process_group,
};
