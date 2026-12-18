use super::normalize_requested_path;

#[test]
fn bare_normalization_rejects_windows_drive_relative_paths() {
    let error = normalize_requested_path("C:relative").unwrap_err();
    assert_eq!(error.kind, PathErrorKind::InvalidPath);
    let error = normalize_requested_path(r"\relative").unwrap_err();
    assert_eq!(error.kind, PathErrorKind::InvalidPath);
    let error = normalize_requested_path("/relative").unwrap_err();
    assert_eq!(error.kind, PathErrorKind::InvalidPath);
}
