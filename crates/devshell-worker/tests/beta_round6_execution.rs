#![cfg(target_os = "linux")]

#[path = "support/endpoint.rs"]
mod endpoint;
mod support;

use std::fs;
use std::os::unix::fs::{PermissionsExt, symlink};
use std::thread;
use std::time::{Duration, Instant};

use base64::Engine as _;
use endpoint::TransportSession;
use serde_json::{Value, json};
use support::TestEnv;

fn open_terminal(env: &TestEnv, instance: &str, command: &str) -> Value {
    env.terminal(
        instance,
        "open",
        "terminal.open",
        json!({
            "workspace": env.workspace(), "cols": 100, "rows": 40, "command": command
        }),
    )
}

fn attach(env: &TestEnv, instance: &str, session: &Value, from_seq: u64) -> Value {
    env.terminal(instance, "attach", "terminal.attach", json!({
        "terminalId": session["terminalId"], "generation": session["generation"], "fromSeq": from_seq
    }))
}

fn decode_replay(reply: &Value) -> Vec<u8> {
    reply["message"]["replay"]
        .as_array()
        .unwrap()
        .iter()
        .flat_map(|f| {
            base64::engine::general_purpose::STANDARD
                .decode(f["dataBase64"].as_str().unwrap())
                .unwrap()
        })
        .collect()
}

#[test]
fn simultaneous_terminals_keep_output_and_generation_isolated() {
    let env = TestEnv::new();
    let instance = "round6-terminal-isolation";
    env.start_sh(instance);
    let first = open_terminal(&env, instance, "printf 'FIRST-SESSION\\n'; sleep 10");
    let second = open_terminal(&env, instance, "printf 'SECOND-SESSION\\n'; sleep 10");
    assert_eq!(first["type"], "reply", "{first}");
    assert_eq!(second["type"], "reply", "{second}");
    assert_ne!(
        first["message"]["terminalId"],
        second["message"]["terminalId"]
    );

    let (mut saw_first, mut saw_second) = (false, false);
    let deadline = Instant::now() + Duration::from_secs(5);
    while !(saw_first && saw_second) && Instant::now() < deadline {
        for (session, marker, seen) in [
            (
                &first["message"],
                b"FIRST-SESSION".as_slice(),
                &mut saw_first,
            ),
            (
                &second["message"],
                b"SECOND-SESSION".as_slice(),
                &mut saw_second,
            ),
        ] {
            let reply = attach(&env, instance, session, 0);
            assert_eq!(reply["type"], "reply", "{reply}");
            *seen |= decode_replay(&reply)
                .windows(marker.len())
                .any(|w| w == marker);
        }
        thread::sleep(Duration::from_millis(20));
    }
    assert!(saw_first, "first terminal output was not replayed");
    assert!(saw_second, "second terminal output was not replayed");
}

#[test]
fn terminal_replay_overflow_reports_gap_with_consistent_bounds() {
    let env = TestEnv::new();
    let instance = "round6-terminal-overflow";
    env.start_sh(instance);
    let session = open_terminal(&env, instance, "head -c 5000000 /dev/zero; sleep 10");
    assert_eq!(session["type"], "reply", "{session}");
    let deadline = Instant::now() + Duration::from_secs(10);
    let gap = loop {
        let reply = attach(&env, instance, &session["message"], 0);
        if reply["type"] == "error" && reply["error"]["code"] == "stream.gap" {
            break reply;
        }
        assert!(
            Instant::now() < deadline,
            "replay did not overflow: {reply}"
        );
        thread::sleep(Duration::from_millis(30));
    };
    let details = &gap["error"]["details"];
    assert_eq!(details["requestedFromSeq"], 0, "{gap}");
    assert!(details["oldestAvailableSeq"].as_u64().unwrap() > 1, "{gap}");
    assert!(
        details["latestSeq"].as_u64().unwrap() >= details["oldestAvailableSeq"].as_u64().unwrap(),
        "{gap}"
    );
}

