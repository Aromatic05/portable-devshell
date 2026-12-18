use super::stable_working_directory_candidates;

#[test]
fn stable_working_directory_prefers_existing_preferred_directory() {
    let temp = crate::testing::temp_dir();
    let preferred = temp.path().join("instance");
    std::fs::create_dir_all(&preferred).unwrap();

    let candidates = stable_working_directory_candidates(Some(&preferred));
    let selected = candidates.into_iter().find(|path| path.is_dir());
    assert_eq!(selected.as_deref(), Some(preferred.as_path()));
}

#[test]
fn stable_working_directory_falls_back_when_preferred_directory_is_missing() {
    let temp = crate::testing::temp_dir();
    let missing = temp.path().join("does-not-exist");

    let candidates = stable_working_directory_candidates(Some(&missing));
    let selected = candidates.into_iter().find(|path| path.is_dir());
    assert!(selected.is_some());
    assert_ne!(selected.as_deref(), Some(missing.as_path()));
}
