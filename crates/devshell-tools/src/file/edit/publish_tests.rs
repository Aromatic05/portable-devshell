use std::fs;
#[cfg(windows)]
use std::io::Read;
use std::io::Write;

use super::{PublishMode, atomic_move_no_replace, new_temp, publish};

#[test]
fn atomic_move_never_replaces_an_existing_target() {
    let directory = devshell_worker_core::testing::temp_dir();
    let source = directory.path().join("source.txt");
    let target = directory.path().join("target.txt");
    fs::write(&source, "source").unwrap();
    fs::write(&target, "target").unwrap();

    let error = atomic_move_no_replace(&source, &target).unwrap_err();
    assert_eq!(error.code, "file.alreadyExists");
    assert_eq!(fs::read_to_string(&source).unwrap(), "source");
    assert_eq!(fs::read_to_string(&target).unwrap(), "target");
}

#[test]
fn no_clobber_publish_never_replaces_a_racing_target() {
    let directory = devshell_worker_core::testing::temp_dir();
    let target = directory.path().join("target.txt");
    fs::write(&target, "existing").unwrap();
    let mut temp = new_temp(&target).unwrap();
    temp.write_all(b"replacement").unwrap();

    let error = publish(temp, &target, PublishMode::NoClobber).unwrap_err();

    assert_eq!(error.code, "file.alreadyExists");
    assert_eq!(fs::read_to_string(target).unwrap(), "existing");
}

#[cfg(windows)]
#[test]
fn replace_publish_replaces_an_open_target_on_windows() {
    let directory = devshell_worker_core::testing::temp_dir();
    let target = directory.path().join("target.txt");
    fs::write(&target, "existing").unwrap();
    let mut open_target = fs::File::open(&target).unwrap();
    let mut temp = new_temp(&target).unwrap();
    temp.write_all(b"replacement").unwrap();

    publish(temp, &target, PublishMode::Replace).unwrap();

    assert_eq!(fs::read_to_string(&target).unwrap(), "replacement");
    let mut original = String::new();
    open_target.read_to_string(&mut original).unwrap();
    assert_eq!(original, "existing");
}
