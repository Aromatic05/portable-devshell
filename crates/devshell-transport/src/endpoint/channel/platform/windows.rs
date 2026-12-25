#[path = "private_pipe.rs"]
mod private_pipe;

use std::fs::{File, OpenOptions};
use std::io::{Error, ErrorKind, Read, Result as IoResult, Write};
use std::os::windows::ffi::OsStrExt;
use std::os::windows::io::{AsRawHandle, FromRawHandle};
use std::path::{Path, PathBuf};
use std::ptr;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender, TryRecvError};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use windows_sys::Win32::Foundation::{
    ERROR_BROKEN_PIPE, ERROR_FILE_NOT_FOUND, ERROR_NO_DATA, ERROR_PIPE_BUSY, ERROR_PIPE_CONNECTED,
    ERROR_PIPE_NOT_CONNECTED, INVALID_HANDLE_VALUE,
};
use windows_sys::Win32::Storage::FileSystem::PIPE_ACCESS_DUPLEX;
use windows_sys::Win32::System::Pipes::{
    ConnectNamedPipe, CreateNamedPipeW, PIPE_READMODE_BYTE, PIPE_TYPE_BYTE,
    PIPE_UNLIMITED_INSTANCES, PIPE_WAIT, PeekNamedPipe,
};

pub fn endpoint_may_exist(_path: &Path) -> bool {
    true
}

pub struct LocalIpcListener {
    accepted: Mutex<Receiver<IoResult<File>>>,
    nonblocking: AtomicBool,
}

impl LocalIpcListener {
    pub fn bind(path: &Path) -> IoResult<Self> {
        Self::bind_with_access(path, false)
    }

    pub fn bind_private(path: &Path) -> IoResult<Self> {
        Self::bind_with_access(path, true)
    }

    fn bind_with_access(path: &Path, private: bool) -> IoResult<Self> {
        let first = create_pipe_instance(path, private)?;
        let path = path.to_path_buf();
        let (sender, accepted) = mpsc::channel();
        thread::Builder::new()
            .name("devshell-worker-pipe-accept".to_string())
            .spawn(move || accept_loop(path, first, sender, private))?;
        Ok(Self {
            accepted: Mutex::new(accepted),
            nonblocking: AtomicBool::new(false),
        })
    }

    pub fn set_nonblocking(&self, nonblocking: bool) -> IoResult<()> {
        self.nonblocking.store(nonblocking, Ordering::Release);
        Ok(())
    }

    pub fn accept(&self) -> IoResult<LocalIpcStream> {
        let accepted = self
            .accepted
            .lock()
            .map_err(|_| Error::other("named pipe listener lock poisoned"))?;
        if self.nonblocking.load(Ordering::Acquire) {
            match accepted.try_recv() {
                Ok(Ok(inner)) => Ok(LocalIpcStream::new(inner)),
                Ok(Err(error)) => Err(error),
                Err(TryRecvError::Empty) => Err(Error::new(
                    ErrorKind::WouldBlock,
                    "no named pipe client is ready",
                )),
                Err(TryRecvError::Disconnected) => Err(Error::new(
                    ErrorKind::BrokenPipe,
                    "named pipe accept thread stopped",
                )),
            }
        } else {
            match accepted.recv() {
                Ok(Ok(inner)) => Ok(LocalIpcStream::new(inner)),
                Ok(Err(error)) => Err(error),
                Err(_) => Err(Error::new(
                    ErrorKind::BrokenPipe,
                    "named pipe accept thread stopped",
                )),
            }
        }
    }

    pub fn accept_timeout(&self, timeout: Duration) -> IoResult<Option<LocalIpcStream>> {
        let accepted = self
            .accepted
            .lock()
            .map_err(|_| Error::other("named pipe listener lock poisoned"))?;
        match accepted.recv_timeout(timeout) {
            Ok(Ok(inner)) => Ok(Some(LocalIpcStream::new(inner))),
            Ok(Err(error)) => Err(error),
            Err(RecvTimeoutError::Timeout) => Ok(None),
            Err(RecvTimeoutError::Disconnected) => Err(Error::new(
                ErrorKind::BrokenPipe,
                "named pipe accept thread stopped",
            )),
        }
    }
}

pub struct LocalIpcStream {
    inner: File,
    read_timeout_ms: AtomicU64,
    closed: Arc<AtomicBool>,
}

