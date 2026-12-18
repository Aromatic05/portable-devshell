use super::*;

#[test]
fn screen_tracks_visible_grid_cursor_and_alternate_buffer() {
    let mut screen = TerminalScreen::new(80, 24).unwrap();
    screen.process(b"primary\x1b[?1049h\x1b[2J\x1b[H\x1b[31mALT\x1b[0m\x1b[3;4H");
    let alternate = screen.snapshot(1);
    assert!(alternate.alternate_screen);
    assert_eq!(alternate.text.trim(), "ALT");
    assert_eq!((alternate.cursor_row, alternate.cursor_col), (2, 3));

    let mut viewport = TerminalScreen::new(80, 24).unwrap();
    viewport.process(alternate.formatted.as_bytes());
    let rendered = viewport.snapshot(1);
    assert_eq!(rendered.text, alternate.text);
    assert_eq!((rendered.cursor_row, rendered.cursor_col), (2, 3));
    assert_eq!(
        viewport.parser.screen().cell(0, 0).unwrap().fgcolor(),
        vt100::Color::Idx(1)
    );

    let mut restored = TerminalScreen::new(80, 24).unwrap();
    restored.process(alternate.restore.as_bytes());
    let restored_alt = restored.snapshot(1);
    assert!(restored_alt.alternate_screen);
    assert_eq!(restored_alt.text, alternate.text);
    restored.process(b"\x1b[?1049l");
    assert_eq!(restored.snapshot(2).text.trim(), "primary");

    screen.process(b"\x1b[?1049l");
    let primary = screen.snapshot(2);
    assert!(!primary.alternate_screen);
    assert_eq!(primary.text.trim(), "primary");
    screen.resize(100, 40).unwrap();
    let resized = screen.snapshot(2);
    assert_eq!((resized.cols, resized.rows), (100, 40));
    assert_eq!(resized.seq, 2);
}
