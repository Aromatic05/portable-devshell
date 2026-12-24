use std::io::{Read, Write};
use std::net::TcpStream;
use std::thread;

/// Bridges local PTY stdin/stdout to an in-app loopback TCP socket for remote
/// Control terminal sessions without requiring root privileges.
pub fn run(port: u16, token: &str) -> Result<(), String> {
    let mut stream = TcpStream::connect(("127.0.0.1", port))
        .map_err(|err| format!("tty-bridge connect 127.0.0.1:{port} failed: {err}"))?;
    let _ = stream.set_nodelay(true);
    writeln!(stream, "AUTH {token}")
        .and_then(|()| stream.flush())
        .map_err(|err| format!("tty-bridge auth failed: {err}"))?;

    // Put local PTY stdin into raw mode so remote PTY owns echo & line discipline,
    // and restore the original termios on exit.
    let _raw_stdin_guard = RawStdinGuard::enter();

    let mut reader_stream = stream
        .try_clone()
        .map_err(|err| format!("tty-bridge clone socket failed: {err}"))?;

    let to_remote = thread::spawn(move || {
        let mut stdin = std::io::stdin().lock();
        let mut buf = [0u8; 4096];
        loop {
            match stdin.read(&mut buf) {
                Ok(0) | Err(_) => {
                    let _ = stream.shutdown(std::net::Shutdown::Write);
                    break;
                }
                Ok(n) => {
                    if stream.write_all(&buf[..n]).is_err() || stream.flush().is_err() {
                        break;
                    }
                }
            }
        }
    });

    let mut stdout = std::io::stdout().lock();
    let mut buf = [0u8; 8192];
    loop {
        match reader_stream.read(&mut buf) {
            Ok(0) | Err(_) => break,
            Ok(n) => {
                if stdout.write_all(&buf[..n]).is_err() || stdout.flush().is_err() {
                    break;
                }
            }
        }
    }
    let _ = to_remote;
    Ok(())
}

#[cfg(unix)]
struct RawStdinGuard {
    fd: libc::c_int,
    original: libc::termios,
}

#[cfg(unix)]
impl RawStdinGuard {
    fn enter() -> Option<Self> {
        use std::os::fd::AsRawFd;
        Self::enter_fd(std::io::stdin().as_raw_fd())
    }

    fn enter_fd(fd: libc::c_int) -> Option<Self> {
        let mut original: libc::termios = unsafe { std::mem::zeroed() };
        if unsafe { libc::tcgetattr(fd, &mut original) } != 0 {
            return None;
        }
        let mut raw = original;
        unsafe {
            libc::cfmakeraw(&mut raw);
            if libc::tcsetattr(fd, libc::TCSANOW, &raw) != 0 {
                return None;
            }
        }
        Some(Self { fd, original })
    }
}

#[cfg(unix)]
impl Drop for RawStdinGuard {
    fn drop(&mut self) {
        unsafe {
            libc::tcsetattr(self.fd, libc::TCSANOW, &self.original);
        }
    }
}

#[cfg(not(unix))]
struct RawStdinGuard;

#[cfg(not(unix))]
impl RawStdinGuard {
    fn enter() -> Option<Self> {
        None
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    #[test]
    fn raw_stdin_guard_ignores_non_tty_fd() {
        let mut fds = [0 as libc::c_int; 2];
        assert_eq!(unsafe { libc::pipe(fds.as_mut_ptr()) }, 0);
        let guard = RawStdinGuard::enter_fd(fds[0]);
        assert!(guard.is_none());
        unsafe {
            libc::close(fds[0]);
            libc::close(fds[1]);
        }
    }

    #[test]
    fn raw_stdin_guard_restores_termios_on_drop() {
        let master = unsafe { libc::posix_openpt(libc::O_RDWR | libc::O_NOCTTY) };
        if master < 0 {
            return;
        }
        if unsafe { libc::grantpt(master) } != 0 || unsafe { libc::unlockpt(master) } != 0 {
            unsafe { libc::close(master) };
            return;
        }
        let slave_name = unsafe { libc::ptsname(master) };
        if slave_name.is_null() {
            unsafe { libc::close(master) };
            return;
        }
        let slave = unsafe { libc::open(slave_name, libc::O_RDWR | libc::O_NOCTTY) };
        if slave < 0 {
            unsafe { libc::close(master) };
            return;
        }

        let mut before: libc::termios = unsafe { std::mem::zeroed() };
        assert_eq!(unsafe { libc::tcgetattr(slave, &mut before) }, 0);
        {
            let _guard = RawStdinGuard::enter_fd(slave).expect("pty slave should enter raw mode");
            let mut during: libc::termios = unsafe { std::mem::zeroed() };
            assert_eq!(unsafe { libc::tcgetattr(slave, &mut during) }, 0);
            assert_eq!(during.c_lflag & (libc::ICANON | libc::ECHO), 0);
        }
        let mut after: libc::termios = unsafe { std::mem::zeroed() };
        assert_eq!(unsafe { libc::tcgetattr(slave, &mut after) }, 0);
        assert_eq!(after.c_iflag, before.c_iflag);
        assert_eq!(after.c_oflag, before.c_oflag);
        assert_eq!(after.c_cflag, before.c_cflag);
        // macOS/BSD kernels may set the internal PENDIN flag when restoring ICANON.
        assert_eq!(
            after.c_lflag & !libc::PENDIN,
            before.c_lflag & !libc::PENDIN
        );

        unsafe {
            libc::close(slave);
            libc::close(master);
        }
    }
}
