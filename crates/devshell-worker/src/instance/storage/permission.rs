#[cfg(unix)]
#[path = "permission/unix.rs"]
mod platform;
#[cfg(windows)]
#[path = "permission/windows.rs"]
mod platform;

pub use platform::{ensure_dir, ensure_file_mode};
