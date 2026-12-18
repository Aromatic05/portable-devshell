use std::io::{Error, ErrorKind, Read, Result as IoResult, Write};
use std::net::Shutdown;
use std::os::fd::AsRawFd;
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::Path;
use std::time::Duration;

pub fn endpoint_may_exist(path: &Path) -> bool {
    path.exists()
}

pub struct LocalIpcListener {
    inner: UnixListener,
}

impl LocalIpcListener {
    pub fn bind(path: &Path) -> IoResult<Self> {
        Ok(Self {
            inner: UnixListener::bind(path)?,
        })
    }

    pub fn bind_private(path: &Path) -> IoResult<Self> {
        let listener = Self::bind(path)?;
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))?;
        Ok(listener)
    }

    pub fn set_nonblocking(&self, nonblocking: bool) -> IoResult<()> {
        self.inner.set_nonblocking(nonblocking)
    }

    pub fn accept(&self) -> IoResult<LocalIpcStream> {
        let (stream, _) = self.inner.accept()?;
        Ok(LocalIpcStream { inner: stream })
    }

    pub fn accept_timeout(&self, timeout: Duration) -> IoResult<Option<LocalIpcStream>> {
        let timeout_ms = i32::try_from(timeout.as_millis()).unwrap_or(i32::MAX);
        let mut pollfd = libc::pollfd {
            fd: self.inner.as_raw_fd(),
            events: libc::POLLIN,
            revents: 0,
        };
        // SAFETY: `pollfd` points to a valid single-element stack struct for the duration of the call.
        let ready = unsafe { libc::poll(&mut pollfd, 1, timeout_ms) };
        if ready < 0 {
            return Err(Error::last_os_error());
        }
        if ready == 0 {
            return Ok(None);
        }
        match self.inner.accept() {
            Ok((stream, _)) => Ok(Some(LocalIpcStream { inner: stream })),
            Err(error) if error.kind() == ErrorKind::WouldBlock => Ok(None),
            Err(error) => Err(error),
        }
    }
}

pub struct LocalIpcStream {
    inner: UnixStream,
}

impl LocalIpcStream {
    pub fn connect(path: &Path) -> IoResult<Self> {
        Ok(Self {
            inner: UnixStream::connect(path)?,
        })
    }

    pub fn connect_with_timeout(path: &Path, _timeout: Duration) -> IoResult<Self> {
        Self::connect(path)
    }

    pub fn try_clone(&self) -> IoResult<Self> {
        Ok(Self {
            inner: self.inner.try_clone()?,
        })
    }

    pub fn set_nonblocking(&self, nonblocking: bool) -> IoResult<()> {
        self.inner.set_nonblocking(nonblocking)
    }

    pub fn set_request_timeout(&self, timeout: Duration) -> IoResult<()> {
        self.inner.set_read_timeout(Some(timeout))?;
        self.inner.set_write_timeout(Some(timeout))
    }

    pub fn wait_for_response(&self, _timeout: Duration) -> IoResult<()> {
        Ok(())
    }

    pub fn shutdown_both(&self) -> IoResult<()> {
        self.inner.shutdown(Shutdown::Both)
    }
}

impl Read for LocalIpcStream {
    fn read(&mut self, buffer: &mut [u8]) -> IoResult<usize> {
        self.inner.read(buffer)
    }
}

impl Write for LocalIpcStream {
    fn write(&mut self, buffer: &[u8]) -> IoResult<usize> {
        self.inner.write(buffer)
    }

    fn flush(&mut self) -> IoResult<()> {
        self.inner.flush()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ipc_fatal_exit_shuts_down_cloned_reader_while_peer_stays_silent() {
        let _root = devshell_worker_core::testing::temp_dir();
        let context = crate::endpoint::EndpointContext::new("test", crate::reverse::tests::test_router());
        let (mut peer, socket) = UnixStream::pair().unwrap();
        peer.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
        let serving = std::thread::spawn(move || {
            crate::endpoint::serve_ipc(LocalIpcStream { inner: socket }, context)
        });
        // Frame type 255 is invalid. After this single packet, the peer sends
        // nothing else, so a surviving reader clone would hide the fatal exit.
        peer.write_all(&[0, 0, 0, 6, 1, 255, 0, 0, 0, 1]).unwrap();
        assert!(serving.join().unwrap().is_err());
        assert_eq!(peer.read(&mut [0; 1]).unwrap(), 0);
    }
}
