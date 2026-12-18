use ring::digest;

#[test]
fn streaming_identity_matches_full_executable_sha256() {
    let executable = std::env::current_exe().unwrap();
    let bytes = std::fs::read(executable).unwrap();
    assert!(bytes.len() > 64 * 1024, "exercise multiple hash chunks");
    let expected: String = digest::digest(&digest::SHA256, &bytes)
        .as_ref()
        .iter()
        .map(|byte| format!("{byte:02x}"))
        .collect();
    assert_eq!(super::current_worker_sha256(), Some(expected));
}
