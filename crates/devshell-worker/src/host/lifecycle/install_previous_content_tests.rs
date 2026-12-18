use super::*;
use std::os::unix::fs::symlink;

#[test]
fn cached_daemon_content_wins_over_another_instances_alias() {
    let home = crate::testing::temp_dir();
    let sha = hex(digest::digest(&digest::SHA256, b"previous").as_ref());
    let cached = platform::install(b"previous", home.path(), "linux-x64", &sha).unwrap();
    let other_sha = hex(digest::digest(&digest::SHA256, b"other").as_ref());
    let other = platform::install(b"other", home.path(), "linux-x64", &other_sha).unwrap();
    assert_eq!(
        previous_binary(home.path(), "linux-x64", &sha)
            .unwrap()
            .canonicalize()
            .unwrap(),
        cached.canonicalize().unwrap()
    );
    assert_eq!(
        home.path()
            .join("bin/devshell-worker")
            .canonicalize()
            .unwrap(),
        other.canonicalize().unwrap()
    );
}

#[test]
fn external_previous_content_is_pinned_before_alias_changes() {
    let home = crate::testing::temp_dir();
    let external = crate::testing::temp_dir();
    let previous = external.path().join("previous-worker");
    fs::write(&previous, b"previous").unwrap();
    let sha = hex(digest::digest(&digest::SHA256, b"previous").as_ref());
    let alias = home.path().join("bin/devshell-worker");
    fs::create_dir_all(alias.parent().unwrap()).unwrap();
    symlink(&previous, &alias).unwrap();
    let saved = previous_binary(home.path(), "linux-x64", &sha).unwrap();
    assert_eq!(saved, previous.canonicalize().unwrap());
    let other_sha = hex(digest::digest(&digest::SHA256, b"other").as_ref());
    let other = platform::install(b"other", home.path(), "linux-x64", &other_sha).unwrap();
    assert_eq!(verify_path(&saved, &sha).unwrap(), saved);
    assert_eq!(alias.canonicalize().unwrap(), other.canonicalize().unwrap());
    // With no cached P, discovering U must not claim it is the old daemon.
    assert!(
        previous_binary(home.path(), "linux-x64", &sha)
            .unwrap_err()
            .contains("checksum mismatch")
    );
    fs::write(&saved, b"changed after preparation").unwrap();
    assert!(
        verify_path(&saved, &sha)
            .unwrap_err()
            .contains("checksum mismatch")
    );
    fs::remove_file(&saved).unwrap();
    assert!(verify_path(&saved, &sha).is_err());
    // Even a same-content symlink replacement cannot redirect rollback.
    fs::write(&previous, b"previous").unwrap();
    let moved = external.path().join("moved-worker");
    fs::rename(&previous, &moved).unwrap();
    symlink(&moved, &saved).unwrap();
    assert!(
        verify_path(&saved, &sha)
            .unwrap_err()
            .contains("not a content file")
    );
    assert_eq!(alias.canonicalize().unwrap(), other.canonicalize().unwrap());
}

#[test]
fn corrupt_cache_is_rejected_even_when_alias_has_matching_external_content() {
    let home = crate::testing::temp_dir();
    let external = crate::testing::temp_dir();
    let sha = hex(digest::digest(&digest::SHA256, b"previous").as_ref());
    let cached = platform::install(b"previous", home.path(), "linux-x64", &sha).unwrap();
    fs::write(&cached, b"corrupt").unwrap();
    let previous = external.path().join("previous-worker");
    fs::write(&previous, b"previous").unwrap();
    let alias = home.path().join("bin/devshell-worker");
    fs::remove_file(&alias).unwrap();
    symlink(&previous, &alias).unwrap();
    assert!(
        previous_binary(home.path(), "linux-x64", &sha)
            .unwrap_err()
            .contains("checksum mismatch")
    );
    assert!(
        previous_binary(home.path(), "linux-x64", "../bad-sha")
            .unwrap_err()
            .contains("invalid content SHA")
    );
}