impl LocalIpcStream {
    fn new(inner: File) -> Self {
        Self {
            inner,
            read_timeout_ms: AtomicU64::new(0),
            closed: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn connect(path: &Path) -> IoResult<Self> {
        Self::connect_with_timeout(path, Duration::from_secs(5))
    }

    pub fn connect_with_timeout(path: &Path, timeout: Duration) -> IoResult<Self> {
        let deadline = Instant::now() + timeout;
        loop {
            match OpenOptions::new().read(true).write(true).open(path) {
                Ok(inner) => return Ok(Self::new(inner)),
                Err(error)
                    if matches!(
                        error.raw_os_error(),
                        Some(code)
                            if code == ERROR_PIPE_BUSY as i32
                                || code == ERROR_FILE_NOT_FOUND as i32
                    ) && Instant::now() < deadline =>
                {
                    thread::sleep(Duration::from_millis(25));
                }
                Err(error) => return Err(error),
            }
        }
    }

    pub fn try_clone(&self) -> IoResult<Self> {
        Ok(Self {
            inner: self.inner.try_clone()?,
            read_timeout_ms: AtomicU64::new(self.read_timeout_ms.load(Ordering::Relaxed)),
            closed: Arc::clone(&self.closed),
        })
    }

    pub fn set_nonblocking(&self, _nonblocking: bool) -> IoResult<()> {
        Ok(())
    }

    pub fn set_request_timeout(&self, timeout: Duration) -> IoResult<()> {
        self.read_timeout_ms.store(
            timeout.as_millis().clamp(1, u64::MAX as u128) as u64,
            Ordering::Relaxed,
        );
        Ok(())
    }

    pub fn wait_for_response(&self, timeout: Duration) -> IoResult<()> {
        let deadline = Instant::now() + timeout;
        loop {
            if self.closed.load(Ordering::Acquire) {
                return Err(Error::new(ErrorKind::BrokenPipe, "named pipe closed"));
            }
            let mut header = [0_u8; 4];
            let mut bytes_read = 0_u32;
            let mut bytes_available = 0_u32;
            let succeeded = unsafe {
                PeekNamedPipe(
                    self.inner.as_raw_handle(),
                    header.as_mut_ptr().cast(),
                    header.len() as u32,
                    &mut bytes_read,
                    &mut bytes_available,
                    ptr::null_mut(),
                )
            };
            if succeeded == 0 {
                return Err(Error::last_os_error());
            }
            // Wait for the header only. The payload may exceed the pipe's
            // buffer; reading it incrementally lets the writer make progress.
            if bytes_read == header.len() as u32 {
                return Ok(());
            }
            if Instant::now() >= deadline {
                return Err(Error::new(
                    ErrorKind::TimedOut,
                    format!(
                        "named pipe response timed out after {}ms",
                        timeout.as_millis()
                    ),
                ));
            }
            thread::sleep(Duration::from_millis(5));
        }
    }

    pub fn shutdown_both(&self) -> IoResult<()> {
        self.closed.store(true, Ordering::Release);
        Ok(())
    }
}

impl Read for LocalIpcStream {
    fn read(&mut self, buffer: &mut [u8]) -> IoResult<usize> {
        if buffer.is_empty() {
            return Ok(0);
        }
        let timeout = self.read_timeout_ms.load(Ordering::Relaxed);
        let started = Instant::now();
        loop {
            if self.closed.load(Ordering::Acquire) {
                return Ok(0);
            }
            let mut available = 0_u32;
            let succeeded = unsafe {
                PeekNamedPipe(
                    self.inner.as_raw_handle(),
                    ptr::null_mut(),
                    0,
                    ptr::null_mut(),
                    &mut available,
                    ptr::null_mut(),
                )
            };
            if succeeded == 0 {
                let error = Error::last_os_error();
                if matches!(
                    error.raw_os_error(),
                    Some(code)
                        if code == ERROR_BROKEN_PIPE as i32
                            || code == ERROR_PIPE_NOT_CONNECTED as i32
                            || code == ERROR_NO_DATA as i32
                ) {
                    return Ok(0);
                }
                return Err(error);
            }
            if available != 0 {
                let readable = buffer.len().min(available as usize);
                return self.inner.read(&mut buffer[..readable]);
            }
            if timeout != 0 && started.elapsed() >= Duration::from_millis(timeout) {
                return Err(Error::new(ErrorKind::TimedOut, "named pipe read timed out"));
            }
            thread::sleep(Duration::from_millis(1));
        }
    }
}

impl Write for LocalIpcStream {
    fn write(&mut self, buffer: &[u8]) -> IoResult<usize> {
        if self.closed.load(Ordering::Acquire) {
            return Err(Error::new(ErrorKind::BrokenPipe, "named pipe closed"));
        }
        self.inner.write(buffer)
    }

    fn flush(&mut self) -> IoResult<()> {
        self.inner.flush()
    }
}

fn accept_loop(path: PathBuf, first: File, sender: Sender<IoResult<File>>, private: bool) {
    let mut pending = first;
    loop {
        match connect_pipe(pending) {
            Ok(connected) => {
                if sender.send(Ok(connected)).is_err() {
                    return;
                }
            }
            Err(error) if error.raw_os_error() == Some(ERROR_NO_DATA as i32) => {}
            Err(error) => {
                let _ = sender.send(Err(error));
                return;
            }
        }

        pending = match create_pipe_instance(&path, private) {
            Ok(file) => file,
            Err(error) => {
                let _ = sender.send(Err(error));
                return;
            }
        };
    }
}

fn connect_pipe(file: File) -> IoResult<File> {
    let connected = unsafe { ConnectNamedPipe(file.as_raw_handle(), ptr::null_mut()) };
    if connected != 0 {
        return Ok(file);
    }

    let error = Error::last_os_error();
    if error.raw_os_error() == Some(ERROR_PIPE_CONNECTED as i32) {
        Ok(file)
    } else {
        Err(error)
    }
}

fn create_pipe_instance(path: &Path, private: bool) -> IoResult<File> {
    let name = wide_path(path);
    if private {
        return private_pipe::create(&name);
    }
    let handle = unsafe {
        CreateNamedPipeW(
            name.as_ptr(),
            PIPE_ACCESS_DUPLEX,
            PIPE_TYPE_BYTE | PIPE_READMODE_BYTE | PIPE_WAIT,
            PIPE_UNLIMITED_INSTANCES,
            64 * 1024,
            64 * 1024,
            0,
            ptr::null(),
        )
    };
    if handle == INVALID_HANDLE_VALUE {
        return Err(Error::last_os_error());
    }
    Ok(unsafe { File::from_raw_handle(handle) })
}

fn wide_path(path: &Path) -> Vec<u16> {
    path.as_os_str().encode_wide().chain(Some(0)).collect()
}
