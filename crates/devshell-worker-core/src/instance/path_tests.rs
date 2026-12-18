use super::normalize_windows_verbatim_path;

#[test]
fn strips_windows_drive_verbatim_prefix() {
    assert_eq!(
        normalize_windows_verbatim_path(r"\\?\C:\workspace\project"),
        r"C:\workspace\project"
    );
}

#[test]
fn converts_windows_unc_verbatim_prefix() {
    assert_eq!(
        normalize_windows_verbatim_path(r"\\?\UNC\server\share\project"),
        r"\\server\share\project"
    );
}

#[test]
fn preserves_normal_paths() {
    assert_eq!(
        normalize_windows_verbatim_path(r"C:\workspace\project"),
        r"C:\workspace\project"
    );
}
