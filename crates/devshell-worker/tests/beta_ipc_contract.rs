#![cfg(target_os = "linux")]

#[path = "support/endpoint.rs"]
mod endpoint;
mod support;

use std::fs;
use std::os::unix::fs::symlink;
use std::thread;
use std::time::{Duration, Instant};

use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use endpoint::TransportSession;
use serde_json::{Value, json};
use support::TestEnv;

// The nested shell records its PID and its sleep child's PID before signalling readiness.
fn process_tree_command(env: &TestEnv) -> &'static str {
    env.write(
        "tree.sh",
        concat!(
            "printf '%s\\n' \"$$\" > shell.pid\n",
            "bash -c 'sleep 60 & child=$!; printf \"%s %s\\n\" \"$$\" \"$child\" > descendants.pending; mv descendants.pending descendants.pid; wait' &\n",
            "wait\n"
        ),
    );
    "bash ./tree.sh"
}

fn wait_for_tree_pids(env: &TestEnv) -> Vec<u32> {
    let deadline = Instant::now() + Duration::from_secs(5);
    let ready = env.workspace().join("descendants.pid");
    while !ready.exists() && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(10));
    }
    let mut pids = env.read_str("shell.pid");
    pids.push_str(&env.read_str("descendants.pid"));
    let pids: Vec<u32> = pids
        .split_whitespace()
        .map(|p| p.parse().unwrap())
        .collect();
    assert_eq!(pids.len(), 3);
    assert!(pids.iter().all(|pid| *pid > 1));
    pids
}

fn process_running(pid: u32) -> bool {
    match fs::read_to_string(format!("/proc/{pid}/stat")) {
        Ok(stat) => !matches!(stat.rsplit_once(") ").unwrap().1.as_bytes()[0], b'Z' | b'X'),
        Err(error) => {
            assert!(
                error.kind() == std::io::ErrorKind::NotFound
                    || error.raw_os_error() == Some(libc::ESRCH),
                "failed to read /proc/{pid}/stat: {error}"
            );
            false
        }
    }
}

fn assert_tree_stopped(pids: &[u32]) {
    let deadline = Instant::now() + Duration::from_secs(5);
    while pids.iter().copied().any(process_running) && Instant::now() < deadline {
        thread::sleep(Duration::from_millis(20));
    }
    for pid in pids {
        assert!(
            !process_running(*pid),
            "bash descendant PID {pid} survived termination"
        );
    }
}

fn assert_bash_recovers(env: &TestEnv, instance: &str) {
    let msg = env.tool_ok(
        instance,
        "recovery",
        instance,
        "bash_run",
        json!({ "command": "printf recovered", "waitMs": 5000 }),
    );
    assert_eq!(msg["exitCode"], 0, "{msg}");
    assert_eq!(msg["stdout"], "recovered", "{msg}");
}

fn replay_until(
    env: &TestEnv,
    instance: &str,
    session: &Value,
    from: u64,
    marker: &[u8],
) -> (u64, Vec<u8>) {
    let deadline = Instant::now() + Duration::from_secs(10);
    let (mut cursor, mut bytes) = (from, Vec::new());
    loop {
        let attached = env.terminal(
            instance, "terminal.attach", "terminal.attach",
            json!({ "terminalId": session["terminalId"], "generation": session["generation"], "fromSeq": cursor }),
        );
        assert_eq!(attached["type"], "reply", "{attached}");
        assert_eq!(attached["message"]["session"]["state"], "running");
        for frame in attached["message"]["replay"].as_array().unwrap() {
            assert_eq!(frame["seq"].as_u64().unwrap(), cursor + 1);
            cursor += 1;
            bytes.extend(
                BASE64
                    .decode(frame["dataBase64"].as_str().unwrap())
                    .unwrap(),
            );
        }
        assert_eq!(attached["message"]["session"]["latestSeq"], cursor);
        if bytes.windows(marker.len()).any(|w| w == marker) {
            return (cursor, bytes);
        }
        assert!(
            Instant::now() < deadline,
            "PTY marker missing after {} bytes at seq {cursor}",
            bytes.len()
        );
        thread::sleep(Duration::from_millis(20));
    }
}

