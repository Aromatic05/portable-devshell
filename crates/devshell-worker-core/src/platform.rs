#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod windows;

use std::ffi::OsStr;
use std::process::Command;

#[cfg(target_os = "linux")]
pub use unix::TaskCgroup;
#[cfg(unix)]
pub use unix::{
    configure_daemon_command, isolate_daemon_in_systemd_scope, process_is_running,
    terminate_process, terminate_process_group,
};
#[cfg(windows)]
pub use windows::{
    process_is_running, spawn_daemon_process, terminate_process, terminate_process_group,
    terminate_process_tree,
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

/// Decodes output bytes from an OS command. Uses UTF-8 when valid, and on
/// Windows falls back to the active OEM/ANSI console code page so native tools
/// like `schtasks.exe` and `taskkill.exe` decode cleanly on non-UTF-8 locales.
#[cfg(windows)]
pub fn decode_command_output(bytes: &[u8]) -> String {
    use windows_sys::Win32::Globalization::{CP_ACP, CP_OEMCP, MB_ERR_INVALID_CHARS};

    if let Ok(text) = std::str::from_utf8(bytes) {
        return text.to_string();
    }
    decode_windows_codepage(bytes, CP_OEMCP, MB_ERR_INVALID_CHARS)
        .or_else(|| decode_windows_codepage(bytes, CP_ACP, MB_ERR_INVALID_CHARS))
        .or_else(|| decode_windows_codepage(bytes, CP_OEMCP, 0))
        .unwrap_or_else(|| String::from_utf8_lossy(bytes).into_owned())
}

#[cfg(windows)]
fn decode_windows_codepage(bytes: &[u8], codepage: u32, flags: u32) -> Option<String> {
    use windows_sys::Win32::Globalization::MultiByteToWideChar;

    if bytes.is_empty() {
        return Some(String::new());
    }
    let len = i32::try_from(bytes.len()).ok()?;
    let wide_len = unsafe {
        MultiByteToWideChar(
            codepage,
            flags,
            bytes.as_ptr(),
            len,
            std::ptr::null_mut(),
            0,
        )
    };
    if wide_len <= 0 {
        return None;
    }
    let mut wide = vec![0u16; wide_len as usize];
    let written = unsafe {
        MultiByteToWideChar(
            codepage,
            flags,
            bytes.as_ptr(),
            len,
            wide.as_mut_ptr(),
            wide_len,
        )
    };
    if written <= 0 {
        return None;
    }
    wide.truncate(written as usize);
    Some(String::from_utf16_lossy(&wide))
}

#[cfg(not(windows))]
pub fn decode_command_output(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).into_owned()
}
