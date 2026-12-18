#[cfg(unix)]
#[path = "platform/unix.rs"]
mod sys;
#[cfg(windows)]
#[path = "platform/windows.rs"]
mod sys;

pub use sys::{LocalIpcListener, LocalIpcStream, endpoint_may_exist};