#[test]
fn bash_timeout_kills_recorded_child_and_grandchild_pids_and_recovers() {
    let env = TestEnv::new();
    let instance = "beta-timeout-tree";
    let command = process_tree_command(&env);
    env.start_sh(instance);
    let msg = env.tool_ok(
        instance,
        "timeout",
        instance,
        "bash_run",
        json!({ "command": command, "waitMs": 1500 }),
    );
    assert_eq!(msg["termination"], "running", "{msg}");
    let pids = wait_for_tree_pids(&env);
    env.tool_ok(
        instance,
        "close",
        instance,
        "task_manage",
        json!({ "command": "close", "task": msg["task"]["id"] }),
    );
    assert_tree_stopped(&pids);
    assert_bash_recovers(&env, instance);
}

#[test]
fn bash_cancel_kills_recorded_child_and_grandchild_pids_and_recovers() {
    let env = TestEnv::new();
    let instance = "beta-cancel-tree";
    let command = process_tree_command(&env);
    env.start_sh(instance);
    let mut session = TransportSession::connect(&env, instance);
    session.send(
        "tool",
        &env.tool_packet(
            "running",
            instance,
            "bash_run",
            json!({ "command": command, "waitMs": 15000 }),
        ),
    );
    let pids = wait_for_tree_pids(&env);
    for pid in &pids {
        assert!(
            process_running(*pid),
            "PID {pid} was not running before cancellation"
        );
    }
    session.send(
        "tool",
        &json!({
            "protocol": "rpc", "type": "request", "id": "cancel", "method": "tool.call.cancel",
            "message": { "rpcRequestId": "running", "ctxId": instance, "reason": "beta test" }
        }),
    );
    let replies = session.recv_replies(
        2,
        Duration::from_secs(5),
        "cancel and tool responses must arrive before the bash timeout",
    );
    let cancel = replies.iter().find(|p| p["id"] == "cancel").unwrap();
    assert_eq!(cancel["type"], "reply", "{cancel}");
    assert_eq!(cancel["message"]["cancelled"], true, "{cancel}");
    let running = replies.iter().find(|p| p["id"] == "running").unwrap();
    assert_eq!(running["type"], "error", "{running}");
    assert_eq!(running["error"]["code"], "tool.cancelled", "{running}");
    assert_tree_stopped(&pids);
    session.close();
    assert_bash_recovers(&env, instance);
}

#[test]
fn file_edit_rejects_parent_symlink_swap_after_context_read_and_recovers() {
    let env = TestEnv::new();
    let instance = "beta-edit-symlink-swap";
    let directory = env.workspace().join("document");
    let saved = env.workspace().join("saved-document");
    let outside = env.home().join("outside");
    fs::create_dir(&directory).unwrap();
    fs::create_dir(&outside).unwrap();
    fs::write(directory.join("file.txt"), "original\n").unwrap();
    fs::write(outside.join("file.txt"), "original\n").unwrap();
    env.start_workspace_mode(instance);

    let read = env.tool_ok(
        instance,
        "read",
        instance,
        "file_read",
        json!({ "files": [{ "path": "./document/file.txt", "view": "content" }] }),
    );
    assert_eq!(read["files"][0]["content"], "1:original", "{read}");

    fs::rename(&directory, &saved).unwrap();
    symlink(&outside, &directory).unwrap();
    let input = json!({ "changes": "*** Begin Edit\n*** Patch File: ./document/file.txt\n@@\n-original\n+edited\n*** End Edit" });
    let err = env.tool_err(instance, "swap", instance, "file_edit", input.clone());
    assert!(
        matches!(
            err["code"].as_str(),
            Some("file.pathEscapesWorkspace" | "file.writeFailed")
        ),
        "symlink swap must be rejected without writing outside the workspace: {err}"
    );
    assert_eq!(
        fs::read_to_string(outside.join("file.txt")).unwrap(),
        "original\n"
    );
    assert_eq!(
        fs::read_to_string(saved.join("file.txt")).unwrap(),
        "original\n"
    );

    fs::remove_file(&directory).unwrap();
    fs::rename(&saved, &directory).unwrap();
    let recovered = env.tool_ok(instance, "restored", instance, "file_edit", input);
    assert_eq!(
        recovered["operations"][0]["status"], "applied",
        "{recovered}"
    );
    assert_eq!(
        fs::read_to_string(directory.join("file.txt")).unwrap(),
        "edited\n"
    );
    assert_eq!(
        fs::read_to_string(outside.join("file.txt")).unwrap(),
        "original\n"
    );
}

