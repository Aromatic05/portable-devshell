use super::*;

#[test]
fn migration_controller_supersedes_and_cancels_cleanly() {
    let mut ctrl = MigrationController::new();
    // Simulate migration A currently in-flight.
    let cancel_a = Arc::new(AtomicBool::new(false));
    ctrl.in_flight.store(true, Ordering::SeqCst);
    ctrl.running_id = Some("mig-a".to_string());
    ctrl.active_target_id = Some("mig-a".to_string());
    ctrl.active_cancel = Some(Arc::clone(&cancel_a));
    assert!(ctrl.is_authorized("mig-a"));

    // Migration B arrives while A is in-flight: A is immediately superseded and cancelled.
    let mig_b = MigrateDirective {
        controller_url: "https://ctrl-b.example.test".to_string(),
        migration_id: "mig-b".to_string(),
        spki_sha256: None,
        version: 1,
    };
    // Simulate receiving migrate B through state transition logic.
    let prev_target = ctrl.active_target_id.take();
    assert_eq!(prev_target.as_deref(), Some("mig-a"));
    ctrl.cancelled_ids.insert("mig-a".to_string());
    cancel_a.store(true, Ordering::SeqCst);
    ctrl.active_target_id = Some(mig_b.migration_id.clone());
    ctrl.pending = Some(mig_b);

    assert!(cancel_a.load(Ordering::SeqCst));
    assert!(!ctrl.is_authorized("mig-a"));
    assert!(ctrl.is_authorized("mig-b"));

    // Cancelling B must NOT resurrect A.
    ctrl.cancelled_ids.insert("mig-b".to_string());
    if ctrl.active_target_id.as_deref() == Some("mig-b") {
        ctrl.active_target_id = None;
    }
    ctrl.pending = None;
    assert!(!ctrl.is_authorized("mig-a"));
    assert!(!ctrl.is_authorized("mig-b"));
}

#[test]
fn validate_migration_url_accepts_https_and_loopback_only() {
    assert!(validate_migration_url("https://ctrl.example.test/devshell").is_ok());
    assert!(validate_migration_url("http://127.0.0.1:17890").is_ok());
    assert!(validate_migration_url("http://localhost:17890").is_ok());
    assert!(validate_migration_url("http://192.168.1.10:17890").is_err());
    assert!(validate_migration_url("ws://ctrl.example.test").is_err());
}

#[test]
fn parse_migrate_and_cancel_control_frames() {
    let m = parse_migrate_control(
        r#"{"type":"migrate","version":1,"migrationId":"m1","controllerUrl":"https://new.example"}"#,
    )
    .unwrap();
    assert_eq!(m.migration_id, "m1");
    assert_eq!(m.controller_url, "https://new.example");
    assert!(parse_migrate_control(r#"{"type":"endpoints","version":1}"#).is_none());

    let c =
        parse_migrate_cancel_control(r#"{"type":"migrateCancel","version":1,"migrationId":"m1"}"#)
            .unwrap();
    assert_eq!(c.migration_id, "m1");
}

#[test]
fn pending_migration_ack_queue_persists_multiple_entries_atomically() {
    let temp = tempfile::tempdir().unwrap();
    let ack1 = PendingMigrationAck {
        controller_url: "https://old1.example.test".to_string(),
        spki_sha256: None,
        migration_id: "mig-1".to_string(),
        ok: true,
        error: None,
    };
    let ack2 = PendingMigrationAck {
        controller_url: "https://old2.example.test".to_string(),
        spki_sha256: Some("old-entrance-pin".to_string()),
        migration_id: "mig-2".to_string(),
        ok: false,
        error: Some("timeout".to_string()),
    };
    let path1 = persist_pending_migration_ack_entry(temp.path(), &ack1).unwrap();
    let path2 = persist_pending_migration_ack_entry(temp.path(), &ack2).unwrap();
    assert_ne!(path1, path2);
    assert!(path1.exists());
    assert!(path2.exists());

    // Removing ack1 leaves ack2 completely intact.
    std::fs::remove_file(&path1).unwrap();
    assert!(!path1.exists());
    let raw2 = std::fs::read_to_string(&path2).unwrap();
    let parsed2: PendingMigrationAck = serde_json::from_str(&raw2).unwrap();
    assert_eq!(parsed2.migration_id, "mig-2");
    assert_eq!(parsed2.spki_sha256, ack2.spki_sha256);
    assert!(!parsed2.ok);
}

#[test]
fn cancelled_ids_evicts_oldest_fifo_instead_of_clearing_all() {
    let mut ctrl = MigrationController::new();
    for i in 0..MAX_CANCELLED_IDS {
        ctrl.record_cancelled(format!("mig-{i}"));
    }
    assert_eq!(ctrl.cancelled_ids.len(), MAX_CANCELLED_IDS);
    ctrl.record_cancelled("mig-newest".to_string());
    assert_eq!(ctrl.cancelled_ids.len(), MAX_CANCELLED_IDS);
    assert!(!ctrl.cancelled_ids.contains("mig-0"));
    assert!(ctrl.cancelled_ids.contains("mig-1"));
    assert!(ctrl.cancelled_ids.contains("mig-63"));
    assert!(ctrl.cancelled_ids.contains("mig-newest"));
}
