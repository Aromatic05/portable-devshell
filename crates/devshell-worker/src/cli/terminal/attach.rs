//! Attach does not own the child. Closing this client only closes its stream.
#[cfg(windows)]
use std::io::Read;
use std::io::{self, IsTerminal, Write};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::time::{Duration, Instant};

use base64::{Engine, engine::general_purpose::STANDARD};
use serde_json::{Value, json};

use crate::capability::process::client::ProcessHostClient;
use crate::capability::rpc::codec;
use crate::capability::rpc::error::RpcError;
use crate::transport::endpoint::channel::LocalIpcStream;

const IO_TIMEOUT: Duration = Duration::from_secs(5);
const DETACH: u8 = 0x1d;
const CHORD_TIMEOUT: Duration = Duration::from_millis(800);
const POLL_SLICE: Duration = Duration::from_millis(50);
const OBSERVE_HINT_COOLDOWN: Duration = Duration::from_secs(2);
const MAX_GAP_RECONNECTS: u32 = 5;
const GAP_WINDOW: Duration = Duration::from_secs(2);

struct TerminalMode {
    #[cfg(windows)]
    saved_console: Option<platform::WindowsConsoleState>,
}

impl TerminalMode {
    fn enter() -> Result<Self, String> {
        crossterm::terminal::enable_raw_mode().map_err(|error| error.to_string())?;
        #[cfg(windows)]
        let mut guard = Self {
            saved_console: None,
        };
        #[cfg(not(windows))]
        let guard = Self {};
        #[cfg(windows)]
        {
            guard.saved_console = Some(platform::enable_vt_and_utf8()?);
        }
        Ok(guard)
    }
}

impl Drop for TerminalMode {
    fn drop(&mut self) {
        let mut stdout = io::stdout();
        let _ = stdout.write_all(
            b"\x1b]0;\x07\x1b[0m\x1b[?25h\x1b[?1l\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?2004l\x1b[?1049l",
        );
        let _ = stdout.flush();
        #[cfg(windows)]
        if let Some(state) = self.saved_console {
            platform::restore_console(state);
        }
        let _ = crossterm::terminal::disable_raw_mode();
    }
}

enum InputEvent {
    Bytes(Vec<u8>),
    Eof,
    Error(String),
}

enum StreamEvent {
    Output(Value),
    Error { code: String, message: String },
    Eof,
}

#[derive(Debug, Eq, PartialEq)]
enum LoopAction {
    Continue,
    Detach,
    ToggleTakeover,
}

#[derive(Debug, Eq, PartialEq)]
enum ChordStatus {
    Clear,
    Note(&'static str),
}

#[derive(Debug, Eq, PartialEq)]
struct ChordOutput {
    forward: Vec<u8>,
    action: LoopAction,
    status: Option<ChordStatus>,
    observe_blocked: bool,
}

#[derive(Default)]
struct ChordParser {
    pending_escape: Option<Instant>,
}

impl ChordParser {
    fn new() -> Self {
        Self {
            pending_escape: None,
        }
    }

    fn poll_timeout(&mut self, now: Instant) -> LoopAction {
        if let Some(since) = self.pending_escape
            && now.saturating_duration_since(since) >= CHORD_TIMEOUT
        {
            self.pending_escape = None;
            return LoopAction::Detach;
        }
        LoopAction::Continue
    }