#[test]
fn terminal_high_output_resumes_after_transport_disconnect_without_duplicate_sequences() {
    let env = TestEnv::new();
    let instance = "beta-pty-resume";
    env.write(
        "output.sh",
        concat!(
            "printf 'FIRST-BEGIN\\n'\n",
            "head -c 262144 /dev/zero | tr '\\000' x\n",
            "printf 'FIRST-DONE\\n'\n",
            "while test ! -f release; do sleep 0.02; done\n",
            "head -c 262144 /dev/zero | tr '\\000' y\n",
            "printf 'SECOND-DONE\\n'\n",
            "while test ! -f finish; do sleep 0.02; done\n"
        ),
    );
    env.start_sh(instance);
    let opened = env.terminal(instance, "terminal.open", "terminal.open", json!({
        "workspace": env.workspace(), "cols": 80, "rows": 24, "command": "stty -echo; sh ./output.sh"
    }));
    assert_eq!(opened["type"], "reply", "{opened}");
    let session = &opened["message"];
    let (cursor, first) = replay_until(&env, instance, session, 0, b"FIRST-DONE\r\n");
    let marker = b"FIRST-BEGIN\r\n";
    let start = first
        .windows(marker.len())
        .position(|w| w == marker)
        .expect("missing first PTY payload start marker");
    let mut expected_first = marker.to_vec();
    expected_first.resize(marker.len() + 262144, b'x');
    expected_first.extend_from_slice(b"FIRST-DONE\r\n");
    assert!(
        first[start..] == expected_first,
        "first PTY payload was corrupted or duplicated"
    );

    env.write("release", b"release");
    let (latest, second) = replay_until(&env, instance, session, cursor, b"SECOND-DONE\r\n");
    let mut expected = vec![b'y'; 262144];
    expected.extend_from_slice(b"SECOND-DONE\r\n");
    assert_eq!(second.len(), expected.len());
    assert!(
        second == expected,
        "resumed PTY output was corrupted or duplicated"
    );
    assert!(latest > cursor);

    let empty = env.terminal(instance, "terminal.attach", "terminal.attach", json!({
        "terminalId": session["terminalId"], "generation": session["generation"], "fromSeq": latest
    }));
    assert_eq!(empty["type"], "reply", "{empty}");
    assert_eq!(empty["message"]["replay"], json!([]));
    let killed = env.terminal(instance, "terminal.kill", "terminal.kill", json!({
        "terminalId": session["terminalId"], "generation": session["generation"], "version": session["version"], "clientSeq": 1
    }));
    assert_eq!(killed["type"], "reply", "{killed}");
}

#[test]
fn bash_call_environment_overrides_and_unsets_are_applied_in_order() {
    let env = TestEnv::new();
    let instance = "beta-env-order";
    env.start_sh(instance);
    let msg = env.tool_ok(
        instance,
        "env",
        instance,
        "bash_run",
        json!({
            "command": "printf '%s|%s' \"$BETA_MATRIX_VALUE\" \"${BETA_MATRIX_REMOVE-unset}\"",
            "waitMs": 5000,
            "env": { "BETA_MATRIX_VALUE": "request-value", "BETA_MATRIX_REMOVE": null }
        }),
    );
    assert_eq!(msg["stdout"], "request-value|unset", "{msg}");
}

#[test]
fn bash_nonzero_exit_preserves_both_streams_and_exit_status() {
    let env = TestEnv::new();
    let instance = "beta-nonzero-streams";
    env.start_sh(instance);
    let msg = env.tool_ok(
        instance,
        "nonzero",
        instance,
        "bash_run",
        json!({
            "command": "printf out; printf err >&2; exit 37", "waitMs": 5000
        }),
    );
    assert_eq!(msg["exitCode"], 37, "{msg}");
    assert_eq!(msg["stdout"], "out", "{msg}");
    assert_eq!(msg["stderr"], "err", "{msg}");
    assert_eq!(msg["termination"], "exited", "{msg}");
    assert_bash_recovers(&env, instance);
}

