use serde_json::json;

use super::*;

#[test]
fn format_table_hides_completed_by_default_and_shows_with_all() {
    let resources: Vec<ProcessDescriptor> = serde_json::from_value(json!([
        {
            "instance": "demo-local",
            "id": "process-11111111-2222-3333-4444-555555555555",
            "name": "dev",
            "persistent": true,
            "tty": true,
            "state": "running",
            "humanControl": false,
            "workspace": "/home/user/project",
            "command": "/bin/zsh",
            "createdAtMs": 200
        },
        {
            "instance": "demo-local",
            "id": "process-aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
            "persistent": false,
            "tty": false,
            "state": "exited",
            "exit": { "exitCode": 0 },
            "humanControl": false,
            "workspace": "/home/user/project",
            "command": "echo hi",
            "createdAtMs": 100
        }
    ]))
    .unwrap();
    let active_only = format_table(&resources, false);
    assert!(active_only.contains("11111111"));
    assert!(active_only.contains("dev"));
    assert!(!active_only.contains("aaaaaaaa"));
    assert!(active_only.contains("1 completed hidden"));

    let all = format_table(&resources, true);
    assert!(all.contains("11111111"));
    assert!(all.contains("aaaaaaaa"));
    assert!(all.contains("exited(0)"));
}
