use super::PathErrorKind;

#[test]
fn sandbox_errors_preserve_file_tool_wire_codes() {
    for (kind, expected) in [
        (PathErrorKind::InvalidPath, "file.invalidPath"),
        (PathErrorKind::NotDirectory, "file.notDirectory"),
        (PathErrorKind::NotFound, "file.notFound"),
        (
            PathErrorKind::PathEscapesWorkspace,
            "file.pathEscapesWorkspace",
        ),
        (PathErrorKind::ReadFailed, "file.readFailed"),
        (PathErrorKind::WriteFailed, "file.writeFailed"),
    ] {
        assert_eq!(kind.file_code(), expected);
    }
}
