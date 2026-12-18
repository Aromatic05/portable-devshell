use super::skippable_search_error;
use crate::ToolError;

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
    assert!(!skippable_search_error(&ToolError::new(
        "tool.cancelled",
        "cancelled"
    )));
}
