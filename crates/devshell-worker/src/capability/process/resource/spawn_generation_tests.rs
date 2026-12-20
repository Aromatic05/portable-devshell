use super::*;
use crate::capability::process::output::CaptureBudget;

#[test]
fn old_reader_drains_output_without_replies_crossing_shell_generation() {
    let root = crate::testing::temp_dir();
    let (old_tx, old_rx) = mpsc::sync_channel(32);
    let (new_tx, new_rx) = mpsc::sync_channel(32);
    let mut state = State {
        output: OutputJournal::default(),
        captures: Captures::new(root.path(), Arc::new(CaptureBudget::default())).unwrap(),
        screen: Some(TerminalScreen::new(80, 24).unwrap()),
        controller: None,
        control_seq: 0,
        version: 1,
        created_at_ms: 0,
        shell_generation: 0,
        input: Some(old_tx),
        completion: None,
        on_exit: None,
    };
    assert_eq!(state.advance_shell(new_tx), 1);
    assert!(matches!(
        old_rx.try_recv(),
        Err(mpsc::TryRecvError::Disconnected)
    ));
    let query = b"\x1b[5n";
    state.record_output(0, OutputChannel::Terminal, query);
    assert!(matches!(new_rx.try_recv(), Err(mpsc::TryRecvError::Empty)));
    assert_eq!(state.captures.snapshot().stdout.source_bytes, query.len());
    state.record_output(1, OutputChannel::Terminal, query);
    assert_eq!(new_rx.try_recv().unwrap(), b"\x1b[0n");
    assert_eq!(
        state.captures.snapshot().stdout.source_bytes,
        query.len() * 2
    );
}
