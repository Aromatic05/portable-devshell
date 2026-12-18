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
