use super::*;

#[test]
fn parses_proc_stat_start_time_with_parens_in_comm() {
    let sample = "42 (devshell (sub) proc) S 1 42 42 0 -1 4194304 100 0 0 0 1 2 0 0 20 0 1 0 987654321 12345 10";
    assert_eq!(parse_proc_stat_start_time(sample), Some(987654321));
}

#[test]
fn rejects_empty_mnt_ns_or_mismatched_start_time() {
    let self_pid = std::process::id();
    let self_ns = fs::read_link("/proc/self/ns/mnt")
        .unwrap()
        .to_string_lossy()
        .into_owned();
    let self_start = read_proc_start_time(self_pid).unwrap();

    assert!(!verify_pid_identity(self_pid, "", Some(self_start)));
    assert!(!verify_pid_identity(
        self_pid,
        &self_ns,
        Some(self_start + 1)
    ));
    assert!(verify_pid_identity(self_pid, &self_ns, Some(self_start)));
}
