#![cfg(target_os = "linux")]

#[path = "support/endpoint.rs"]
mod endpoint;
mod support;

use std::thread;
use std::time::{Duration, Instant};

use base64::Engine as _;
use endpoint::TransportSession;
use serde_json::{Value, json};
use support::TestEnv;

fn collect_replay_until(
    env: &TestEnv,
    instance: &str,
    session: &Value,
    cursor: &mut u64,
    needle: &[u8],
    id: &str,
) -> Vec<u8> {
    let mut out = Vec::new();
    let deadline = Instant::now() + Duration::from_secs(4);
    while !out.windows(needle.len()).any(|w| w == needle) {
        let attached = env.terminal(instance, id, "terminal.attach", json!({
            "terminalId": session["terminalId"], "generation": session["generation"], "fromSeq": *cursor
        }));
        assert_eq!(attached["type"], "reply", "{attached}");
        for frame in attached["message"]["replay"].as_array().unwrap() {
            assert_eq!(frame["seq"].as_u64().unwrap(), *cursor + 1, "{attached}");
            *cursor += 1;
            out.extend(
                base64::engine::general_purpose::STANDARD
                    .decode(frame["dataBase64"].as_str().unwrap())
                    .unwrap(),
            );
        }
        assert!(
            Instant::now() < deadline,
            "terminal output timed out: {attached}"
        );
        thread::sleep(Duration::from_millis(20));
    }
    out
}

#[test]
fn terminal_attach_replays_only_new_sequences_after_writer_reconnect() {
    let env = TestEnv::new();
    let instance = "round5-terminal-reconnect";
    env.write(
        "writer.sh",
        concat!(
            "stty -echo\nprintf 'BEFORE\\n'\n",
            "while test ! -f continue; do sleep 0.02; done\nprintf 'AFTER\\n'\n",
            "while test ! -f finish; do sleep 0.02; done\n",
        ),
    );
    env.start_sh(instance);
    let opened = env.terminal(
        instance,
        "open",
        "terminal.open",
        json!({
            "workspace": env.workspace(), "cols": 80, "rows": 24, "command": "sh ./writer.sh"
        }),
    );
    assert_eq!(opened["type"], "reply", "{opened}");
    let session = &opened["message"];
    let mut cursor = 0;
    let first = collect_replay_until(
        &env,
        instance,
        session,
        &mut cursor,
        b"BEFORE\r\n",
        "attach",
    );
    assert!(first.windows(8).any(|w| w == b"BEFORE\r\n"));
    env.write("continue", b"go");
    let after = collect_replay_until(
        &env,
        instance,
        session,
        &mut cursor,
        b"AFTER\r\n",
        "attach2",
    );
    assert_eq!(after, b"AFTER\r\n");
    env.write("finish", b"done");
    let killed = env.terminal(instance, "kill", "terminal.kill", json!({
        "terminalId": session["terminalId"], "generation": session["generation"], "version": session["version"], "clientSeq": 1
    }));
    assert_eq!(killed["type"], "reply", "{killed}");
}

#[test]
fn task_read_reports_exit_status_after_pty_exits() {
    let env = TestEnv::new();
    let instance = "round5-tmux-exit";
    env.start_sh(instance);
    let run = env.tool_ok(
        instance,
        "run",
        instance,
        "bash_run",
        json!({
            "command": "printf 'PANE-CLOSED\\n'; sleep 0.2; exit 23", "waitMs": 0, "pty": true
        }),
    );
    let task = run["task"]["id"].as_str().unwrap();
    let mut output = run["stdout"].as_str().unwrap().to_owned();
    let mut cursor = run["cursor"].clone();
    let deadline = Instant::now() + Duration::from_secs(4);
    let read = loop {
        let read = env.tool_ok(
            instance,
            "read",
            instance,
            "task_input",
            json!({"task": task, "cursor": cursor, "waitMs": 100}),
        );
        output.push_str(read["stdout"].as_str().unwrap());
        cursor = read["cursor"].clone();
        if read["task"]["status"] != "running" {
            break read;
        }
        assert!(Instant::now() < deadline, "task never exited: {read}");
    };
    assert_eq!(read["exitCode"], 23, "{read}");
    assert!(
        output.lines().any(|line| line == "PANE-CLOSED"),
        "{output:?}"
    );
}