#[test]
fn terminal_max_sequence_cursor_is_empty_and_does_not_wrap() {
    let env = TestEnv::new();
    let instance = "round6-terminal-maxseq";
    env.start_sh(instance);
    let session = open_terminal(&env, instance, "printf 'CURSOR-MARKER\\n'; sleep 10");
    assert_eq!(session["type"], "reply", "{session}");
    let deadline = Instant::now() + Duration::from_secs(4);
    loop {
        let reply = attach(&env, instance, &session["message"], 0);
        assert_eq!(reply["type"], "reply", "{reply}");
        if decode_replay(&reply)
            .windows(13)
            .any(|w| w == b"CURSOR-MARKER")
        {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "terminal marker missing: {reply}"
        );
        thread::sleep(Duration::from_millis(20));
    }
    let max = attach(&env, instance, &session["message"], u64::MAX);
    assert_eq!(max["type"], "reply", "{max}");
    assert!(
        max["message"]["replay"].as_array().unwrap().is_empty(),
        "{max}"
    );
}

#[test]
fn task_output_remains_readable_after_terminal_close() {
    let env = TestEnv::new();
    let instance = "round6-tmux-output-close";
    env.start_sh(instance);
    let run = env.tool_ok(instance, "run", instance, "bash_run", json!({
        "command": "printf 'BEFORE-CLOSE\n'; touch close-ready; sleep 20", "waitMs": 0, "pty": true
    }));
    let task = run["task"]["id"].as_str().unwrap();
    let deadline = Instant::now() + Duration::from_secs(4);
    while !env.workspace().join("close-ready").exists() {
        assert!(
            Instant::now() < deadline,
            "tmux task never wrote its marker"
        );
        thread::sleep(Duration::from_millis(10));
    }
    env.tool_ok(
        instance,
        "close",
        instance,
        "task_manage",
        json!({ "command": "close", "task": task }),
    );
    let read = env.tool_ok(
        instance,
        "read",
        instance,
        "task_input",
        json!({
            "task": task, "cursor": run["cursor"], "waitMs": 3000, "untilExit": true
        }),
    );
    assert_ne!(read["task"]["status"], "running", "{read}");
    let output = format!(
        "{}{}",
        run["stdout"].as_str().unwrap(),
        read["stdout"].as_str().unwrap()
    );
    assert!(
        output.lines().any(|line| line == "BEFORE-CLOSE"),
        "task output lost: {output:?}"
    );
}

#[test]
fn concurrent_disjoint_file_edit_batches_both_publish() {
    let env = TestEnv::new();
    let instance = "round6-edit-concurrent";
    env.write("left.txt", "left-old\n");
    env.write("right.txt", "right-old\n");
    env.start_sh(instance);
    for path in ["left.txt", "right.txt"] {
        env.tool_ok(
            instance,
            "read",
            instance,
            "file_read",
            json!({ "files": [{ "path": path, "view": "content" }] }),
        );
    }
    thread::scope(|scope| {
        let left = scope.spawn(|| env.tool_ok(instance, "left-edit", instance, "file_edit", json!({"changes":"*** Begin Edit\n*** Patch File: ./left.txt\n@@\n-left-old\n+LEFT-NEW\n*** End Edit"})));
        let right = scope.spawn(|| env.tool_ok(instance, "right-edit", instance, "file_edit", json!({"changes":"*** Begin Edit\n*** Patch File: ./right.txt\n@@\n-right-old\n+RIGHT-NEW\n*** End Edit"})));
        assert_eq!(left.join().unwrap()["operations"][0]["status"], "applied");
        assert_eq!(right.join().unwrap()["operations"][0]["status"], "applied");
    });
    assert_eq!(env.read_str("left.txt"), "LEFT-NEW\n");
    assert_eq!(env.read_str("right.txt"), "RIGHT-NEW\n");
}

#[test]
fn file_edit_rejects_symlink_target_without_mutating_external_file() {
    let env = TestEnv::new();
    let instance = "round6-edit-symlink";
    let outside = tempfile::tempdir().unwrap();
    fs::write(outside.path().join("target.txt"), "outside-original\n").unwrap();
    symlink(
        outside.path().join("target.txt"),
        env.workspace().join("linked.txt"),
    )
    .unwrap();
    env.start_sh(instance);
    let err = env.tool_err(instance, "edit", instance, "file_edit", json!({
        "changes": "*** Begin Edit\n*** Patch File: ./linked.txt\n@@\n-outside-original\n+changed\n*** End Edit"
    }));
    assert_eq!(err["code"], "file.pathEscapesWorkspace", "{err}");
    assert_eq!(
        fs::read_to_string(outside.path().join("target.txt")).unwrap(),
        "outside-original\n"
    );
}

