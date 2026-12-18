use super::EchoFilter;

#[test]
fn echo_filter_ignores_echo_and_ansi_until_real_output_arrives() {
    let mut filter = EchoFilter::new("sleep 0.3; echo done\n");
    assert!(!filter.observe(b"\x1b[?2004l"));
    assert!(!filter.observe(b"sleep 0.3; "));
    assert!(!filter.observe(b"\x1b[32mecho done\x1b[0m\r\n"));
    assert!(filter.observe(b"done\r\n"));
    assert!(filter.observe(b""));
}

#[test]
fn echo_filter_triggers_immediately_when_echo_is_disabled() {
    let mut filter = EchoFilter::new("go\n");
    assert!(filter.observe(b"tick\r\n"));
}

#[test]
fn echo_filter_handles_bare_carriage_return_submission() {
    let mut filter = EchoFilter::new("\r");
    assert!(!filter.observe(b"\r\n"));
    assert!(filter.observe(b"$ "));
}