#[test]
fn bash_invalid_zero_timeout_is_rejected_before_process_launch() {
    let env = TestEnv::new();
    let instance = "beta-zero-timeout";
    env.start_sh(instance);
    let marker = env.workspace().join("must-not-run");
    let err = env.tool_err(
        instance,
        "invalid",
        instance,
        "bash_run",
        json!({
            "command": format!("touch {}", marker.display()), "waitMs": 3_600_001
        }),
    );
    assert_eq!(err["code"], "tool.invalidArguments", "{err}");
    assert!(!marker.exists());
    assert_bash_recovers(&env, instance);
}

#[test]
fn bash_cancellation_is_scoped_to_both_context_and_request_id() {
    let env = TestEnv::new();
    let instance = "beta-cancel-identity";
    let command = process_tree_command(&env);
    env.start_sh(instance);
    let mut session = TransportSession::connect(&env, instance);
    session.send(
        "tool",
        &env.tool_packet(
            "same-id",
            "target-ctx",
            "bash_run",
            json!({ "command": command, "waitMs": 15000 }),
        ),
    );
    let pids = wait_for_tree_pids(&env);

    session.send("tool", &json!({
        "protocol": "rpc", "type": "request", "id": "wrong-context", "method": "tool.call.cancel",
        "message": { "rpcRequestId": "same-id", "ctxId": "other-ctx" }
    }));
    let wrong = loop {
        let packet = session.recv_timeout(Duration::from_secs(3));
        if packet["id"] == "wrong-context" {
            break packet;
        }
    };
    assert_eq!(wrong["message"]["cancelled"], false, "{wrong}");
    assert!(
        pids.iter().all(|pid| process_running(*pid)),
        "wrong context cancelled the call"
    );

    session.send("tool", &json!({
        "protocol": "rpc", "type": "request", "id": "right-context", "method": "tool.call.cancel",
        "message": { "rpcRequestId": "same-id", "ctxId": "target-ctx" }
    }));
    let mut replies = vec![wrong];
    let deadline = Instant::now() + Duration::from_secs(5);
    while !replies.iter().any(|p| p["id"] == "right-context")
        || !replies.iter().any(|p| p["id"] == "same-id")
    {
        replies.push(session.recv_timeout(deadline.saturating_duration_since(Instant::now())));
    }
    assert_eq!(
        replies.iter().find(|p| p["id"] == "right-context").unwrap()["message"]["cancelled"],
        true
    );
    assert_eq!(
        replies.iter().find(|p| p["id"] == "same-id").unwrap()["error"]["code"],
        "tool.cancelled"
    );
    assert_tree_stopped(&pids);
    session.close();
    assert_bash_recovers(&env, instance);
}

#[test]
fn file_edit_rejects_external_revision_change_and_accepts_a_fresh_read() {
    let env = TestEnv::new();
    let instance = "beta-file-revision";
    env.write("revision.txt", "original\n");
    env.start_sh(instance);
    env.tool_ok(
        instance,
        "read",
        "revision-ctx",
        "file_read",
        json!({ "files": [{ "path": "revision.txt", "view": "content" }] }),
    );
    env.write("revision.txt", "external\n");
    let stale = env.tool_ok(instance, "stale", "revision-ctx", "file_edit", json!({
        "changes": "*** Begin Edit\n*** Patch File: revision.txt\n@@\n-original\n+worker\n*** End Edit"
    }));
    assert_eq!(stale["operations"][0]["status"], "failed", "{stale}");
    assert_eq!(
        stale["operations"][0]["error"]["code"], "file.revisionMismatch",
        "{stale}"
    );
    assert_eq!(env.read_str("revision.txt"), "external\n");

    env.tool_ok(
        instance,
        "reread",
        "revision-ctx",
        "file_read",
        json!({ "files": [{ "path": "revision.txt", "view": "content" }] }),
    );
    env.tool_ok(instance, "fresh", "revision-ctx", "file_edit", json!({
        "changes": "*** Begin Edit\n*** Patch File: revision.txt\n@@\n-external\n+worker\n*** End Edit"
    }));
    assert_eq!(env.read_str("revision.txt"), "worker\n");
}

