#[cfg(unix)]
#[path = "pipe/unix.rs"]
mod platform;
#[cfg(windows)]
#[path = "pipe/windows.rs"]
mod platform;

pub use platform::spawn_shell;