#[test]
fn bash_wait_returns_completed_pty_output_and_status() {
    let env = TestEnv::new();
    let instance = "round5-tmux-block";
    env.start_sh(instance);
    let msg = env.tool_ok(
        instance,
        "block",
        instance,
        "bash_run",
        json!({
            "command": "sleep 0.1; printf 'BLOCK-RESULT\\n'; exit 0", "waitMs": 3000, "pty": true
        }),
    );
    assert_eq!(msg["task"]["status"], "0", "{msg}");
    assert!(
        msg["stdout"]
            .as_str()
            .is_some_and(|o| o.lines().any(|l| l == "BLOCK-RESULT")),
        "{msg}"
    );
}

#[test]
fn terminal_close_preserves_terminated_status_for_later_read() {
    let env = TestEnv::new();
    let instance = "round5-tmux-close";
    env.start_sh(instance);
    let started = env.tool_ok(
        instance,
        "run",
        instance,
        "bash_run",
        json!({"command": "sleep 20", "waitMs": 0, "pty": true}),
    );
    let task = started["task"]["id"].as_str().unwrap();
    env.tool_ok(
        instance,
        "close",
        instance,
        "task_manage",
        json!({"command": "close", "task": task}),
    );
    let read = env.tool_ok(
        instance,
        "later-read",
        instance,
        "task_input",
        json!({"task": task, "waitMs": 3000, "untilExit": true}),
    );
    assert_ne!(read["task"]["status"], "running", "{read}");
}

#[test]
fn bash_cancellation_isolated_from_concurrent_request() {
    let env = TestEnv::new();
    let instance = "round5-bash-concurrent";
    env.start_sh(instance);
    let mut session = TransportSession::connect(&env, instance);
    session.send(
        "tool",
        &env.tool_packet(
            "long",
            instance,
            "bash_run",
            json!({"command":"sleep 20","waitMs":25000}),
        ),
    );
    session.send(
        "tool",
        &env.tool_packet(
            "short",
            instance,
            "bash_run",
            json!({"command":"printf survives","waitMs":5000}),
        ),
    );
    session.send(
        "tool",
        &json!({
            "protocol": "rpc", "type": "request", "id": "cancel-long", "method": "tool.call.cancel",
            "message": { "rpcRequestId": "long", "ctxId": instance, "reason": "test" }
        }),
    );
    let replies = session.recv_replies(
        3,
        Duration::from_secs(5),
        "cancelled and surviving RPC responses must settle",
    );
    let cancelled = replies.iter().find(|p| p["id"] == "long").unwrap();
    assert_eq!(cancelled["type"], "error", "{cancelled}");
    assert_eq!(cancelled["error"]["code"], "tool.cancelled", "{cancelled}");
    let survived = replies.iter().find(|p| p["id"] == "short").unwrap();
    assert_eq!(survived["type"], "reply", "{survived}");
    assert_eq!(survived["message"]["stdout"], "survives", "{survived}");
    assert_eq!(
        replies.iter().find(|p| p["id"] == "cancel-long").unwrap()["message"]["cancelled"],
        true
    );
    session.close();
}

#[test]
fn file_edit_failed_batch_publishes_nothing_and_corrected_retry_publishes_atomically() {
    let env = TestEnv::new();
    let instance = "round5-edit-retry";
    env.write("a.txt", "alpha\n");
    env.write("b.txt", "bravo\n");
    env.start_sh(instance);
    env.tool_ok(
        instance,
        "read",
        instance,
        "file_read",
        json!({"files": [{"path":"./a.txt","view":"content"},{"path":"./b.txt","view":"content"}]}),
    );
    let bad = env.tool_ok(instance, "bad", instance, "file_edit", json!({"changes":
        "*** Begin Edit\n*** Patch File: ./a.txt\n@@\n-alpha\n+ALPHA\n*** Patch File: ./b.txt\n@@\n-no-such-line\n+BRAVO\n*** End Edit"
    }));
    assert_eq!(bad["operations"][0]["status"], "notExecuted", "{bad}");
    assert_eq!(bad["operations"][1]["status"], "failed", "{bad}");
    assert_eq!(env.read_str("a.txt"), "alpha\n");
    assert_eq!(env.read_str("b.txt"), "bravo\n");

    let retry = env.tool_ok(instance, "retry", instance, "file_edit", json!({"changes":
        "*** Begin Edit\n*** Patch File: ./a.txt\n@@\n-alpha\n+ALPHA\n*** Patch File: ./b.txt\n@@\n-bravo\n+BRAVO\n*** End Edit"
    }));
    assert!(
        retry["operations"]
            .as_array()
            .unwrap()
            .iter()
            .all(|op| op["status"] == "applied"),
        "{retry}"
    );
    assert_eq!(env.read_str("a.txt"), "ALPHA\n");
    assert_eq!(env.read_str("b.txt"), "BRAVO\n");
}
