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

    // Put local PTY stdin into raw mode so remote PTY owns echo & line discipline.
    set_stdin_raw();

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
fn set_stdin_raw() {
    use std::os::fd::AsRawFd;

    let fd = std::io::stdin().as_raw_fd();
    let mut termios: libc::termios = unsafe { std::mem::zeroed() };
    if unsafe { libc::tcgetattr(fd, &mut termios) } == 0 {
        unsafe {
            libc::cfmakeraw(&mut termios);
            libc::tcsetattr(fd, libc::TCSANOW, &termios);
        }
    }
}

#[cfg(not(unix))]
fn set_stdin_raw() {}
