use super::{search_stream, search_stream_count, skippable_search_error};
use crate::ToolError;
use crate::file::state::MAX_SCANNED_LINE_BYTES;

#[test]
fn directory_search_never_swallows_cancellation() {
    assert!(skippable_search_error(&ToolError::new(
        "file.notText",
        "binary"
    )));
    assert!(skippable_search_error(&ToolError::new(
        "file.readFailed",
        "unreadable"
    )));
    assert!(skippable_search_error(&ToolError::new(
        "file.lineTooLarge",
        "oversized"
    )));
    assert!(!skippable_search_error(&ToolError::new(
        "tool.cancelled",
        "cancelled"
    )));
}

#[test]
fn grep_streams_reject_oversized_single_line_without_unbounded_allocation() {
    let directory = devshell_worker_core::testing::temp_dir();
    let path = directory.path().join("huge.txt");
    let oversized = vec![b'x'; MAX_SCANNED_LINE_BYTES + 64 * 1024];
    std::fs::write(&path, &oversized).unwrap();
    let matcher = regex::Regex::new("needle").unwrap();
    let cancellation = crate::ToolCancellation::default();

    let count_err = search_stream_count(
        std::fs::File::open(&path).unwrap(),
        &matcher,
        1,
        false,
        &cancellation,
    )
    .unwrap_err();
    assert_eq!(count_err.code, "file.lineTooLarge");

    let stream_err = search_stream(
        std::fs::File::open(&path).unwrap(),
        &matcher,
        10,
        None,
        1,
        &cancellation,
    )
    .unwrap_err();
    assert_eq!(stream_err.code, "file.lineTooLarge");
}