    fn feed(&mut self, bytes: &[u8], controlling: bool, now: Instant) -> ChordOutput {
        let mut forward = Vec::new();
        let mut status = None;
        let mut observe_blocked = false;

        for &byte in bytes {
            if self.pending_escape.is_some() {
                self.pending_escape = None;
                match byte {
                    b'd' | b'D' | DETACH => {
                        return ChordOutput {
                            forward,
                            action: LoopAction::Detach,
                            status,
                            observe_blocked,
                        };
                    }
                    b't' | b'T' => {
                        return ChordOutput {
                            forward,
                            action: LoopAction::ToggleTakeover,
                            status,
                            observe_blocked,
                        };
                    }
                    b']' => {
                        if controlling {
                            forward.push(DETACH);
                        }
                        status = Some(ChordStatus::Clear);
                    }
                    _ => {
                        status = Some(ChordStatus::Note(
                            "Ctrl+] d: detach · t: toggle control · ]: send ^]",
                        ));
                    }
                }
                continue;
            }

            if byte == DETACH {
                self.pending_escape = Some(now);
                status = Some(ChordStatus::Note(
                    "Ctrl+] waiting: d detach · t toggle · ] send ^]",
                ));
                continue;
            }

            if controlling {
                forward.push(byte);
            } else {
                observe_blocked = true;
            }
        }

        ChordOutput {
            forward,
            action: LoopAction::Continue,
            status,
            observe_blocked,
        }
    }
}

struct ActiveSubscription {
    client: ProcessHostClient,
    id: String,
    controller: Option<String>,
    pty_size: (u16, u16),
    events: Receiver<StreamEvent>,
    closer: LocalIpcStream,
}

impl Drop for ActiveSubscription {
    fn drop(&mut self) {
        if let Some(controller) = self.controller.as_deref() {
            let _ = self.client.call(
                "process.v1.releaseControl",
                json!({"id": self.id, "controller": controller}),
                IO_TIMEOUT,
            );
        }
        let _ = self.closer.shutdown_both();
    }
}

impl ActiveSubscription {
    fn open(
        client: ProcessHostClient,
        id: String,
        label: &str,
        takeover: bool,
        local_size: (u16, u16),
    ) -> Result<Self, RpcError> {
        let (first, mut stream) = client.subscribe_rpc(&id, takeover)?;
        let controller = first["controller"].as_str().map(str::to_owned);
        let closer = match stream.try_clone() {
            Ok(closer) => closer,
            Err(error) => {
                if let Some(ctrl) = controller.as_deref() {
                    let _ = client.call(
                        "process.v1.releaseControl",
                        json!({"id": id, "controller": ctrl}),
                        IO_TIMEOUT,
                    );
                }
                let _ = stream.shutdown_both();
                return Err(RpcError::new(
                    "process.ioFailed",
                    format!("failed to clone terminal stream: {error}"),
                ));
            }
        };
        let screen = &first["screen"];
        let pty_size = (
            screen["cols"].as_u64().unwrap_or(120) as u16,
            screen["rows"].as_u64().unwrap_or(36) as u16,
        );

        let (tx, events) = mpsc::sync_channel(32);
        std::thread::spawn(move || {
            loop {
                match codec::read_response(&mut stream) {
                    Ok(Some(response)) => {
                        let event = if response.ok {
                            match response.result {
                                Some(value) => StreamEvent::Output(value),
                                None => StreamEvent::Error {
                                    code: "process.internal".into(),
                                    message: "empty Process Host response".into(),
                                },
                            }
                        } else {
                            match response.error {
                                Some(error) => StreamEvent::Error {
                                    code: error.code,
                                    message: error.message,
                                },
                                None => StreamEvent::Error {
                                    code: "process.internal".into(),
                                    message: "Process Host stream rejected".into(),
                                },
                            }
                        };
                        if tx.send(event).is_err() {
                            break;
                        }
                    }
                    Ok(None) => {
                        let _ = tx.send(StreamEvent::Eof);
                        break;
                    }
                    Err(error) => {
                        let _ = tx.send(StreamEvent::Error {
                            code: "process.ioFailed".into(),
                            message: error,
                        });
                        break;
                    }
                }
            }
        });

        // Build the RAII subscription immediately so any early error below
        // (e.g. restore I/O or initial resize failure) still releases control
        // and shuts down the stream reader cleanly.
        let mut sub = Self {
            client,
            id,
            controller,
            pty_size,
            events,
            closer,
        };

        let restore = screen["restore"]
            .as_str()
            .ok_or_else(|| RpcError::new("process.internal", "missing terminal restore state"))?;
        let mut stdout = io::stdout();
        stdout.write_all(restore.as_bytes()).map_err(io_rpc_error)?;
        if let Some(ctrl) = sub.controller.as_deref()
            && first["process"]["state"].as_str() == Some("running")
        {
            resize_rpc(&sub.client, &sub.id, local_size, ctrl)?;
            sub.pty_size = local_size;
        }
        write_status_title(
            &mut stdout,
            label,
            sub.controller.is_some(),
            sub.pty_size,
            None,
        )
        .map_err(|message| RpcError::new("process.ioFailed", message))?;
        stdout.flush().map_err(io_rpc_error)?;

        Ok(sub)
    }
}

pub(super) fn run(
    client: ProcessHostClient,
    id: &str,
    label: &str,
    tty: bool,
    takeover: bool,
) -> Result<(), String> {
    if !tty {
        return watch_pipe(client, id);
    }
    if !io::stdin().is_terminal() || !io::stdout().is_terminal() {
        return Err("PTY attach requires an interactive terminal".into());
    }
    let mut detached = false;
    {
        let _mode = TerminalMode::enter()?;
        let mut size = crossterm::terminal::size().map_err(io_error)?;
        let mut sub = Some(
            ActiveSubscription::open(client.clone(), id.to_owned(), label, takeover, size)
                .map_err(format_rpc_error)?,
        );

        #[cfg(windows)]
        let input_rx = {
            let (input_tx, input_rx) = mpsc::sync_channel(32);
            std::thread::spawn(move || {
                let mut input = io::stdin().lock();
                let mut buffer = [0u8; 4096];
                loop {
                    match input.read(&mut buffer) {
                        Ok(0) => {
                            let _ = input_tx.send(InputEvent::Eof);
                            break;
                        }
                        Ok(n) => {
                            if input_tx
                                .send(InputEvent::Bytes(buffer[..n].to_vec()))
                                .is_err()
                            {
                                break;
                            }
                        }
                        Err(error) if error.kind() == io::ErrorKind::Interrupted => continue,
                        Err(error) => {
                            let _ = input_tx.send(InputEvent::Error(error.to_string()));
                            break;
                        }
                    }
                }
            });
            input_rx
        };

        let mut chords = ChordParser::new();
        let mut last_observe_hint: Option<Instant> = None;
        let mut gap_count: u32 = 0;
        let mut gap_window_start = Instant::now();
        let mut stdout = io::stdout();

        let result: Result<(), String> = loop {
            // 1. Drain any pending stdin events first for snappy interactive feel.
            let mut action = LoopAction::Continue;
            loop {
                #[cfg(unix)]
                let input_event = poll_terminal_input();
                #[cfg(windows)]
                let input_event = input_rx.try_recv().ok();
                let Some(input_event) = input_event else {
                    break;
                };
                match input_event {
                    InputEvent::Bytes(bytes) => {
                        let active = sub.as_ref().expect("active subscription");
                        action = handle_input_bytes(
                            &client,
                            id,
                            label,
                            &bytes,
                            active,
                            &mut chords,
                            &mut last_observe_hint,
                            &mut stdout,
                        )?;
                        if action != LoopAction::Continue {
                            break;
                        }
                    }
                    InputEvent::Eof => {
                        action = LoopAction::Detach;
                        break;
                    }
                    InputEvent::Error(message) => {
                        return Err(message);
                    }
                }
            }

            match action {
                LoopAction::Detach => {
                    detached = true;
                    break Ok(());
                }
                LoopAction::ToggleTakeover => {
                    let want_takeover = sub
                        .as_ref()
                        .is_some_and(|active| active.controller.is_none());
                    // Drop the current subscription first so its control lease is
                    // released and its reader stream is shut down before reopening.
                    drop(sub.take());
                    match ActiveSubscription::open(
                        client.clone(),
                        id.to_owned(),
                        label,
                        want_takeover,
                        size,
                    ) {
                        Ok(next) => {
                            sub = Some(next);
                            continue;
                        }
                        Err(error) if want_takeover && error.code == "process.controlOwned" => {
                            // Another participant holds control; fall back cleanly to observe mode.
                            let next = ActiveSubscription::open(
                                client.clone(),
                                id.to_owned(),
                                label,
                                false,
                                size,
                            )
                            .map_err(format_rpc_error)?;
                            let pty_size = next.pty_size;
                            sub = Some(next);
                            let _ = stdout.write_all(b"\x07");
                            let _ = write_status_title(
                                &mut stdout,
                                label,
                                false,
                                pty_size,
                                Some("takeover busy"),
                            );
                            let _ = stdout.flush();
                            continue;
                        }
                        Err(error) => return Err(format_rpc_error(error)),
                    }
                }
                LoopAction::Continue => {}
            }

            if chords.poll_timeout(Instant::now()) == LoopAction::Detach {
                detached = true;
                break Ok(());
            }

            // 2. Poll stream output with a short timeout so resize & chord timeout stay responsive.
            let stream_event = sub
                .as_ref()
                .expect("active subscription")
                .events
                .recv_timeout(POLL_SLICE);
            match stream_event {
                Ok(StreamEvent::Output(value)) => {
                    for frame in value["frames"]
                        .as_array()
                        .ok_or("missing raw terminal frames")?
                    {
                        let data = STANDARD
                            .decode(
                                frame["dataBase64"]
                                    .as_str()
                                    .ok_or("missing terminal bytes")?,
                            )
                            .map_err(|error| error.to_string())?;
                        stdout.write_all(&data).map_err(io_error)?;
                    }
                    stdout.flush().map_err(io_error)?;
                }
                Ok(StreamEvent::Error { code, message }) if code == "stream.gap" => {
                    if gap_window_start.elapsed() > GAP_WINDOW {
                        gap_window_start = Instant::now();
                        gap_count = 0;
                    }
                    gap_count += 1;
                    if gap_count > MAX_GAP_RECONNECTS {
                        return Err(format!("{code}: {message}"));
                    }
                    let was_takeover = sub
                        .as_ref()
                        .is_some_and(|active| active.controller.is_some());
                    drop(sub.take());
                    sub = Some(
                        ActiveSubscription::open(
                            client.clone(),
                            id.to_owned(),
                            label,
                            was_takeover,
                            size,
                        )
                        .map_err(format_rpc_error)?,
                    );
                }
                Ok(StreamEvent::Error { code, message }) => {
                    return Err(format!("{code}: {message}"));
                }
                Ok(StreamEvent::Eof) => break Ok(()),
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => {
                    return Err("Process Host stream disconnected".into());
                }
            }

            let current = crossterm::terminal::size().map_err(io_error)?;
            if size != current {
                if let Some(active) = sub.as_mut()
                    && let Some(controller) = active.controller.as_deref()
                {
                    resize_rpc(&client, id, current, controller).map_err(format_rpc_error)?;
                    active.pty_size = current;
                }
                size = current;
            }
        };

        drop(sub);
        result?;
    }
    if detached {
        eprintln!("[detached from {label} — session still running]");
    }
    Ok(())
}

// Unix terminal input can be polled in the attach loop. In particular, do
// not leave a blocking tty read outstanding when restoring and closing it.
#[cfg(unix)]
fn poll_terminal_input() -> Option<InputEvent> {
    use nix::libc;

    let mut fd = libc::pollfd {
        fd: libc::STDIN_FILENO,
        events: libc::POLLIN,
        revents: 0,
    };
    let ready = unsafe { libc::poll(&mut fd, 1, 0) };
    if ready == 0 {
        return None;
    }
    if ready < 0 {
        let error = io::Error::last_os_error();
        return (error.kind() != io::ErrorKind::Interrupted)
            .then(|| InputEvent::Error(error.to_string()));
    }
    let mut buffer = [0u8; 4096];
    // Read the descriptor itself: std::io::Stdin's buffer could otherwise
    // hold bytes which the next poll of the kernel descriptor cannot see.
    match nix::unistd::read(io::stdin(), &mut buffer) {
        Ok(0) => Some(InputEvent::Eof),
        Ok(n) => Some(InputEvent::Bytes(buffer[..n].to_vec())),
        Err(nix::errno::Errno::EINTR | nix::errno::Errno::EAGAIN) => None,
        Err(error) => Some(InputEvent::Error(error.to_string())),
    }
}

#[allow(clippy::too_many_arguments)]
fn handle_input_bytes(
    client: &ProcessHostClient,
    id: &str,
    label: &str,
    bytes: &[u8],
    sub: &ActiveSubscription,
    chords: &mut ChordParser,
    last_observe_hint: &mut Option<Instant>,
    stdout: &mut io::Stdout,
) -> Result<LoopAction, String> {
    let controlling = sub.controller.is_some();
    let now = Instant::now();
    let output = chords.feed(bytes, controlling, now);

    if !output.forward.is_empty()
        && let Some(controller) = sub.controller.as_deref()
    {
        client.call(
            "process.v1.input",
            json!({
                "id": id,
                "dataBase64": STANDARD.encode(&output.forward),
                "controller": controller
            }),
            IO_TIMEOUT,
        )?;
    }

    if let Some(status) = output.status {
        let note = match status {
            ChordStatus::Clear => None,
            ChordStatus::Note(note) => Some(note),
        };
        let _ = write_status_title(stdout, label, controlling, sub.pty_size, note);
        let _ = stdout.flush();
    } else if output.observe_blocked
        && last_observe_hint.is_none_or(|t| t.elapsed() >= OBSERVE_HINT_COOLDOWN)
    {
        *last_observe_hint = Some(now);
        let _ = stdout.write_all(b"\x07");
        let _ = write_status_title(
            stdout,
            label,
            false,
            sub.pty_size,
            Some("read-only · press Ctrl+] t to take control"),
        );
        let _ = stdout.flush();
    }

    Ok(output.action)
}

fn write_status_title(
    stdout: &mut io::Stdout,
    label: &str,
    controlling: bool,
    (cols, rows): (u16, u16),
    note: Option<&str>,
) -> Result<(), String> {
    let title = match (controlling, note) {
        (true, Some(note)) => format!("[CONTROL] {label} · {note}"),
        (true, None) => format!("[CONTROL] {label} · Ctrl+] t: release · Ctrl+] d: detach"),
        (false, Some(note)) => format!("[OBSERVE] {label} ({cols}x{rows}) · {note}"),
        (false, None) => {
            format!("[OBSERVE] {label} ({cols}x{rows}) · Ctrl+] t: takeover · Ctrl+] d: detach")
        }
    };
    write!(stdout, "\x1b]0;{title}\x07").map_err(io_error)
}

fn resize_rpc(
    client: &ProcessHostClient,
    id: &str,
    (cols, rows): (u16, u16),
    controller: &str,
) -> Result<(), RpcError> {
    client.call_rpc(
        "process.v1.resize",
        json!({"id": id, "cols": cols, "rows": rows, "controller": controller}),
        IO_TIMEOUT,
    )?;
    Ok(())
}

fn watch_pipe(client: ProcessHostClient, id: &str) -> Result<(), String> {
    let mut seq = 0;
    loop {
        let page = client.call(
            "process.v1.read",
            json!({"id": id, "fromSeq": seq, "waitMs": 1000}),
            IO_TIMEOUT,
        )?;
        if page["gap"] == true {
            eprintln!("Earlier output is no longer retained.");
        }
        for frame in page["frames"].as_array().ok_or("invalid output page")? {
            let bytes = STANDARD
                .decode(frame["dataBase64"].as_str().ok_or("missing output bytes")?)
                .map_err(|error| error.to_string())?;
            if frame["channel"] == "stderr" {
                io::stderr().write_all(&bytes).map_err(io_error)?;
                io::stderr().flush().map_err(io_error)?;
            } else {
                io::stdout().write_all(&bytes).map_err(io_error)?;
                io::stdout().flush().map_err(io_error)?;
            }
            seq = frame["seq"].as_u64().ok_or("missing output sequence")?;
        }
        if page["process"]["state"] != "running" && seq >= page["latestSeq"].as_u64().unwrap_or(seq)
        {
            return Ok(());
        }
    }
}

fn io_error(error: io::Error) -> String {
    error.to_string()
}

fn io_rpc_error(error: io::Error) -> RpcError {
    RpcError::new("process.ioFailed", error.to_string())
}

fn format_rpc_error(error: RpcError) -> String {
    format!("{}: {}", error.code, error.message)
}

#[cfg(windows)]
mod platform {
    use windows_sys::Win32::Globalization::CP_UTF8;
    use windows_sys::Win32::System::Console::{
        ENABLE_VIRTUAL_TERMINAL_INPUT, GetConsoleCP, GetConsoleMode, GetConsoleOutputCP,
        GetStdHandle, STD_INPUT_HANDLE, SetConsoleCP, SetConsoleMode, SetConsoleOutputCP,
    };