#[test]
fn terminal_attach_rejects_stale_generation_and_future_cursor_is_empty() {
    let env = TestEnv::new();
    let instance = "beta-terminal-identity";
    env.start_sh(instance);
    let opened = env.terminal(instance, "terminal.open", "terminal.open", json!({
        "workspace": env.workspace(), "cols": 80, "rows": 24, "command": "stty -echo; printf 'ready\\n'; while :; do read x; done"
    }));
    assert_eq!(opened["type"], "reply", "{opened}");
    let session = &opened["message"];
    let stale = env.terminal(instance, "terminal.attach", "terminal.attach", json!({
        "terminalId": session["terminalId"], "generation": session["generation"].as_u64().unwrap() + 1, "fromSeq": 0
    }));
    assert_eq!(stale["type"], "error", "{stale}");
    assert_eq!(stale["error"]["code"], "instance.conflict", "{stale}");
    for seq in [u64::MAX - 1, u64::MAX] {
        let future = env.terminal(instance, "terminal.attach", "terminal.attach", json!({
            "terminalId": session["terminalId"], "generation": session["generation"], "fromSeq": seq
        }));
        assert_eq!(future["type"], "reply", "{future}");
        assert_eq!(future["message"]["replay"], json!([]), "{future}");
    }
    let killed = env.terminal(instance, "terminal.kill", "terminal.kill", json!({
        "terminalId": session["terminalId"], "generation": session["generation"], "version": session["version"], "clientSeq": 1
    }));
    assert_eq!(killed["type"], "reply", "{killed}");
}

#[test]
fn terminal_commands_reject_stale_version_without_advancing_sequence() {
    let env = TestEnv::new();
    let instance = "beta-terminal-version";
    env.start_sh(instance);
    let opened = env.terminal(instance, "terminal.open", "terminal.open", json!({
        "workspace": env.workspace(), "cols": 80, "rows": 24, "command": "stty -echo; while :; do read x; done"
    }));
    assert_eq!(opened["type"], "reply", "{opened}");
    let session = &opened["message"];
    let input = env.terminal(instance, "terminal.write", "terminal.write", json!({
        "terminalId": session["terminalId"], "generation": session["generation"],
        "version": session["version"].as_u64().unwrap() + 1, "clientSeq": 1, "data": BASE64.encode(b"marker\n")
    }));
    assert_eq!(input["type"], "error", "{input}");
    assert_eq!(input["error"]["code"], "instance.conflict", "{input}");
    let valid = env.terminal(
        instance,
        "terminal.write",
        "terminal.write",
        json!({
            "terminalId": session["terminalId"], "generation": session["generation"],
            "version": session["version"], "clientSeq": 1, "data": BASE64.encode(b"printf ok\r")
        }),
    );
    assert_eq!(valid["type"], "reply", "{valid}");
    let killed = env.terminal(instance, "terminal.kill", "terminal.kill", json!({
        "terminalId": session["terminalId"], "generation": session["generation"], "version": session["version"], "clientSeq": 2
    }));
    assert_eq!(killed["type"], "reply", "{killed}");
}

#[test]
fn terminal_workspace_rejects_symlinked_cwd_outside_workspace() {
    let env = TestEnv::new();
    let instance = "beta-terminal-cwd-boundary";
    let outside = env.home().join("outside-cwd");
    fs::create_dir(&outside).unwrap();
    symlink(&outside, env.workspace().join("escape")).unwrap();
    env.start_workspace_mode(instance);
    let opened = env.terminal(
        instance,
        "terminal.open",
        "terminal.open",
        json!({
            "workspace": env.workspace(), "cwd": "escape", "cols": 80, "rows": 24
        }),
    );
    assert_eq!(opened["type"], "error", "{opened}");
    assert_eq!(
        opened["error"]["code"], "file.pathEscapesWorkspace",
        "{opened}"
    );
}
