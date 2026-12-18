pub const TEST_TEMP_NAMESPACE: &str = "devshell-test";

pub fn test_temp_namespace() -> std::path::PathBuf {
    std::env::temp_dir().join(TEST_TEMP_NAMESPACE)
}

pub fn temp_dir() -> tempfile::TempDir {
    let namespace = test_temp_namespace();
    std::fs::create_dir_all(&namespace).expect("create devshell-test namespace");
    tempfile::Builder::new()
        .prefix("test-")
        .tempdir_in(&namespace)
        .expect("create isolated test temp directory")
}

#[cfg(test)]
#[path = "testing_tests.rs"]
mod tests;