    #[derive(Clone, Copy)]
    pub struct WindowsConsoleState {
        input_mode: u32,
        input_cp: u32,
        output_cp: u32,
    }

    pub fn enable_vt_and_utf8() -> Result<WindowsConsoleState, String> {
        unsafe {
            let handle = GetStdHandle(STD_INPUT_HANDLE);
            let mut mode = 0;
            if GetConsoleMode(handle, &mut mode) == 0
                || SetConsoleMode(handle, mode | ENABLE_VIRTUAL_TERMINAL_INPUT) == 0
            {
                return Err(std::io::Error::last_os_error().to_string());
            }
            let input_cp = GetConsoleCP();
            let output_cp = GetConsoleOutputCP();
            let _ = SetConsoleCP(CP_UTF8);
            let _ = SetConsoleOutputCP(CP_UTF8);
            Ok(WindowsConsoleState {
                input_mode: mode,
                input_cp,
                output_cp,
            })
        }
    }

    pub fn restore_console(state: WindowsConsoleState) {
        unsafe {
            let handle = GetStdHandle(STD_INPUT_HANDLE);
            let _ = SetConsoleMode(handle, state.input_mode);
            if state.input_cp != 0 {
                let _ = SetConsoleCP(state.input_cp);
            }
            if state.output_cp != 0 {
                let _ = SetConsoleOutputCP(state.output_cp);
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normal_passthrough_in_control_and_observe_modes() {
        let mut parser = ChordParser::new();
        let now = Instant::now();

        let control = parser.feed(b"ls -la\r", true, now);
        assert_eq!(control.forward, b"ls -la\r");
        assert_eq!(control.action, LoopAction::Continue);
        assert_eq!(control.status, None);
        assert!(!control.observe_blocked);
        assert_eq!(
            parser.poll_timeout(now + CHORD_TIMEOUT),
            LoopAction::Continue
        );

        let observe = parser.feed(b"ls -la\r", false, now);
        assert!(observe.forward.is_empty());
        assert_eq!(observe.action, LoopAction::Continue);
        assert_eq!(observe.status, None);
        assert!(observe.observe_blocked);
    }

    #[test]
    fn ctrl_bracket_chords_detach_toggle_and_literal_escape() {
        let now = Instant::now();

        for seq in [b"pre\x1dd".as_slice(), b"pre\x1dD", b"pre\x1d\x1d"] {
            let mut parser = ChordParser::new();
            let out = parser.feed(seq, true, now);
            assert_eq!(out.forward, b"pre");
            assert_eq!(out.action, LoopAction::Detach);
        }

        for seq in [b"pre\x1dt".as_slice(), b"pre\x1dT"] {
            let mut parser = ChordParser::new();
            let out = parser.feed(seq, true, now);
            assert_eq!(out.forward, b"pre");
            assert_eq!(out.action, LoopAction::ToggleTakeover);
        }

        // Toggle also works while observing.
        let mut observe_parser = ChordParser::new();
        let out = observe_parser.feed(b"\x1dt", false, now);
        assert!(out.forward.is_empty());
        assert_eq!(out.action, LoopAction::ToggleTakeover);

        // Ctrl+] ] sends literal 0x1d in control mode and clears status note.
        let mut lit_parser = ChordParser::new();
        let out = lit_parser.feed(b"a\x1d]b", true, now);
        assert_eq!(out.forward, b"a\x1db");
        assert_eq!(out.action, LoopAction::Continue);
        assert_eq!(out.status, Some(ChordStatus::Clear));

        // Ctrl+] ] in observe mode drops literal 0x1d but clears status note.
        let mut lit_observe = ChordParser::new();
        let out = lit_observe.feed(b"\x1d]", false, now);
        assert!(out.forward.is_empty());
        assert_eq!(out.action, LoopAction::Continue);
        assert_eq!(out.status, Some(ChordStatus::Clear));
    }

    #[test]
    fn ctrl_bracket_split_reads_and_unknown_second_key() {
        let now = Instant::now();

        // Split read for detach: first read ends in Ctrl+], second read has 'd'.
        let mut parser = ChordParser::new();
        let first = parser.feed(b"hello\x1d", true, now);
        assert_eq!(first.forward, b"hello");
        assert_eq!(first.action, LoopAction::Continue);
        assert!(matches!(first.status, Some(ChordStatus::Note(_))));

        let second = parser.feed(b"d", true, now + Duration::from_millis(100));
        assert!(second.forward.is_empty());
        assert_eq!(second.action, LoopAction::Detach);

        // Split read for literal ^] followed by normal text.
        let mut lit = ChordParser::new();
        let _ = lit.feed(b"\x1d", true, now);
        let second = lit.feed(b"]tail", true, now + Duration::from_millis(50));
        assert_eq!(second.forward, b"\x1dtail");
        assert_eq!(second.action, LoopAction::Continue);
        assert_eq!(second.status, Some(ChordStatus::Clear));

        // Split read with unknown chord key emits help note and keeps forwarding trailing bytes.
        let mut unknown = ChordParser::new();
        let _ = unknown.feed(b"\x1d", true, now);
        let second = unknown.feed(b"xok", true, now + Duration::from_millis(50));
        assert_eq!(second.forward, b"ok");
        assert_eq!(second.action, LoopAction::Continue);
        assert_eq!(
            second.status,
            Some(ChordStatus::Note(
                "Ctrl+] d: detach · t: toggle control · ]: send ^]",
            ))
        );
    }

    #[test]
    fn ctrl_bracket_timeout_flushes_to_detach_only_after_chord_timeout() {
        let now = Instant::now();
        let mut parser = ChordParser::new();

        let out = parser.feed(b"\x1d", true, now);
        assert_eq!(out.action, LoopAction::Continue);
        assert_eq!(
            parser.poll_timeout(now + CHORD_TIMEOUT - Duration::from_millis(1)),
            LoopAction::Continue
        );
        assert_eq!(parser.poll_timeout(now + CHORD_TIMEOUT), LoopAction::Detach);
        // Pending escape is cleared once fired.
        assert_eq!(
            parser.poll_timeout(now + CHORD_TIMEOUT + Duration::from_secs(1)),
            LoopAction::Continue
        );
    }
}
