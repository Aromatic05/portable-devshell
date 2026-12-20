use super::*;
use crate::capability::terminal::TerminalCommandInput;

type KillHook = Mutex<Option<Box<dyn Fn() -> Result<(), String> + Send>>>;

struct CallbackChild {
    on_kill: KillHook,
}

impl CallbackChild {
    fn new(on_kill: impl Fn() -> Result<(), String> + Send + 'static) -> Self {
        Self {
            on_kill: Mutex::new(Some(Box::new(on_kill))),
        }
    }
}

impl TerminalChild for CallbackChild {
    fn kill(&self) -> Result<(), String> {
        if let Some(callback) = self.on_kill.lock().unwrap().as_ref() {
            callback()
        } else {
            Ok(())
        }
    }

    fn resize(&self, _cols: u16, _rows: u16) -> Result<(), String> {
        Ok(())
    }

    fn wait(&self) -> Result<(i32, i32), String> {
        Ok((0, 0))
    }
}

fn test_process(tty: bool, control: Control) -> Arc<ManagedProcess> {
    let root = crate::testing::temp_dir();
    let captures = Captures::new(root.path(), Arc::new(CaptureBudget::default())).unwrap();
    // Keep the temp dir alive only long enough to create empty captures.
    let screen = tty.then(|| TerminalScreen::new(80, 24).unwrap());
    Arc::new(ManagedProcess {
        id: "process-00000000-0000-0000-0000-000000000001".into(),
        tty,
        interactive: tty,
        persistent: false,
        name: None,
        cwd: None,
        command: None,
        closed: AtomicBool::new(false),
        control: Mutex::new(Arc::new(control)),
        workspace: None,
        provenance: None,
        timed_out: AtomicBool::new(false),
        state: Mutex::new(State {
            output: OutputJournal::default(),
            captures,
            screen,
            controller: None,
            control_seq: 0,
            version: 1,
            created_at_ms: 0,
            shell_generation: 0,
            input: None,
            completion: None,
            on_exit: None,
        }),
        changed: Condvar::new(),
    })
}

#[test]
fn descriptor_recovers_safely_from_poisoned_state_lock() {
    let process = test_process(true, Control::Pty(Box::new(CallbackChild::new(|| Ok(())))));
    let poisoned_ref = Arc::clone(&process);
    let _ = std::thread::spawn(move || {
        let _guard = poisoned_ref.state.lock().unwrap();
        panic!("simulated mutex poison");
    })
    .join();
    assert!(process.state.is_poisoned());

    let descriptor = process.descriptor();
    assert_eq!(descriptor.state, "failed");
    assert_eq!(descriptor.error_code, Some("process.internal"));
    assert_eq!(
        descriptor.terminal.as_ref().map(|t| t.state.as_str()),
        Some("exited")
    );
}

#[test]
fn non_pty_stdin_closed_error_is_protocol_scoped() {
    let process = test_process(
        false,
        Control::Pipe {
            pid: 0,
            exit: Arc::new(ExitLatch::default()),
        },
    );
    let err = process.input(b"hi\n", None, None).unwrap_err();
    assert_eq!(err.code, "process.stdinClosed");
    assert!(!err.message.contains("task_manage"));
    assert!(!err.message.contains("bash_run"));
}

#[test]
fn terminal_resize_notifies_waiters_and_bumps_version() {
    let process = test_process(true, Control::Pty(Box::new(CallbackChild::new(|| Ok(())))));
    let waiter = Arc::clone(&process);
    let (ready_tx, ready_rx) = std::sync::mpsc::channel();
    let handle = std::thread::spawn(move || {
        let state = waiter.state.lock().unwrap();
        ready_tx.send(()).unwrap();
        let (state, timed_out) = waiter
            .changed
            .wait_timeout_while(state, Duration::from_secs(2), |state| state.version == 1)
            .unwrap();
        (state.version, timed_out.timed_out())
    });
    ready_rx.recv().unwrap();
    // Give waiter thread a moment to enter condvar wait.
    std::thread::sleep(Duration::from_millis(20));

    let result = process
        .terminal_resize(
            TerminalCommandInput {
                terminal_id: process.id.clone(),
                generation: 1,
                version: 1,
                client_seq: 1,
                controller: None,
            },
            100,
            40,
        )
        .unwrap();
    assert_eq!(result["version"], 2);

    let (observed_version, timed_out) = handle.join().unwrap();
    assert_eq!(observed_version, 2);
    assert!(!timed_out, "terminal_resize must wake condvar waiters");
}

#[test]
fn terminal_kill_releases_state_lock_before_calling_control_kill() {
    let lock_was_free = Arc::new(AtomicBool::new(false));
    let process = test_process(true, Control::Pty(Box::new(CallbackChild::new(|| Ok(())))));
    let probe_process = Arc::downgrade(&process);
    let probe_flag = Arc::clone(&lock_was_free);
    *process.control.lock().unwrap() =
        Arc::new(Control::Pty(Box::new(CallbackChild::new(move || {
            if let Some(proc_ref) = probe_process.upgrade()
                && proc_ref.state.try_lock().is_ok()
            {
                probe_flag.store(true, Ordering::Release);
            }
            Ok(())
        }))));

    let descriptor = process
        .terminal_kill(TerminalCommandInput {
            terminal_id: process.id.clone(),
            generation: 1,
            version: 1,
            client_seq: 1,
            controller: None,
        })
        .unwrap();
    assert_eq!(descriptor.terminal_id, process.id);
    assert!(
        lock_was_free.load(Ordering::Acquire),
        "terminal_kill must drop state lock before calling control.kill()"
    );
}
