use super::{
    AlertConfig, AlertScript, AlertService, CACHE_IDLE_TTL, run_script, uncommitted_changes,
};
use std::sync::Arc;

#[test]
fn non_git_workspace_has_no_uncommitted_changes() {
    let workspace = crate::testing::temp_dir();
    assert_eq!(uncommitted_changes(workspace.path()).unwrap(), 0);
}

#[test]
fn built_in_temporary_policy_stays_active_without_custom_alerts() {
    let workspace = crate::testing::temp_dir();
    let service = AlertService::new();
    service.read(workspace.path(), None).unwrap();
    assert_eq!(service.state.lock().unwrap().len(), 1);

    service.configure(None).unwrap();

    assert_eq!(service.state.lock().unwrap().len(), 1);
}

#[test]
fn release_removes_workspace_state() {
    let workspace = crate::testing::temp_dir();
    let service = AlertService::new();
    service.read(workspace.path(), None).unwrap();

    service.release(workspace.path()).unwrap();

    assert!(service.state.lock().unwrap().is_empty());
}

#[test]
fn temporary_usage_over_two_gib_emits_overuse_advice() {
    let workspace = crate::testing::temp_dir();
    let advice = super::temporary_usage_advice(
        workspace.path(),
        super::WORKSPACE_TEMPORARY_LIMIT_BYTES + 1,
    )
    .unwrap();

    assert_eq!(advice.code, "workspace.temporary.overuse");
    assert!(advice.text.contains("2 GiB"));
    assert!(advice.text.contains("var/"));
}

#[test]
fn changed_advice_is_consumed_once_by_touch() {
    let workspace = crate::testing::temp_dir();
    let service = AlertService::new();
    service.read(workspace.path(), None).unwrap();
    let canonical = workspace.path().canonicalize().unwrap();
    let probe_id = 42;
    {
        let mut state = service.state.lock().unwrap();
        state.get_mut(&canonical).unwrap().active_probe = Some(probe_id);
    }
    super::complete_probe(
        &service.state,
        &canonical,
        probe_id,
        &None,
        vec![super::Advice {
            code: "workspace.temporary.overuse".to_string(),
            text: "temporary overuse".to_string(),
        }],
    );

    let first = service.touch(workspace.path(), None).unwrap();
    let second = service.touch(workspace.path(), None).unwrap();

    assert_eq!(first.len(), 1);
    assert_eq!(first[0].code, "workspace.temporary.overuse");
    assert!(second.is_empty());
}

#[cfg(unix)]
#[test]
fn custom_script_emits_valid_advice() {
    let workspace = crate::testing::temp_dir();
    let advice = run_script(
        workspace.path(),
        &AlertScript {
            command: vec![
                "sh".to_string(),
                "-c".to_string(),
                "printf '%s' '[{\"code\":\"custom.ready\",\"text\":\"custom alert\"}]'"
                    .to_string(),
            ],
            id: "custom".to_string(),
            timeout_ms: Some(1_000),
        },
    );
    assert_eq!(advice.len(), 1);
    assert_eq!(advice[0].code, "custom.ready");
    assert_eq!(advice[0].text, "custom alert");
}

#[cfg(unix)]
#[test]
fn initial_probe_is_not_scheduled_again_while_it_is_in_flight() {
    let workspace = crate::testing::temp_dir();
    let service = Arc::new(AlertService::new());
    let reader = Arc::clone(&service);
    let workspace_path = workspace.path().to_path_buf();
    let read = std::thread::spawn(move || {
        reader.read(&workspace_path, Some(AlertConfig {
                interval_ms: Some(1_000),
                max_uncommitted_changes: None,
                scripts: Some(vec![AlertScript {
                    command: vec![
                        "sh".to_string(),
                        "-c".to_string(),
                        "printf 'x\\n' >> probe-count; while [ ! -f release-probe ]; do sleep 0.01; done; printf '[]'".to_string(),
                    ],
                    id: "counter".to_string(),
                    timeout_ms: Some(2_000),
                }]),
                worker_memory_bytes: None,
            })).unwrap();
    });

    let probe_count = workspace.path().join("probe-count");
    let started = std::time::Instant::now();
    while !probe_count.exists() && started.elapsed() < std::time::Duration::from_secs(1) {
        std::thread::sleep(std::time::Duration::from_millis(10));
    }
    assert!(probe_count.exists(), "initial alert probe did not start");
    std::thread::sleep(std::time::Duration::from_millis(350));
    std::fs::write(workspace.path().join("release-probe"), b"release").unwrap();
    read.join().unwrap();

    let probes = std::fs::read_to_string(probe_count).unwrap();
    assert_eq!(probes.lines().count(), 1);
}

#[cfg(unix)]
#[test]
fn background_probes_stop_after_the_workspace_lease_expires() {
    let workspace = crate::testing::temp_dir();
    let service = AlertService::new();
    service
        .read(
            workspace.path(),
            Some(AlertConfig {
                interval_ms: Some(1_000),
                max_uncommitted_changes: None,
                scripts: Some(vec![AlertScript {
                    command: vec![
                        "sh".to_string(),
                        "-c".to_string(),
                        "printf 'x\\n' >> probe-count; printf '[]'".to_string(),
                    ],
                    id: "counter".to_string(),
                    timeout_ms: Some(1_000),
                }]),
                worker_memory_bytes: None,
            }),
        )
        .unwrap();

    let canonical = workspace.path().canonicalize().unwrap();
    {
        let mut state = service.state.lock().unwrap();
        state.get_mut(&canonical).unwrap().last_seen = std::time::Instant::now()
            .checked_sub(CACHE_IDLE_TTL + std::time::Duration::from_secs(1))
            .unwrap();
    }
    std::thread::sleep(std::time::Duration::from_millis(350));

    assert!(!service.state.lock().unwrap().contains_key(&canonical));
}
