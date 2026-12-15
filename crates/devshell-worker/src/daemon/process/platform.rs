#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod windows;

use std::ffi::OsStr;
use std::process::Command;

#[cfg(unix)]
pub use unix::{
    configure_daemon_command, isolate_daemon_in_systemd_scope, process_is_running,
    terminate_process, terminate_process_group,
};
#[cfg(windows)]
pub use windows::{
    process_is_running, spawn_daemon_process, terminate_process, terminate_process_group,
};

/// Creates a `Command` configured to suppress spawning a visible console window
/// on Windows (no-op on Unix).
pub fn hidden_command(program: impl AsRef<OsStr>) -> Command {
    let mut command = Command::new(program);
    configure_hidden_command(&mut command);
    command
}

/// Configures an existing `Command` to suppress spawning a visible console
/// window on Windows (no-op on Unix).
#[cfg(windows)]
pub fn configure_hidden_command(command: &mut Command) -> &mut Command {
    use std::os::windows::process::CommandExt;
    use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

    command.creation_flags(CREATE_NO_WINDOW);
    command
}

#[cfg(not(windows))]
pub fn configure_hidden_command(command: &mut Command) -> &mut Command {
    command
}
