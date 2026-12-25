use super::*;

#[test]
fn resolve_authorized_attach_scope_enforces_control_terminal_scope_and_seq_offset() {
    let credential_metadata = json!({ "terminalScope": {
        "terminalId": "t-1",
        "generation": 2,
        "allowTakeover": false,
        "seqOffset": 17
    }});

    let raw_owner = (
        "peer-a".to_string(),
        "terminal".to_string(),
        "terminal".to_string(),
        "cred-1".to_string(),
    );

    // Client spoofed seqOffset=999 must be ignored in favor of Control's seqOffset=17,
    // and peer owner must be normalized into the authorized scope.
    let resolved = resolve_authorized_attach_scope(
        "alpha",
        "t-1",
        2,
        Some(false),
        999,
        true,
        Some(&credential_metadata),
        Some(&raw_owner),
    )
    .expect("matching terminal scope should succeed");
    assert_eq!(resolved.seq_offset, 17);
    assert!(!resolved.allow_takeover);
    assert_eq!(
        resolved.owner,
        Some((
            "peer-a".to_string(),
            String::new(),
            String::new(),
            "cred-1".to_string(),
        ))
    );
    assert_eq!(resolved.to_client_seq(10), 27);
    assert_eq!(resolved.to_worker_seq(27), 10);

    // Wrong terminalId rejected.
    assert!(
        resolve_authorized_attach_scope(
            "alpha",
            "t-2",
            2,
            Some(false),
            0,
            true,
            Some(&credential_metadata),
            None,
        )
        .is_err()
    );
    // Wrong generation rejected.
    assert!(
        resolve_authorized_attach_scope(
            "alpha",
            "t-1",
            3,
            Some(false),
            0,
            true,
            Some(&credential_metadata),
            None,
        )
        .is_err()
    );
    // Takeover denied when allowTakeover is false.
    assert!(
        resolve_authorized_attach_scope(
            "alpha",
            "t-1",
            2,
            Some(true),
            0,
            true,
            Some(&credential_metadata),
            None,
        )
        .is_err()
    );
}

#[test]
fn resolve_authorized_attach_scope_falls_back_when_no_terminal_scope_metadata() {
    let raw_owner = (
        "peer-b".to_string(),
        "ephemeral".to_string(),
        "terminal".to_string(),
        "cred-2".to_string(),
    );
    let resolved = resolve_authorized_attach_scope(
        "alpha",
        "t-1",
        1,
        Some(true),
        5,
        true,
        None,
        Some(&raw_owner),
    )
    .expect("unscoped attach should succeed");
    assert_eq!(resolved.seq_offset, 5);
    assert!(resolved.allow_takeover);
    assert_eq!(
        resolved.owner,
        Some((
            "peer-b".to_string(),
            String::new(),
            String::new(),
            "cred-2".to_string(),
        ))
    );
    let read_only =
        resolve_authorized_attach_scope("alpha", "t-1", 1, Some(false), 5, true, None, None)
            .expect("read-only gateway attach should succeed");
    assert!(!read_only.allow_takeover);
    let default_scope =
        resolve_authorized_attach_scope("alpha", "t-1", 1, None, 5, true, None, None)
            .expect("omitted takeover retains the existing default");
    assert!(default_scope.allow_takeover);
}

#[test]
fn control_lease_coalesces_renewal_thread_across_rapid_toggles_and_stops_cleanly() {
    let lease = ControlLease::new();
    assert_eq!(lease.current(), None);

    // First install requests spawning the single renewal thread.
    assert_eq!(lease.install("ctrl-1".to_string()), Ok(true));
    assert_eq!(lease.current().as_deref(), Some("ctrl-1"));

    // Rapid release + re-acquire before the renewal thread exits must NOT spawn a second thread.
    assert_eq!(lease.take().as_deref(), Some("ctrl-1"));
    assert_eq!(lease.current(), None);
    assert_eq!(lease.install("ctrl-2".to_string()), Ok(false));
    assert_eq!(lease.current().as_deref(), Some("ctrl-2"));

    // Duplicate acquire also does not spawn a second thread.
    assert_eq!(lease.install("ctrl-3".to_string()), Ok(false));
    assert_eq!(lease.current().as_deref(), Some("ctrl-3"));

    // Stopping clears current controller and rejects late installs.
    assert_eq!(lease.stop_and_take().as_deref(), Some("ctrl-3"));
    assert_eq!(lease.current(), None);
    assert_eq!(lease.install("ctrl-4".to_string()), Err(()));
}