#[test]
fn file_edit_permission_failure_preserves_contents_and_mode() {
    let env = TestEnv::new();
    let instance = "round6-edit-permission";
    let path = env.write("readonly-dir/readonly.txt", "unchanged\n");
    let directory = path.parent().unwrap();
    fs::set_permissions(directory, fs::Permissions::from_mode(0o555)).unwrap();
    env.start_sh(instance);
    env.tool_ok(
        instance,
        "read",
        instance,
        "file_read",
        json!({ "files": [{ "path": "readonly-dir/readonly.txt", "view": "content" }] }),
    );
    let result = env.tool(instance, "edit", instance, "file_edit", json!({
        "changes": "*** Begin Edit\n*** Patch File: ./readonly-dir/readonly.txt\n@@\n-unchanged\n+mutated\n*** End Edit"
    }));
    assert!(
        result["type"] == "error" || result["message"]["operations"][0]["status"] != "applied",
        "read-only parent unexpectedly permitted file replacement: {result}"
    );
    assert_eq!(fs::read_to_string(&path).unwrap(), "unchanged\n");
    assert_eq!(
        fs::metadata(directory).unwrap().permissions().mode() & 0o777,
        0o555
    );
    fs::set_permissions(directory, fs::Permissions::from_mode(0o755)).unwrap();
}

#[test]
fn daemon_stop_start_reopens_ipc_and_keeps_workspace_files() {
    let env = TestEnv::new();
    let instance = "round6-restart";
    env.write("survivor.txt", "persisted\n");
    env.start_sh(instance);
    assert_eq!(
        env.tool_ok(
            instance,
            "before",
            instance,
            "bash_run",
            json!({"command":"printf before","waitMs":3000})
        )["stdout"],
        "before"
    );
    env.command()
        .args(["stop", "--instance", instance])
        .assert()
        .success();
    assert!(
        !env.socket_file(instance).exists(),
        "worker socket remained after stop"
    );
    env.start_sh(instance);
    assert_eq!(
        env.tool_ok(
            instance,
            "after",
            instance,
            "bash_run",
            json!({"command":"cat survivor.txt","waitMs":3000})
        )["stdout"],
        "persisted\n"
    );
}

#[test]
fn concurrent_real_ipc_tool_calls_complete_with_distinct_responses() {
    let env = TestEnv::new();
    let instance = "round6-tools-concurrent";
    env.start_sh(instance);
    thread::scope(|scope| {
        let first = scope.spawn(|| {
            env.tool_ok(
                instance,
                "tool-a",
                instance,
                "bash_run",
                json!({"command":"sleep 0.15; printf alpha","waitMs":3000}),
            )
        });
        let second = scope.spawn(|| {
            env.tool_ok(
                instance,
                "tool-b",
                instance,
                "bash_run",
                json!({"command":"printf beta","waitMs":3000}),
            )
        });
        assert_eq!(first.join().unwrap()["stdout"], "alpha");
        assert_eq!(second.join().unwrap()["stdout"], "beta");
    });
}

#[test]
fn cancellation_settles_within_bound_and_next_call_remains_usable() {
    let env = TestEnv::new();
    let instance = "round6-cancel-bound";
    env.start_sh(instance);
    let mut session = TransportSession::connect(&env, instance);
    session.send(
        "tool",
        &env.tool_packet(
            "cancelled",
            instance,
            "bash_run",
            json!({"command":"sleep 30","waitMs":35000}),
        ),
    );
    let start_deadline = Instant::now() + Duration::from_secs(3);
    session.send(
        "tool",
        &json!({
            "protocol": "rpc", "type": "request", "id": "cancel", "method": "tool.call.cancel",
            "message": { "rpcRequestId": "cancelled", "ctxId": instance, "reason": "round6" }
        }),
    );
    let replies = session.recv_replies(
        2,
        Duration::from_secs(4),
        "cancel and command responses must settle within four seconds",
    );
    assert!(
        Instant::now() < start_deadline,
        "cancel response exceeded its bound: {replies:?}"
    );
    let cancelled = replies.iter().find(|p| p["id"] == "cancelled").unwrap();
    assert_eq!(cancelled["type"], "error", "{cancelled}");
    assert_eq!(cancelled["error"]["code"], "tool.cancelled", "{cancelled}");
    assert_eq!(
        replies.iter().find(|p| p["id"] == "cancel").unwrap()["message"]["cancelled"],
        true
    );
    session.close();
    assert_eq!(
        env.tool_ok(
            instance,
            "recovered",
            instance,
            "bash_run",
            json!({"command":"printf recovered","waitMs":3000})
        )["stdout"],
        "recovered"
    );
}
