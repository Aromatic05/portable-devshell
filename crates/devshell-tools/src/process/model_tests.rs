use super::{TaskCursor, TaskDescriptor};

#[test]
fn task_descriptor_omits_alternate_screen_when_none_and_serializes_true() {
    let normal = serde_json::to_value(TaskDescriptor {
        id: "proc-1".into(),
        status: "running".into(),
        pty: true,
        human_control: None,
        alternate_screen: None,
    })
    .unwrap();
    assert!(normal.get("alternateScreen").is_none(), "{normal}");

    let alternate = serde_json::to_value(TaskDescriptor {
        id: "proc-1".into(),
        status: "running".into(),
        pty: true,
        human_control: None,
        alternate_screen: Some(true),
    })
    .unwrap();
    assert_eq!(
        alternate.get("alternateScreen"),
        Some(&serde_json::json!(true)),
        "{alternate}"
    );
}

#[test]
fn opaque_cursor_round_trips_and_rejects_malformed_values() {
    let task = "process-example";
    let cursor = TaskCursor {
        generation: Some(7),
        seq: 42,
        stdout: 1024,
        stderr: 256,
    };
    let encoded = cursor.encode(task);
    assert!(encoded.starts_with("tc3_"));
    assert_eq!(TaskCursor::decode_for(&encoded, task).unwrap(), cursor);

    for invalid in [
        "",
        "tc3_",
        "tc2_MjoxOjI6Mw",
        "tc3_!!!",
        "tc3_cHJvY2Vzcy1leGFtcGxlOjE",
        "tc3_cHJvY2Vzcy1leGFtcGxlOjE6MjozOjQ6NQ",
    ] {
        let err = TaskCursor::decode_for(invalid, task).unwrap_err();
        assert_eq!(err.code, "tool.invalidArguments");
        assert_eq!(err.message, "invalid task cursor");
    }
}
