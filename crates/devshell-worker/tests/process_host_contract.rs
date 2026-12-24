#![cfg(unix)]

#[path = "support/process.rs"]
mod process_fixture;
mod support;

use std::io::{Read, Write};
use std::os::unix::net::UnixStream;
use std::path::{Path, PathBuf};
use std::process::{Child, Stdio};
use std::time::{Duration, Instant};

use base64::{Engine, engine::general_purpose::STANDARD};
use process_fixture::WorkerFixture;
use serde_json::{Value, json};
use support::TestEnv;

const INSTANCE: &str = "process-host";

struct Fixture {
    child: Child,
    socket: PathBuf,
    generation: String,
    env: TestEnv,
}

impl Fixture {
    fn start() -> Self {
        let env = TestEnv::new();
        let instance = INSTANCE;
        let child = env
            .std_command()
            .args(["_process-host", "--instance", instance])
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        let mut fixture = Self {
            child,
            socket: env.socket_file(instance).with_file_name("process.sock"),
            env,
            generation: String::new(),
        };
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if let Ok(response) = request(&fixture.socket, "process.handshake", json!({}))
                && response["ok"] == true
            {
                fixture.generation = response["result"]["generation"]
                    .as_str()
                    .unwrap()
                    .to_owned();
                break;
            }
            assert!(
                Instant::now() < deadline,
                "process host did not become ready"
            );
            std::thread::sleep(Duration::from_millis(10));
        }
        fixture
    }

    fn call(&self, method: &str, mut input: Value) -> Value {
        if method != "process.handshake" {
            input["generation"] = json!(self.generation);
        }
        let result = request(&self.socket, method, input).unwrap();
        assert_eq!(result["ok"], true, "{result}");
        result["result"].clone()
    }

    fn spawn(&self, command: &str, tty: bool, stdin: Option<&str>, keep_stdin: bool) -> String {
        self.call(
            "process.v1.spawn",
            json!({
                "command": command, "cwd": self.env.protocol_workspace(),
                "tty": tty, "stdin": stdin, "keepStdin": keep_stdin,
            }),
        )["id"]
            .as_str()
            .unwrap()
            .to_string()
    }

    fn read(&self, id: &str, from_seq: u64, wait_ms: u64) -> Value {
        self.call(
            "process.v1.read",
            json!({
                "id": id, "fromSeq": from_seq, "waitMs": wait_ms,
            }),
        )
    }

    fn input(&self, id: &str, bytes: &[u8]) {
        self.call(
            "process.v1.input",
            json!({
                "id": id, "dataBase64": STANDARD.encode(bytes),
            }),
        );
    }
}

impl Drop for Fixture {
    fn drop(&mut self) {
        if self.child.try_wait().ok().flatten().is_some() {
            return;
        }
        let retired = request(
            &self.socket,
            "process.v1.retire",
            json!({"generation": self.generation}),
        )
        .is_ok_and(|response| response["ok"] == true);
        if !retired {
            let _ = self.child.kill();
        }
        if let Err(error) = support::wait_child(&mut self.child, Duration::from_secs(15)) {
            if std::thread::panicking() {
                eprintln!("retire test Process Host: {error}");
            } else {
                panic!("retire test Process Host: {error}");
            }
        }
    }
}

fn request(socket: &Path, method: &str, params: Value) -> std::io::Result<Value> {
    request_stream(socket, method, params).map(|(value, _)| value)
}

fn request_stream(
    socket: &Path,
    method: &str,
    params: Value,
) -> std::io::Result<(Value, UnixStream)> {
    let mut stream = UnixStream::connect(socket)?;
    stream.set_read_timeout(Some(Duration::from_secs(15)))?;
    stream.set_write_timeout(Some(Duration::from_secs(15)))?;
    let body = serde_json::to_vec(&json!({
        "type": "request", "id": "fixture", "method": method, "params": params,
    }))
    .unwrap();
    stream.write_all(&(body.len() as u32).to_be_bytes())?;
    stream.write_all(&body)?;
    let mut length = [0; 4];
    stream.read_exact(&mut length)?;
    let mut body = vec![0; u32::from_be_bytes(length) as usize];
    stream.read_exact(&mut body)?;
    Ok((serde_json::from_slice(&body)?, stream))
}

fn output(page: &Value, channel: &str) -> String {
    let bytes: Vec<u8> = page["frames"]
        .as_array()
        .unwrap()
        .iter()
        .filter(|frame| frame["channel"] == channel)
        .flat_map(|frame| {
            STANDARD
                .decode(frame["dataBase64"].as_str().unwrap())
                .unwrap()
        })
        .collect();
    String::from_utf8(bytes).unwrap()
}

fn wait_for_output(fixture: &Fixture, id: &str, channel: &str, marker: &str) {
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut cursor = 0;
    let mut received = String::new();
    loop {
        let page = fixture.read(id, cursor, 500);
        received.push_str(&output(&page, channel));
        if received.contains(marker) {
            return;
        }
        if let Some(last) = page["frames"].as_array().unwrap().last() {
            cursor = last["seq"].as_u64().unwrap();
        }
        assert!(
            Instant::now() < deadline,
            "missing output: {received:?}, {page}"
        );
    }
}

fn finish(fixture: &Fixture, id: &str) -> Value {
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut cursor = 0;
    loop {
        let page = fixture.read(id, cursor, 500);
        if page["process"]["state"] != "running" {
            return fixture.read(id, 0, 0);
        }
        if let Some(last) = page["frames"].as_array().unwrap().last() {
            cursor = last["seq"].as_u64().unwrap();
        }
        assert!(Instant::now() < deadline, "process did not finish: {page}");
    }
}

#[test]
fn raw_spawn_rejects_lease_metadata_and_owner_injection() {
    let fixture = Fixture::start();
    let owner = json!(["peer", "terminal", "terminal", "grant"]);
    for (field, value) in [
        ("leaseId", json!("injected")),
        ("owner", owner.clone()),
        (
            "terminalLease",
            json!({"leaseId": "injected", "ttlMs": 1000, "owner": owner}),
        ),
    ] {
        let reply = request(
            &fixture.socket,
            "process.v1.spawn",
            json!({
                "generation": fixture.generation, "command": "true",
                "cwd": fixture.env.protocol_workspace(), "tty": true, (field): value,
            }),
        )
        .unwrap();
        assert_eq!(reply["error"]["code"], "rpc.invalidParams", "{reply}");
    }
    assert_eq!(fixture.call("process.v1.list", json!({})), json!([]));
}

#[test]
fn hosted_terminal_lease_rejects_another_owner_on_worker_join_and_kill() {
    let fixture = Fixture::start();
    let owner = json!(["peer", "terminal", "terminal", "grant"]);
    let created = fixture.call("process.v1.spawnLeasedTerminal", json!({
        "spawn": {
            "command": "", "interactive": true, "tty": true, "cwd": fixture.env.protocol_workspace(),
        },
        "lease": {"leaseId": "owned", "ttlMs": 60_000, "owner": owner},
    }));
    fixture.env.json_command(&["start", "--instance", INSTANCE]);
    let denied = |port: &str, method: &str, message: Value| {
        let reply = fixture.env.rpc(INSTANCE, port, &json!({
            "protocol": "rpc", "type": "request", "id": method, "method": method, "message": message,
        }));
        assert_eq!(reply["error"]["code"], "permission_denied", "{reply}");
    };
    denied(
        "artifact",
        "artifact.receive.begin",
        json!({
            "workspace": fixture.env.protocol_workspace(), "targetPath": "./lease.bin",
            "operationLeaseId": "owned", "descriptor": {
                "type": "file", "name": "lease.bin", "mediaType": "application/octet-stream",
                "payloadBytes": 0, "payloadBlake3": blake3::hash(b"").to_hex().to_string(),
            },
        }),
    );
    denied(
        "core",
        "worker.operationLease.revoke",
        json!({"leaseId": "owned"}),
    );
    denied(
        "terminal",
        "terminal.operationLease.renew",
        json!({"leaseId": "owned", "ttlMs": 1}),
    );
    denied(
        "terminal",
        "terminal.kill",
        json!({
            "terminalId": created["id"], "generation": 1, "version": created["terminal"]["version"],
            "clientSeq": 1, "owner": owner,
        }),
    );
    denied(
        "terminal",
        "terminal.attach",
        json!({
            "terminalId": created["id"], "generation": 1, "fromSeq": 0, "restore": false,
        }),
    );
    denied(
        "terminal",
        "terminal.write",
        json!({
            "terminalId": created["id"], "generation": 1, "version": created["terminal"]["version"],
            "clientSeq": 1, "data": "aGVsbG8K",
        }),
    );
    denied(
        "terminal",
        "terminal.resize",
        json!({
            "terminalId": created["id"], "generation": 1, "version": created["terminal"]["version"],
            "clientSeq": 1, "cols": 100, "rows": 30,
        }),
    );
    denied(
        "terminal",
        "terminal.control",
        json!({
            "terminalId": created["id"], "generation": 1, "controller": null,
        }),
    );
    denied(
        "terminal",
        "terminal.control",
        json!({
            "terminalId": created["id"], "generation": 1, "controller": "ctrl-1", "renew": true,
        }),
    );
    denied(
        "terminal",
        "terminal.inspect",
        json!({
            "terminalId": created["id"], "generation": 1,
        }),
    );
    denied(
        "terminal",
        "terminal.directOffer",
        json!({
            "terminalId": created["id"], "generation": 1, "sdp": "v=0\r\n",
        }),
    );
    denied(
        "terminal",
        "terminal.directInvalidate",
        json!({
            "terminalId": created["id"],
        }),
    );

    // Peer B (different host or credential) is rejected on Process Host terminal RPCs,
    // while Peer A from another source port succeeds across all terminal RPCs.
    let peer_a_other_port = json!(["peer", "core", "core", "grant"]);
    let peer_b = json!(["peer-b", "terminal", "terminal", "grant"]);
    let peer_a_wrong_cred = json!(["peer", "terminal", "terminal", "other-grant"]);
    let tid = created["id"].as_str().unwrap();
    let version = created["terminal"]["version"].as_u64().unwrap();

    for unauthorized in [&peer_b, &peer_a_wrong_cred] {
        for (method, params) in [
            (
                "process.v1.terminalAttach",
                json!({
                    "terminal": { "terminalId": tid, "generation": 1, "fromSeq": 0, "restore": false },
                    "owner": unauthorized,
                }),
            ),
            (
                "process.v1.terminalWrite",
                json!({
                    "terminal": { "terminalId": tid, "generation": 1, "version": version, "clientSeq": 1, "data": "YQ==" },
                    "owner": unauthorized,
                }),
            ),
            (
                "process.v1.terminalResize",
                json!({
                    "terminal": { "terminalId": tid, "generation": 1, "version": version, "clientSeq": 1, "cols": 90, "rows": 25 },
                    "owner": unauthorized,
                }),
            ),
            (
                "process.v1.inspect",
                json!({ "id": tid, "owner": unauthorized }),
            ),
            (
                "process.v1.terminalAuthorize",
                json!({ "id": tid, "owner": unauthorized }),
            ),
            (
                "process.v1.renewControl",
                json!({ "id": tid, "controller": "ctrl-x", "owner": unauthorized }),
            ),
            (
                "process.v1.releaseControl",
                json!({ "id": tid, "controller": "ctrl-x", "owner": unauthorized }),
            ),
            (
                "process.v1.subscribe",
                json!({ "id": tid, "takeover": true, "remote": true, "owner": unauthorized }),
            ),
        ] {
            let mut params = params;
            params["generation"] = json!(fixture.generation);
            let reply = request(&fixture.socket, method, params).unwrap();
            assert_eq!(
                reply["ok"], false,
                "{method} should fail for {unauthorized}: {reply}"
            );
            assert_eq!(
                reply["error"]["code"], "permission_denied",
                "{method} for {unauthorized}: {reply}"
            );
        }
    }

    // Peer A from another source port succeeds across attach/inspect/authorize/control/write/resize.
    fixture.call(
        "process.v1.terminalAuthorize",
        json!({ "id": tid, "owner": peer_a_other_port }),
    );
    let attached = fixture.call(
        "process.v1.terminalAttach",
        json!({
            "terminal": { "terminalId": tid, "generation": 1, "fromSeq": 0, "restore": false },
            "owner": peer_a_other_port,
        }),
    );
    assert_eq!(attached["session"]["terminalId"], tid);
    fixture.call(
        "process.v1.inspect",
        json!({ "id": tid, "owner": peer_a_other_port }),
    );
    let (sub_first, _sub_stream) = request_stream(
        &fixture.socket,
        "process.v1.subscribe",
        json!({
            "generation": fixture.generation,
            "id": tid,
            "takeover": true,
            "remote": true,
            "owner": peer_a_other_port,
        }),
    )
    .unwrap();
    assert_eq!(sub_first["ok"], true, "{sub_first}");
    let controller = sub_first["result"]["controller"]
        .as_str()
        .unwrap()
        .to_string();
    fixture.call(
        "process.v1.renewControl",
        json!({ "id": tid, "controller": controller, "owner": peer_a_other_port }),
    );
    let resized = fixture.call(
        "process.v1.terminalResize",
        json!({
            "terminal": {
                "terminalId": tid, "generation": 1, "version": version,
                "clientSeq": 1, "controller": controller, "cols": 90, "rows": 25,
            },
            "owner": peer_a_other_port,
        }),
    );
    let next_version = resized["version"].as_u64().unwrap();
    fixture.call(
        "process.v1.terminalWrite",
        json!({
            "terminal": {
                "terminalId": tid, "generation": 1, "version": next_version,
                "clientSeq": 2, "controller": controller, "data": "Cg==",
            },
            "owner": peer_a_other_port,
        }),
    );
    fixture.call(
        "process.v1.releaseControl",
        json!({ "id": tid, "controller": controller, "owner": peer_a_other_port }),
    );

    fixture.env.json_command(&["stop", "--instance", INSTANCE]);
    assert_eq!(
        fixture.call("process.v1.describe", json!({"id": created["id"]}))["state"],
        "running"
    );
}

#[test]
fn completed_tasks_remain_available_during_capture_and_durable_wait() {
    let fixture = Fixture::start();
    let (created, mut lease) = request_stream(
        &fixture.socket,
        "process.v1.spawn",
        json!({
            "generation": fixture.generation, "retain": true,
            "command": "printf retained", "cwd": fixture.env.protocol_workspace(),
        }),
    )
    .unwrap();
    assert_eq!(created["ok"], true, "{created}");
    let held = created["result"]["id"].as_str().unwrap();
    finish(&fixture, held);
    let waited = fixture.spawn("printf waited", false, None, false);
    fixture.call(
        "process.v1.pinWait",
        json!({"id": waited, "owner": "wait-call"}),
    );
    finish(&fixture, &waited);
    for _ in 0..62 {
        let id = fixture.spawn(":", false, None, false);
        finish(&fixture, &id);
    }
    let new = fixture.spawn(":", false, None, false);
    finish(&fixture, &new);
    for (id, expected) in [(held, "retained"), (waited.as_str(), "waited")] {
        let page = fixture.call(
            "process.v1.capture",
            json!({
                "id": id, "channel": "stdout", "offset": 0, "limit": 32,
            }),
        );
        assert_eq!(
            STANDARD
                .decode(page["dataBase64"].as_str().unwrap())
                .unwrap(),
            expected.as_bytes()
        );
    }
    assert_eq!(
        fixture.call(
            "process.v1.confirmWait",
            json!({
                "id": waited, "owner": "wait-call",
            })
        )["retained"],
        true
    );
    // Close the lease and wait for the Host to drop its reference before
    // checking reclamation. This is a protocol boundary, not a timed race.
    lease.shutdown(std::net::Shutdown::Write).unwrap();
    assert_eq!(lease.read(&mut [0]).unwrap(), 0);
    let new = fixture.spawn(":", false, None, false);
    finish(&fixture, &new);
    let missing = request(
        &fixture.socket,
        "process.v1.describe",
        json!({
            "generation": fixture.generation, "id": held,
        }),
    )
    .unwrap();
    assert_eq!(missing["error"]["code"], "process.notFound", "{missing}");
    fixture.call("process.v1.reconcileWait", json!({"owners": []}));
    let new = fixture.spawn(":", false, None, false);
    finish(&fixture, &new);
    let missing = request(
        &fixture.socket,
        "process.v1.describe",
        json!({
            "generation": fixture.generation, "id": waited,
        }),
    )
    .unwrap();
    assert_eq!(missing["error"]["code"], "process.notFound", "{missing}");
}

#[test]
fn dual_stream_capture_pages_use_one_journal_boundary() {
    let fixture = Fixture::start();
    let id = fixture.spawn(
        "printf 'old-out'; printf 'old-err' >&2; IFS= read -r gate; printf 'new-out'; printf 'new-err' >&2; IFS= read -r gate",
        false, None, true,
    );
    wait_for_output(&fixture, &id, "stdout", "old-out");
    wait_for_output(&fixture, &id, "stderr", "old-err");
    let boundary = fixture.read(&id, 0, 0)["process"].clone();
    let seq = boundary["latestSeq"].as_u64().unwrap();

    let capture = |channel, limit: Value| {
        let page = fixture.call(
            "process.v1.capture",
            json!({
                "id": id, "channel": channel, "offset": 0, "limit": limit,
            }),
        );
        STANDARD
            .decode(page["dataBase64"].as_str().unwrap())
            .unwrap()
    };
    let stdout = capture(
        "stdout",
        boundary["capture"]["stdout"]["storedBytes"].clone(),
    );
    // Publish both streams after stdout was read, but before stderr is paged.
    fixture.input(&id, b"next\n");
    wait_for_output(&fixture, &id, "stdout", "new-out");
    wait_for_output(&fixture, &id, "stderr", "new-err");
    let stderr = capture(
        "stderr",
        boundary["capture"]["stderr"]["storedBytes"].clone(),
    );
    assert_eq!(stdout, b"old-out");
    assert_eq!(stderr, b"old-err");

    let next = fixture.read(&id, seq, 0);
    assert_eq!(output(&next, "stdout"), "new-out");
    assert_eq!(output(&next, "stderr"), "new-err");
    assert_eq!(next["process"]["capture"]["stdout"]["storedBytes"], 14);
    assert_eq!(next["process"]["capture"]["stderr"]["storedBytes"], 14);
    let quiet = fixture.read(&id, next["latestSeq"].as_u64().unwrap(), 0);
    assert_eq!(quiet["process"]["state"], "running");
    assert_eq!(quiet["frames"], json!([]));
}

#[test]
fn independent_host_owns_pipe_and_pty_across_request_disconnects() {
    let fixture = Fixture::start();
    let pid = fixture.call("process.handshake", json!({}))["pid"]
        .as_u64()
        .unwrap();
    assert_eq!(pid, u64::from(fixture.child.id()));

    let pipe = fixture.spawn(
        "printf 'ready\\n'; IFS= read -r value; printf 'out:%s\\n' \"$value\"; printf 'error\\n' >&2; exit 7",
        false, None, true,
    );
    wait_for_output(&fixture, &pipe, "stdout", "ready");
    fixture.input(&pipe, b"hello\n");
    let finished = finish(&fixture, &pipe);
    assert_eq!(finished["process"]["state"], "exited");
    assert_eq!(finished["process"]["exit"]["exitCode"], 7);
    assert_eq!(output(&finished, "stdout"), "ready\nout:hello\n");
    assert_eq!(output(&finished, "stderr"), "error\n");
    // A separate reader sees the same output; no global cursor is consumed.
    assert_eq!(finished, fixture.read(&pipe, 0, 0));

    let eof = fixture.spawn("cat", false, Some("initial stdin\n"), false);
    let finished = finish(&fixture, &eof);
    assert_eq!(finished["process"]["exit"]["exitCode"], 0);
    assert_eq!(output(&finished, "stdout"), "initial stdin\n");

    let pty = fixture.spawn(
        "test -t 0 && test -t 1 || exit 12; stty -echo; printf 'ready\\n'; IFS= read -r value; printf 'received:%s\\n' \"$value\"; exit 9",
        true, None, true,
    );
    wait_for_output(&fixture, &pty, "terminal", "ready");
    let before = fixture.read(&pty, 0, 0);
    let screen = fixture.call("process.v1.inspect", json!({"id": pty}));
    assert_eq!(screen["seq"], before["process"]["latestSeq"]);
    assert!(screen["text"].as_str().unwrap().contains("ready"));
    assert_eq!(fixture.read(&pty, 0, 0), before);
    fixture.call(
        "process.v1.resize",
        json!({ "id": pty, "cols": 100, "rows": 40 }),
    );
    let resized = fixture.call("process.v1.inspect", json!({"id": pty}));
    assert_eq!(resized["cols"], 100);
    assert_eq!(resized["rows"], 40);
    fixture.input(&pty, b"world\n");
    let finished = finish(&fixture, &pty);
    assert_eq!(finished["process"]["state"], "exited");
    assert_eq!(finished["process"]["exit"]["exitCode"], 9);
    assert!(output(&finished, "terminal").contains("received:world"));
    let final_screen = fixture.call("process.v1.inspect", json!({"id": pty}));
    assert_eq!(final_screen["seq"], finished["process"]["latestSeq"]);
    assert!(
        final_screen["text"]
            .as_str()
            .unwrap()
            .contains("received:world")
    );
    assert_eq!(
        fixture
            .call("process.v1.list", json!({}))
            .as_array()
            .unwrap()
            .len(),
        3
    );

    let running = fixture.spawn("sleep 30", false, None, false);
    fixture.call("process.v1.kill", json!({ "id": running }));
    let killed = finish(&fixture, &running);
    assert_eq!(killed["process"]["exit"]["signal"], 9);
    // Retiring this isolated host also terminates any remaining live task.
    let _ = fixture.spawn("sleep 30", true, None, true);
    fixture.call("process.v1.retire", json!({}));
}

#[test]
fn worker_restart_preserves_process_host_and_retirement_releases_it() {
    let fixture = Fixture::start();
    let before = fixture.call("process.handshake", json!({}));
    assert_eq!(before["instance"], INSTANCE);
    assert_eq!(before["version"], 2);
    let task = fixture.spawn(
        "printf 'ready\\n'; IFS= read -r value; printf 'received:%s\\n' \"$value\"",
        false,
        None,
        true,
    );
    wait_for_output(&fixture, &task, "stdout", "ready");
    let listed = fixture.env.json_command(&["terminal", "list"]);
    assert!(
        listed
            .as_array()
            .unwrap()
            .iter()
            .any(|entry| entry["id"] == task)
    );
    let start = fixture.env.json_command(&["start", "--instance", INSTANCE]);
    assert_eq!(start["started"], true);
    assert_eq!(
        fixture.env.json_command(&["stop", "--instance", INSTANCE])["stopped"],
        true
    );
    assert_eq!(
        fixture.env.json_command(&["start", "--instance", INSTANCE])["started"],
        true
    );
    let after = fixture.call("process.handshake", json!({}));
    assert_eq!(after, before);
    assert_eq!(fixture.read(&task, 0, 0)["process"]["state"], "running");
    let wrong_generation = request(
        &fixture.socket,
        "process.v1.kill",
        json!({"id": task, "generation": "previous-generation"}),
    )
    .unwrap();
    assert_eq!(wrong_generation["error"]["code"], "process.staleGeneration");
    fixture.input(&task, b"reconnected\n");
    let finished = finish(&fixture, &task);
    assert!(output(&finished, "stdout").contains("received:reconnected"));
    let _running = fixture.spawn("sleep 30", true, None, true);
    fixture.env.json_command(&["stop", "--instance", INSTANCE]);
    assert_eq!(
        fixture
            .env
            .json_command(&["retire", "--instance", INSTANCE])["retired"],
        true
    );
    assert!(request(&fixture.socket, "process.handshake", json!({})).is_err());
    assert_eq!(fixture.env.json_command(&["terminal", "list"]), json!([]));
}

struct LocalAttach {
    child: nix::unistd::Pid,
    reaped: bool,
    master: Option<std::fs::File>,
    received: Vec<u8>,
}

impl LocalAttach {
    fn start(env: &TestEnv, task: &str) -> Self {
        use nix::pty::{ForkptyResult, Winsize, forkpty};
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;

        let command = env.std_command();
        let executable = CString::new(command.get_program().as_bytes()).unwrap();
        let args = [
            executable.clone(),
            CString::new("terminal").unwrap(),
            CString::new("attach").unwrap(),
            CString::new(task).unwrap(),
            CString::new("--takeover").unwrap(),
        ];
        let mut environment: std::collections::BTreeMap<_, _> = std::env::vars_os().collect();
        for (key, value) in command.get_envs() {
            if let Some(value) = value {
                environment.insert(key.to_owned(), value.to_owned());
            } else {
                environment.remove(key);
            }
        }
        let environment: Vec<_> = environment
            .into_iter()
            .map(|(key, value)| {
                let mut bytes = key.as_bytes().to_vec();
                bytes.push(b'=');
                bytes.extend_from_slice(value.as_bytes());
                CString::new(bytes).unwrap()
            })
            .collect();
        let argv: Vec<_> = args
            .iter()
            .map(|arg| arg.as_ptr())
            .chain(std::iter::once(std::ptr::null()))
            .collect();
        let envp: Vec<_> = environment
            .iter()
            .map(|value| value.as_ptr())
            .chain(std::iter::once(std::ptr::null()))
            .collect();
        // forkpty installs the controlling terminal before the child execs.
        // All arguments are prepared in the parent; the child only calls execve/_exit.
        let (child, master) = match unsafe {
            forkpty(
                Some(&Winsize {
                    ws_row: 24,
                    ws_col: 80,
                    ws_xpixel: 0,
                    ws_ypixel: 0,
                }),
                None,
            )
        }
        .unwrap()
        {
            ForkptyResult::Parent { child, master } => (child, master),
            ForkptyResult::Child => unsafe {
                nix::libc::execve(executable.as_ptr(), argv.as_ptr(), envp.as_ptr());
                nix::libc::_exit(127);
            },
        };
        let master = std::fs::File::from(master);
        nix::fcntl::fcntl(
            &master,
            nix::fcntl::FcntlArg::F_SETFD(nix::fcntl::FdFlag::FD_CLOEXEC),
        )
        .unwrap();
        let flags = nix::fcntl::fcntl(&master, nix::fcntl::FcntlArg::F_GETFL).unwrap();
        nix::fcntl::fcntl(
            &master,
            nix::fcntl::FcntlArg::F_SETFL(
                nix::fcntl::OFlag::from_bits_truncate(flags) | nix::fcntl::OFlag::O_NONBLOCK,
            ),
        )
        .unwrap();
        let mut attach = Self {
            child,
            reaped: false,
            master: Some(master),
            received: Vec::new(),
        };
        // The native CLI publishes this only after raw mode and control are active.
        attach.expect("[CONTROL]");
        attach
    }

    fn try_wait(&mut self) -> Option<nix::sys::wait::WaitStatus> {
        use nix::sys::wait::{WaitPidFlag, WaitStatus, waitpid};
        if self.reaped {
            return None;
        }
        loop {
            match waitpid(self.child, Some(WaitPidFlag::WNOHANG)) {
                Ok(WaitStatus::StillAlive) => return None,
                Ok(status) => {
                    self.reaped = true;
                    return Some(status);
                }
                Err(nix::errno::Errno::EINTR) => continue,
                Err(error) => panic!("wait for native attach: {error}"),
            }
        }
    }

    fn expect(&mut self, marker: &str) {
        let deadline = Instant::now() + Duration::from_secs(8);
        let mut buffer = [0; 8192];
        loop {
            if self
                .received
                .windows(marker.len())
                .any(|bytes| bytes == marker.as_bytes())
            {
                return;
            }
            match self.master.as_mut().unwrap().read(&mut buffer) {
                Ok(n) if n != 0 => self.received.extend_from_slice(&buffer[..n]),
                Err(error) if error.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(10))
                }
                other => panic!(
                    "attach read ended: {other:?}; output={}",
                    String::from_utf8_lossy(&self.received)
                ),
            }
            assert!(
                Instant::now() < deadline,
                "missing {marker}: {}",
                String::from_utf8_lossy(&self.received)
            );
        }
    }

    fn input(&mut self, bytes: &[u8]) {
        self.master.as_mut().unwrap().write_all(bytes).unwrap();
    }

    fn detach(&mut self) {
        self.input(&[0x1d]);
        self.wait_detached();
    }

    fn wait_detached(&mut self) {
        let deadline = Instant::now() + Duration::from_secs(5);
        let mut buffer = [0u8; 8192];
        loop {
            // Keep the master consuming output while the slave flushes and closes.
            // Darwin can wait for pending terminal output during process exit.
            match self.master.as_mut().unwrap().read(&mut buffer) {
                Ok(n) => self.received.extend_from_slice(&buffer[..n]),
                Err(error)
                    if matches!(
                        error.kind(),
                        std::io::ErrorKind::WouldBlock | std::io::ErrorKind::Interrupted
                    ) || error.raw_os_error() == Some(nix::libc::EIO) => {}
                Err(error) => panic!("read while detaching: {error}"),
            }
            if let Some(status) = self.try_wait() {
                assert_eq!(status, nix::sys::wait::WaitStatus::Exited(self.child, 0));
                return;
            }
            assert!(
                Instant::now() < deadline,
                "attach did not detach: {}",
                String::from_utf8_lossy(&self.received)
            );
            std::thread::sleep(Duration::from_millis(10));
        }
    }
}

impl Drop for LocalAttach {
    fn drop(&mut self) {
        if self.reaped || self.try_wait().is_some() {
            return;
        }
        // Release the PTY master before waiting for a killed terminal client.
        drop(self.master.take());
        let _ = nix::sys::signal::kill(self.child, nix::sys::signal::Signal::SIGKILL);
        let deadline = Instant::now() + Duration::from_secs(5);
        while self.try_wait().is_none() && Instant::now() < deadline {
            std::thread::sleep(Duration::from_millis(10));
        }
        if !self.reaped {
            eprintln!("native attach did not exit after SIGKILL");
        }
    }
}

#[test]
fn worker_command_and_native_attach_share_one_pty() {
    let fixture = WorkerFixture::start(INSTANCE);
    assert_eq!(fixture.env.json_command(&["terminal", "list"]), json!([]));
    let started = fixture.tool("bash_run", json!({
        "command": "stty -echo; printf 'attach-ready\\n'; IFS= read -r human; printf 'human:%s\\n' \"$human\"; printf '\\033]2;raw-title\\007'; IFS= read -r model; printf 'model:%s\\n' \"$model\"",
        "pty": true, "waitMs": 20,
    }));
    assert_eq!(started["termination"], "running");
    assert_eq!(started["task"]["pty"], true);
    let task = started["task"]["id"].as_str().unwrap().to_owned();
    let listed = fixture.env.json_command(&["terminal", "list"]);
    assert!(
        listed
            .as_array()
            .unwrap()
            .iter()
            .any(|item| item["id"] == task && item["instance"] == INSTANCE)
    );
    let mut attach = LocalAttach::start(&fixture.env, &task);
    attach.expect("attach-ready");
    let rejected = fixture.env.rpc(
        INSTANCE,
        "tool",
        &json!({
            "protocol": "rpc", "type": "request", "id": "model-during-takeover",
            "method": "task_input",
            "message": {"input": {"task": task, "input": "unwanted\n"},
                "context": {"workspace": fixture.env.protocol_workspace()}}
        }),
    );
    assert_eq!(rejected["type"], "error", "{rejected}");
    let observed_during_takeover = fixture.tool("task_input", json!({"task": task, "waitMs": 0}));
    assert_eq!(
        observed_during_takeover["task"]["humanControl"], true,
        "{observed_during_takeover}"
    );
    assert!(
        rejected["error"]["message"]
            .as_str()
            .unwrap()
            .contains("controlled by another participant")
    );
    attach.input(b"operator\n");
    attach.expect("human:operator");
    // The live client must receive the original OSC control sequence,
    // which cannot be reconstructed from the visible screen.
    attach.expect("\x1b]2;raw-title\x07");
    attach.detach();
    let inspected = fixture.tool("task_inspect", json!({"task": task}));
    assert_eq!(inspected["task"], task);
    assert_eq!(inspected["state"], "running");
    assert_eq!(inspected["humanControl"], false);
    assert!(inspected.get("formatted").is_none(), "{inspected}");
    assert!(inspected.get("restore").is_none(), "{inspected}");
    assert!(
        inspected["text"]
            .as_str()
            .unwrap()
            .contains("human:operator")
    );
    fixture.tool("task_input", json!({"task": task, "input": "agent\n"}));
    let finished = fixture.wait_task(&task, Value::Null);
    assert_eq!(finished["exitCode"], 0);
    assert!(
        finished["stdout"]
            .as_str()
            .unwrap()
            .contains("human:operator")
    );
    assert!(finished["stdout"].as_str().unwrap().contains("model:agent"));
}

#[test]
fn hosted_pipe_wait_deadline_and_retained_output() {
    let fixture = WorkerFixture::start(INSTANCE);
    let task = fixture.tool("bash_run", json!({
        "command": "while [ ! -f pipe-release ]; do sleep 0.05; done; printf 'out:pipe\\n'; printf 'error\\n' >&2; exit 7",
        "waitMs": 0,
    }));
    assert_eq!(task["termination"], "running");
    assert_eq!(task["task"]["pty"], false);
    let id = task["task"]["id"].as_str().unwrap();
    let write_denied = fixture.tool_raw("task_input", json!({"task": id, "input": "pipe\n"}));
    assert_eq!(write_denied["type"], "error", "{write_denied}");
    assert_eq!(write_denied["error"]["code"], "process.stdinClosed");
    assert_eq!(
        write_denied["error"]["message"],
        "stdin is closed for non-PTY tasks; use task_manage(command=\"close\", task=...) to stop a running task, or rerun bash_run with pty=true for interactive input"
    );
    std::fs::write(fixture.env.workspace().join("pipe-release"), b"").unwrap();
    let result = fixture.wait_task(id, task["cursor"].clone());
    assert_eq!(result["exitCode"], 7);
    assert_eq!(result["stdout"], "out:pipe\n");
    assert_eq!(result["stderr"], "error\n");

    let large = fixture.tool(
        "bash_run",
        json!({
            "command": "head -c 6291456 /dev/zero | tr '\\000' x",
            "waitMs": 10000,
        }),
    );
    assert_eq!(large["exitCode"], 0, "{large}");
    assert_eq!(large["stdoutBytes"], 6291456);
    assert_eq!(large["stdoutTruncated"], true);
    assert_eq!(large["stdoutArtifact"]["storedBytes"], 6291456);
}

#[test]
fn remote_terminal_rpc_controls_the_model_pty_and_releases_it() {
    let fixture = WorkerFixture::start(INSTANCE);
    let started = fixture.tool("bash_run", json!({
        "command": "stty -echo; printf 'ready\\n'; IFS= read -r human; printf 'remote:%s\\n' \"$human\"; IFS= read -r model; printf 'model:%s\\n' \"$model\"",
        "pty": true, "waitMs": 20,
    }));
    let id = started["task"]["id"].as_str().unwrap();
    let call = |method: &str, message: Value| {
        fixture.env.rpc(INSTANCE, "terminal", &json!({
        "protocol": "rpc", "type": "request", "id": method, "method": method, "message": message
    }))
    };
    let listed = call("terminal.list", json!({}));
    assert_eq!(listed["type"], "reply", "{listed}");
    let descriptor = listed["message"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["terminalId"] == id)
        .unwrap();
    let taken = call(
        "terminal.control",
        json!({"terminalId": id, "generation": descriptor["generation"]}),
    );
    assert_eq!(taken["type"], "reply", "{taken}");
    let token = taken["message"]["controller"].as_str().unwrap();
    let rejected = fixture.env.rpc(INSTANCE, "tool", &json!({
        "protocol": "rpc", "type": "request", "id": "model-during-remote-control", "method": "task_input",
        "message": {"input": {"task": id, "input": "unwanted\n"}, "context": {"workspace": fixture.env.protocol_workspace()}}
    }));
    assert_eq!(rejected["type"], "error", "{rejected}");
    let observed_during_takeover = fixture.tool("task_input", json!({"task": id, "waitMs": 0}));
    assert_eq!(
        observed_during_takeover["task"]["humanControl"], true,
        "{observed_during_takeover}"
    );
    let resized = call(
        "terminal.resize",
        json!({"terminalId": id, "generation": descriptor["generation"], "version": taken["message"]["session"]["version"], "clientSeq": 1, "controller": token, "cols": 101, "rows": 31}),
    );
    assert_eq!(resized["type"], "reply", "{resized}");
    let written = call(
        "terminal.write",
        json!({"terminalId": id, "generation": descriptor["generation"], "version": resized["message"]["version"], "clientSeq": 2, "controller": token, "data": STANDARD.encode("operator\n")}),
    );
    assert_eq!(written["type"], "reply", "{written}");
    let released = call(
        "terminal.control",
        json!({"terminalId": id, "generation": descriptor["generation"], "controller": token}),
    );
    assert_eq!(released["type"], "reply", "{released}");
    fixture.tool("task_input", json!({"task": id, "input": "agent\n"}));
    let result = fixture.wait_task(id, Value::Null);
    assert_eq!(result["exitCode"], 0, "{result}");
    assert!(
        result["stdout"]
            .as_str()
            .unwrap()
            .contains("remote:operator")
    );
    assert!(result["stdout"].as_str().unwrap().contains("model:agent"));
}

#[test]
fn persistent_terminal_auto_respawns_after_exit_and_closes_cleanly() {
    let fixture = WorkerFixture::start("process-persistent");
    let created = fixture.tool(
        "task_manage",
        json!({
            "command": "create",
            "name": "dev-shell",
            "cwd": "./",
            "shell": "/bin/sh",
            "cols": 90,
            "rows": 30
        }),
    );
    assert!(
        created["cursor"]
            .as_str()
            .is_some_and(|cursor| cursor.starts_with("tc3_")),
        "task_manage(create) must return an initial opaque cursor: {created}"
    );
    let summary = &created["task"];
    assert_eq!(summary["kind"], "terminal", "{created}");
    assert_eq!(summary["persistent"], true, "{created}");
    assert_eq!(summary["pty"], true, "{created}");
    assert_eq!(summary["state"], "running", "{created}");
    assert_eq!(summary["name"], "dev-shell", "{created}");
    assert_eq!(summary["command"], "/bin/sh", "{created}");
    assert!(summary["cwd"].as_str().is_some(), "{created}");
    assert!(
        summary["createdAtMs"].as_u64().unwrap_or(0) > 0,
        "{created}"
    );
    let id = summary["id"].as_str().unwrap().to_owned();

    // Also start a non-persistent task to verify task_manage(list) distinguishes both kinds.
    let job = fixture.tool("bash_run", json!({"command": "printf listed-job"}));
    let job_id = job["task"]["id"].as_str().unwrap().to_owned();

    let listed = fixture.tool("task_manage", json!({"command": "list"}));
    let tasks = listed["tasks"].as_array().unwrap();
    let term_entry = tasks
        .iter()
        .find(|entry| entry["id"] == id)
        .expect("terminal in list");
    assert_eq!(term_entry["kind"], "terminal");
    assert_eq!(term_entry["persistent"], true);
    assert_eq!(term_entry["name"], "dev-shell");
    assert_eq!(term_entry["command"], "/bin/sh");
    assert!(term_entry["cwd"].as_str().is_some());
    let job_entry = tasks
        .iter()
        .find(|entry| entry["id"] == job_id)
        .expect("task in list");
    assert_eq!(job_entry["kind"], "task");
    assert_eq!(job_entry["persistent"], false);
    assert_eq!(job_entry["command"], "printf listed-job");
    assert!(job_entry["cwd"].as_str().is_some());

    // Write a command and verify PTY echo settle captures both echo and command output.
    let extract_pid = |text: &str, marker: &str| -> Option<String> {
        text.split(marker).skip(1).find_map(|rest| {
            let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
            (!digits.is_empty()).then_some(digits)
        })
    };
    let first = fixture.tool(
        "task_input",
        json!({
            "task": id,
            "input": "printf '\\nFIRST-PID:%s\\n' \"$$\"\n",
            "waitMs": 5000
        }),
    );
    assert_eq!(first["termination"], "running", "{first}");
    assert!(
        first["task"].get("alternateScreen").is_none(),
        "normal screen must omit alternateScreen on TaskDescriptor: {first}"
    );
    let first_stdout = first["stdout"].as_str().unwrap();
    let first_pid = extract_pid(first_stdout, "FIRST-PID:")
        .unwrap_or_else(|| panic!("missing FIRST-PID in {first_stdout:?}"));
    let mut cursor = first["cursor"].as_str().unwrap().to_owned();
    assert!(cursor.starts_with("tc3_"), "{cursor}");

    // Entering alternate screen sets alternateScreen: true on TaskDescriptor.
    let alt_enter = fixture.tool(
        "task_input",
        json!({
            "task": id,
            "input": "printf '\\033[?1049hALT-ACTIVE\\n'\n",
            "cursor": cursor,
            "waitMs": 2000
        }),
    );
    cursor = alt_enter["cursor"].as_str().unwrap().to_owned();
    let mut alt_seen = alt_enter["stdout"].as_str().unwrap().contains("ALT-ACTIVE");
    let mut alt_reply = alt_enter;
    let alt_deadline = Instant::now() + Duration::from_secs(5);
    while !alt_seen {
        assert!(
            Instant::now() < alt_deadline,
            "did not observe ALT-ACTIVE: {alt_reply}"
        );
        alt_reply = fixture.tool(
            "task_input",
            json!({"task": id, "cursor": cursor, "waitMs": 500}),
        );
        cursor = alt_reply["cursor"].as_str().unwrap().to_owned();
        alt_seen = alt_reply["stdout"].as_str().unwrap().contains("ALT-ACTIVE");
    }
    assert_eq!(alt_reply["task"]["alternateScreen"], true, "{alt_reply}");

    // Exit the interactive shell; persistent terminal must automatically respawn a fresh shell.
    let after_exit = fixture.tool(
        "task_input",
        json!({
            "task": id,
            "input": "printf '\\033[?1049h'; exit\n",
            "cursor": cursor,
            "waitMs": 1500
        }),
    );
    assert_eq!(after_exit["termination"], "running", "{after_exit}");
    let mut cursor = after_exit["cursor"].as_str().unwrap().to_owned();
    let mut respawn_output = after_exit["stdout"].as_str().unwrap().to_owned();

    // Send a command to the respawned shell (retry briefly if shell is still initializing).
    let deadline = Instant::now() + Duration::from_secs(5);
    let second_pid = loop {
        let reply = fixture.tool_raw(
            "task_input",
            json!({
                "task": id,
                "input": "printf '\\nSECOND-PID:%s\\n' \"$$\"\n",
                "cursor": cursor,
                "waitMs": 2000
            }),
        );
        if reply["type"] == "reply" {
            let msg = &reply["message"];
            assert_eq!(msg["termination"], "running", "{msg}");
            cursor = msg["cursor"].as_str().unwrap().to_owned();
            let chunk = msg["stdout"].as_str().unwrap();
            respawn_output.push_str(chunk);
            if let Some(pid) = extract_pid(chunk, "SECOND-PID:") {
                break pid;
            }
        }
        assert!(
            Instant::now() < deadline,
            "respawned shell did not respond: {reply}"
        );
        std::thread::sleep(Duration::from_millis(50));
    };
    assert_ne!(first_pid, second_pid, "respawned shell must have a new PID");
    assert!(
        respawn_output.contains("[shell restarted]"),
        "expected respawn reset banner in output: {respawn_output:?}"
    );

    let inspected = fixture.tool("task_inspect", json!({"task": id}));
    assert_eq!(inspected["task"], id);
    assert_eq!(inspected["state"], "running");
    assert_eq!(inspected["cols"], 90);
    assert_eq!(inspected["rows"], 30);
    assert_eq!(inspected["alternateScreen"], false, "{inspected}");
    assert!(inspected.get("formatted").is_none(), "{inspected}");
    assert!(inspected.get("restore").is_none(), "{inspected}");
    assert!(
        inspected["text"]
            .as_str()
            .unwrap()
            .contains(&format!("SECOND-PID:{second_pid}")),
        "{inspected}"
    );

    // untilExit is rejected on persistent interactive terminals (they auto-respawn).
    let until_exit_denied = fixture.tool_raw(
        "task_input",
        json!({
            "task": id,
            "untilExit": true,
            "waitMs": 500
        }),
    );
    assert_eq!(until_exit_denied["type"], "error", "{until_exit_denied}");
    assert_eq!(until_exit_denied["error"]["code"], "tool.invalidArguments");

    // Writing input without cursor starts at the current tail, not from byte 0.
    let tail_only = fixture.tool(
        "task_input",
        json!({
            "task": id,
            "input": "printf '\\nTAIL-ONLY-MARKER\\n'\n",
            "waitMs": 2000
        }),
    );
    assert_eq!(tail_only["termination"], "running", "{tail_only}");
    let tail_stdout = tail_only["stdout"].as_str().unwrap();
    assert!(tail_stdout.contains("TAIL-ONLY-MARKER"), "{tail_only}");
    assert!(
        !tail_stdout.contains(&format!("FIRST-PID:{first_pid}")),
        "omitting cursor while writing input must not replay earlier transcript: {tail_stdout:?}"
    );
    cursor = tail_only["cursor"].as_str().unwrap().to_owned();

    // Explicitly close the persistent terminal; it must NOT respawn and must exit cleanly.
    let closed = fixture.tool("task_manage", json!({"command": "close", "task": id}));
    assert_eq!(closed["taskId"], id, "{closed}");
    assert_eq!(closed["killRequested"], true, "{closed}");
    assert_eq!(closed["state"], "exited", "{closed}");

    // Wait for the terminal after closing; already-closed persistent terminal allows reading final state.
    let final_state = fixture.tool(
        "task_input",
        json!({
            "task": id,
            "cursor": cursor,
            "waitMs": 1000
        }),
    );
    assert_ne!(final_state["termination"], "running", "{final_state}");
}

#[test]
fn persistent_terminal_rejects_stale_cursor_after_shell_respawn() {
    let fixture = WorkerFixture::start("process-stale-shell-cursor");
    let created = fixture.tool(
        "task_manage",
        json!({
            "command": "create",
            "name": "cursor-shell",
            "cwd": "./",
            "shell": "/bin/sh"
        }),
    );
    let id = created["task"]["id"].as_str().unwrap().to_owned();
    let stale_cursor = created["cursor"].as_str().unwrap().to_owned();
    assert!(stale_cursor.starts_with("tc3_"), "{created}");

    let first = fixture.tool(
        "task_input",
        json!({
            "task": id,
            "input": "printf '\\033[?1049h'; exit\n",
            "waitMs": 1500
        }),
    );
    assert_eq!(first["termination"], "running", "{first}");
    let deadline = Instant::now() + Duration::from_secs(5);
    let mut observed = first["stdout"].as_str().unwrap().to_owned();
    while !observed.contains("[shell restarted]") {
        assert!(
            Instant::now() < deadline,
            "shell did not respawn: {observed:?}"
        );
        let reply = fixture.tool("task_input", json!({"task": id, "waitMs": 500}));
        assert_eq!(reply["termination"], "running", "{reply}");
        observed.push_str(reply["stdout"].as_str().unwrap());
    }

    for input in [None, Some("printf 'MUST-NOT-RUN\\n'\n")] {
        let mut request = json!({
            "task": id,
            "cursor": stale_cursor,
            "waitMs": 0
        });
        if let Some(input) = input {
            request["input"] = json!(input);
        }
        let rejected = fixture.tool_raw("task_input", request);
        assert_eq!(rejected["type"], "error", "{rejected}");
        assert_eq!(
            rejected["error"]["code"], "process.staleCursor",
            "{rejected}"
        );
        assert_eq!(
            rejected["error"]["message"],
            "task cursor belongs to a previous shell instance; omit cursor to read from the current shell instance",
            "{rejected}"
        );
    }

    let fresh = fixture.tool(
        "task_input",
        json!({
            "task": id,
            "input": "printf 'AFTER-RESPAWN-OK\\n'\n",
            "waitMs": 2000
        }),
    );
    assert_eq!(fresh["termination"], "running", "{fresh}");
    assert!(
        fresh["stdout"]
            .as_str()
            .unwrap()
            .contains("AFTER-RESPAWN-OK"),
        "{fresh}"
    );
}

#[test]
fn task_input_preserves_split_utf8_on_both_pipes() {
    let fixture = WorkerFixture::start("process-cursor-utf8");
    let started = fixture.tool(
        "bash_run",
        json!({
            "command": r"printf 'out\344'; printf 'err\360\237' >&2; while [ ! -f release-utf8 ]; do sleep 0.02; done; printf '\270\255'; printf '\232\200' >&2",
            "waitMs": 500,
        }),
    );
    let id = started["task"]["id"].as_str().unwrap();
    std::fs::write(fixture.env.workspace().join("release-utf8"), b"").unwrap();
    let rest = fixture.wait_task(id, started["cursor"].clone());
    assert_eq!(started["stdout"], "out", "{started}");
    assert_eq!(started["stderr"], "err", "{started}");
    assert_eq!(rest["stdout"], "中", "{rest}");
    assert_eq!(rest["stderr"], "🚀", "{rest}");
    assert_eq!(rest["exitCode"], 0, "{rest}");
}

#[test]
fn task_input_opaque_cursor_and_manage_validation() {
    let fixture = WorkerFixture::start("process-cursor-validation");
    let started = fixture.tool(
        "bash_run",
        json!({
            "command": "printf 'line-1\\n'; sleep 0.15; printf 'line-2\\n'",
            "waitMs": 0
        }),
    );
    let id = started["task"]["id"].as_str().unwrap().to_owned();
    let cursor1 = started["cursor"].as_str().unwrap().to_owned();
    assert!(cursor1.starts_with("tc3_"), "{started}");

    // Invalid cursor must fail with tool.invalidArguments.
    let bad_cursor = fixture.tool_raw(
        "task_input",
        json!({"task": id, "cursor": "not-a-cursor", "waitMs": 100}),
    );
    assert_eq!(bad_cursor["type"], "error", "{bad_cursor}");
    assert_eq!(bad_cursor["error"]["code"], "tool.invalidArguments");
    assert_eq!(bad_cursor["error"]["message"], "invalid task cursor");

    // Incremental polling via opaque cursor collects remaining output without duplication.
    let mut combined = started["stdout"].as_str().unwrap().to_owned();
    let rest = fixture.tool(
        "task_input",
        json!({
            "task": id,
            "cursor": cursor1,
            "waitMs": 5000,
            "untilExit": true
        }),
    );
    assert_eq!(rest["termination"], "exited", "{rest}");
    assert_eq!(rest["untilExit"], true, "{rest}");
    combined.push_str(rest["stdout"].as_str().unwrap());
    assert_eq!(combined, "line-1\nline-2\n");

    let other = fixture.tool(
        "bash_run",
        json!({"command": "printf 12345678901234567890"}),
    );
    let mixed = fixture.tool_raw(
        "task_input",
        json!({"task": other["task"]["id"], "cursor": rest["cursor"], "waitMs": 0}),
    );
    assert_eq!(mixed["type"], "error", "{mixed}");
    assert_eq!(mixed["error"]["code"], "tool.invalidArguments", "{mixed}");
    assert_eq!(
        mixed["error"]["message"], "task cursor does not belong to task",
        "{mixed}"
    );

    // task_manage validation checks.
    for invalid in [
        json!({"command": "close"}),
        json!({"command": "close", "task": "   "}),
        json!({"command": "create", "name": "-invalid-start"}),
        json!({"command": "create", "workdir": "./"}),
        json!({"command": "unknown"}),
    ] {
        let response = fixture.tool_raw("task_manage", invalid.clone());
        assert_eq!(response["type"], "error", "{invalid}: {response}");
    }

    // Known fields from another command do not invalidate an otherwise clear operation.
    let listed_with_extra = fixture.tool(
        "task_manage",
        json!({"command": "list", "task": id, "name": "ignored", "cwd": "ignored"}),
    );
    assert!(listed_with_extra["tasks"].is_array(), "{listed_with_extra}");

    let created_with_extra = fixture.tool(
        "task_manage",
        json!({
            "command": "create",
            "task": id,
            "name": "lenient-create",
            "cwd": "./",
            "shell": "/bin/sh",
            "cols": 80,
            "rows": 24
        }),
    );
    let terminal_id = created_with_extra["task"]["id"].as_str().unwrap();
    let closed_with_extra = fixture.tool(
        "task_manage",
        json!({
            "command": "close",
            "task": terminal_id,
            "name": "ignored",
            "cwd": "ignored",
            "shell": "/bin/sh",
            "cols": 80,
            "rows": 24
        }),
    );
    assert_eq!(
        closed_with_extra["taskId"], terminal_id,
        "{closed_with_extra}"
    );
}

#[test]
fn persistent_terminal_rapid_exit_breaks_respawn_loop() {
    let fixture = WorkerFixture::start("process-respawn-circuit");
    let created = fixture.tool(
        "task_manage",
        json!({
            "command": "create",
            "name": "broken-shell",
            "cwd": "./",
            "shell": if cfg!(target_os = "macos") { "/usr/bin/false" } else { "/bin/false" }
        }),
    );
    let id = created["task"]["id"].as_str().unwrap().to_owned();
    let deadline = Instant::now() + Duration::from_secs(6);
    loop {
        let listed = fixture.tool("task_manage", json!({"command": "list"}));
        let entry = listed["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["id"] == id)
            .expect("terminal listed");
        if entry["state"] == "failed" {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "broken persistent shell never tripped circuit breaker: {entry}"
        );
        std::thread::sleep(Duration::from_millis(100));
    }
    for input in [
        json!({"task": id, "waitMs": 0}),
        json!({"task": id, "input": "\n", "waitMs": 0}),
    ] {
        let reply = fixture.tool_raw("task_input", input);
        assert_eq!(reply["type"], "error", "{reply}");
        assert_eq!(reply["error"]["code"], "process.taskFailed", "{reply}");
        assert_eq!(
            reply["error"]["message"], "persistent terminal shell exited repeatedly",
            "{reply}"
        );
    }
    let healthy = fixture.tool("bash_run", json!({"command": "printf healthy"}));
    assert_eq!(healthy["stdout"], "healthy", "{healthy}");
}

#[test]
fn task_input_without_cursor_reports_timeout_when_no_new_output_follows_input() {
    let fixture = WorkerFixture::start("process-input-timeout-reason");
    let started = fixture.tool(
        "bash_run",
        json!({
            "command": "stty -echo; printf 'READY\\n'; IFS= read -r line; printf 'GOT:%s\\n' \"$line\"",
            "pty": true,
            "waitMs": 300
        }),
    );
    let id = started["task"]["id"].as_str().unwrap().to_owned();
    assert_eq!(started["termination"], "running", "{started}");
    assert!(
        started["stdout"].as_str().unwrap().contains("READY"),
        "{started}"
    );

    // Send a character without newline while echo is disabled and cursor is omitted:
    // latestSeq is already > 0 from READY, yet no new output arrives after input.
    let no_response = fixture.tool(
        "task_input",
        json!({
            "task": id,
            "input": "a",
            "waitMs": 200
        }),
    );
    assert_eq!(no_response["termination"], "running", "{no_response}");
    assert_eq!(no_response["waitReason"], "timeout", "{no_response}");

    let done = fixture.tool(
        "task_input",
        json!({
            "task": id,
            "input": "bc\n",
            "cursor": no_response["cursor"],
            "waitMs": 3000,
            "untilExit": true
        }),
    );
    assert_eq!(done["termination"], "exited", "{done}");
    assert!(
        done["stdout"].as_str().unwrap().contains("GOT:abc"),
        "{done}"
    );
}

#[test]
fn task_input_on_exited_pty_reports_process_exited_and_allows_reads() {
    let fixture = WorkerFixture::start("process-exited-pty-input");
    let finished = fixture.tool(
        "bash_run",
        json!({
            "command": "printf 'PTY-DONE\\n'",
            "pty": true,
            "waitMs": 5000
        }),
    );
    assert_eq!(finished["termination"], "exited", "{finished}");
    let id = finished["task"]["id"].as_str().unwrap();

    let denied = fixture.tool_raw(
        "task_input",
        json!({
            "task": id,
            "input": "hello\n",
            "waitMs": 0
        }),
    );
    assert_eq!(denied["type"], "error", "{denied}");
    assert_eq!(denied["error"]["code"], "process.exited", "{denied}");
    assert_eq!(
        denied["error"]["message"],
        "process has already exited; omit input to read retained output",
        "{denied}"
    );

    let read_back = fixture.tool(
        "task_input",
        json!({
            "task": id,
            "waitMs": 0
        }),
    );
    assert_eq!(read_back["termination"], "exited", "{read_back}");
    assert!(
        read_back["stdout"].as_str().unwrap().contains("PTY-DONE"),
        "{read_back}"
    );
}

#[test]
fn task_input_settle_cap_returns_promptly_under_continuous_output() {
    let fixture = WorkerFixture::start("process-settle-cap");
    let started = fixture.tool(
        "bash_run",
        json!({
            "command": "stty -echo; printf 'READY\\n'; IFS= read -r _; while true; do printf 'tick\\n'; sleep 0.03; done",
            "pty": true,
            "waitMs": 500
        }),
    );
    assert_eq!(started["termination"], "running", "{started}");
    let id = started["task"]["id"].as_str().unwrap();

    let begin = Instant::now();
    let reply = fixture.tool(
        "task_input",
        json!({
            "task": id,
            "input": "go\n",
            "waitMs": 5000
        }),
    );
    let elapsed = begin.elapsed();
    assert_eq!(reply["termination"], "running", "{reply}");
    assert_eq!(reply["waitReason"], "output", "{reply}");
    assert!(
        reply["stdout"].as_str().unwrap().contains("tick"),
        "{reply}"
    );
    assert!(
        elapsed < Duration::from_millis(2000),
        "settle debounce cap should prevent waiting full waitMs (elapsed: {elapsed:?})"
    );
}

#[test]
fn task_input_does_not_short_circuit_wait_ms_on_pty_echo_only() {
    let fixture = WorkerFixture::start("process-pty-echo-wait");
    let started = fixture.tool(
        "bash_run",
        json!({
            "command": "printf 'READY\\n'; while IFS= read -r cmd; do sh -c \"$cmd\"; done",
            "pty": true,
            "waitMs": 500
        }),
    );
    assert_eq!(started["termination"], "running", "{started}");
    let id = started["task"]["id"].as_str().unwrap().to_owned();

    // Delayed command: PTY echoes immediately, real output arrives at ~350ms (> 150ms settle).
    let delayed = fixture.tool(
        "task_input",
        json!({
            "task": id,
            "input": "sleep 0.35; printf 'DELAYED-OUT\\n'\n",
            "waitMs": 2500
        }),
    );
    assert_eq!(delayed["termination"], "running", "{delayed}");
    assert_eq!(delayed["waitReason"], "output", "{delayed}");
    assert!(
        delayed["stdout"].as_str().unwrap().contains("DELAYED-OUT"),
        "PTY echo must not short-circuit before command output arrives: {delayed}"
    );

    // Silent command: PTY echoes immediately, no program output follows -> should wait full waitMs.
    let begin = Instant::now();
    let silent = fixture.tool(
        "task_input",
        json!({
            "task": id,
            "cursor": delayed["cursor"],
            "input": "sleep 5\n",
            "waitMs": 500
        }),
    );
    let elapsed = begin.elapsed();
    assert_eq!(silent["termination"], "running", "{silent}");
    assert_eq!(silent["waitReason"], "timeout", "{silent}");
    assert!(
        elapsed >= Duration::from_millis(450),
        "echo-only output should wait until waitMs expires (elapsed: {elapsed:?}, reply: {silent})"
    );
}

#[test]
fn task_input_supports_tmux_send_keys_literal_mode_and_empty_array_poll() {
    let fixture = WorkerFixture::start("process-tmux-send-keys");

    // 1. Raw-mode PTY verifies exact terminal bytes for named keys and modifiers.
    let raw_pty = fixture.tool(
        "bash_run",
        json!({
            "command": "stty raw -echo; printf 'RAW-READY\\n'; dd bs=1 count=17 2>/dev/null | od -An -tx1 -v",
            "pty": true,
            "waitMs": 500
        }),
    );
    assert_eq!(raw_pty["termination"], "running", "{raw_pty}");
    let raw_id = raw_pty["task"]["id"].as_str().unwrap().to_owned();
    let encoded = fixture.tool(
        "task_input",
        json!({
            "task": raw_id,
            "input": ["A", "Enter", "C-c", "C-d", "Escape", "Up", "S-Tab", "C-Left"],
            "untilExit": true,
            "waitMs": 5000
        }),
    );
    assert_eq!(encoded["termination"], "exited", "{encoded}");
    let hex_bytes: Vec<&str> = encoded["stdout"]
        .as_str()
        .unwrap()
        .split_whitespace()
        .collect();
    assert_eq!(
        hex_bytes,
        vec![
            "41", "0d", "03", "04", "1b", "1b", "5b", "41", "1b", "5b", "5a", "1b", "5b", "31",
            "3b", "35", "44"
        ],
        "unexpected raw PTY bytes: {encoded}"
    );

    // 2. literal: true bypasses key-name lookup.
    let literal_pty = fixture.tool(
        "bash_run",
        json!({
            "command": "stty raw -echo; printf 'LIT-READY\\n'; dd bs=1 count=10 2>/dev/null | od -An -tx1 -v",
            "pty": true,
            "waitMs": 500
        }),
    );
    assert_eq!(literal_pty["termination"], "running", "{literal_pty}");
    let literal_id = literal_pty["task"]["id"].as_str().unwrap().to_owned();
    let literal_out = fixture.tool(
        "task_input",
        json!({
            "task": literal_id,
            "input": ["Enter", "C-c", "Up"],
            "literal": true,
            "untilExit": true,
            "waitMs": 5000
        }),
    );
    assert_eq!(literal_out["termination"], "exited", "{literal_out}");
    let literal_hex: Vec<&str> = literal_out["stdout"]
        .as_str()
        .unwrap()
        .split_whitespace()
        .collect();
    assert_eq!(
        literal_hex,
        vec!["45", "6e", "74", "65", "72", "43", "2d", "63", "55", "70"],
        "literal mode should send raw ASCII bytes for key names: {literal_out}"
    );

    // 3. Echo-wait debounce works with ["...", "Enter"] token arrays too.
    let shell_pty = fixture.tool(
        "bash_run",
        json!({
            "command": "printf 'SH-READY\\n'; while IFS= read -r cmd; do sh -c \"$cmd\"; done",
            "pty": true,
            "waitMs": 500
        }),
    );
    assert_eq!(shell_pty["termination"], "running", "{shell_pty}");
    let shell_id = shell_pty["task"]["id"].as_str().unwrap().to_owned();
    let delayed = fixture.tool(
        "task_input",
        json!({
            "task": shell_id,
            "input": ["sleep 0.35; printf 'TMUX-DELAYED\\n'", "Enter"],
            "waitMs": 2500
        }),
    );
    assert_eq!(delayed["waitReason"], "output", "{delayed}");
    assert!(
        delayed["stdout"].as_str().unwrap().contains("TMUX-DELAYED"),
        "expected delayed output after Enter token: {delayed}"
    );

    // 4. Empty token array [] is treated as a read-only poll (allowed on pipe tasks).
    let pipe = fixture.tool(
        "bash_run",
        json!({
            "command": "printf 'PIPE-POLL\\n'; sleep 2",
            "waitMs": 200
        }),
    );
    assert_eq!(pipe["termination"], "running", "{pipe}");
    let pipe_id = pipe["task"]["id"].as_str().unwrap().to_owned();
    let polled = fixture.tool(
        "task_input",
        json!({
            "task": pipe_id,
            "input": [],
            "waitMs": 0
        }),
    );
    assert_eq!(polled["termination"], "running", "{polled}");
    assert!(
        polled["stdout"].as_str().unwrap().contains("PIPE-POLL"),
        "empty input array should read pipe output without error: {polled}"
    );
    fixture.tool("task_manage", json!({"command": "close", "task": shell_id}));
    fixture.tool("task_manage", json!({"command": "close", "task": pipe_id}));
}

#[test]
fn persistent_terminal_closes_promptly_during_respawn_backoff() {
    let fixture = WorkerFixture::start("process-close-during-backoff");
    let created = fixture.tool(
        "task_manage",
        json!({
            "command": "create",
            "name": "backoff-shell",
            "cwd": "./",
            "shell": if cfg!(target_os = "macos") { "/usr/bin/false" } else { "/bin/false" }
        }),
    );
    let id = created["task"]["id"].as_str().unwrap().to_owned();
    // Wait briefly so at least one rapid exit occurs and the supervisor enters backoff.
    std::thread::sleep(Duration::from_millis(120));

    let begin = Instant::now();
    let closed = fixture.tool("task_manage", json!({"command": "close", "task": id}));
    let elapsed = begin.elapsed();
    assert_eq!(closed["taskId"], id, "{closed}");
    assert_eq!(closed["killRequested"], true, "{closed}");
    assert_eq!(closed["state"], "exited", "{closed}");
    assert!(
        elapsed < Duration::from_millis(1000),
        "close should wake up backoff wait promptly (elapsed: {elapsed:?})"
    );
}

#[test]
fn human_created_terminal_can_be_adopted_by_model_and_managed_by_name() {
    let instance = "process-human-create";
    let fixture = WorkerFixture::start(instance);
    let ws = fixture.env.protocol_workspace();

    // Create via CLI before any Process Host exists (delegates through running Worker daemon).
    let created = fixture.env.json_command(&[
        "terminal",
        "create",
        "--instance",
        instance,
        "--workspace",
        &ws,
        "--name",
        "human-dev",
        "--detach",
    ]);
    let id = created["id"].as_str().expect("created id").to_owned();
    assert_eq!(created["instance"], instance, "{created}");
    assert_eq!(created["name"], "human-dev", "{created}");
    assert_eq!(created["persistent"], true, "{created}");
    assert_eq!(created["state"], "running", "{created}");

    // Model discovers the human-created terminal in the same workspace and operates it.
    let listed = fixture.tool("task_manage", json!({"command": "list"}));
    let tasks = listed["tasks"].as_array().expect("tasks array");
    assert!(
        tasks
            .iter()
            .any(|entry| entry["id"] == id && entry["name"] == "human-dev"),
        "model should discover human-created terminal: {listed}"
    );

    let reply = fixture.tool(
        "task_input",
        json!({
            "task": id,
            "input": "printf 'MODEL_ADOPTED_OK\\n'\r",
            "waitMs": 5000
        }),
    );
    assert!(
        reply["stdout"]
            .as_str()
            .unwrap()
            .contains("MODEL_ADOPTED_OK"),
        "{reply}"
    );

    // Human inspects by name without entering raw attach mode.
    let inspected = fixture
        .env
        .json_command(&["terminal", "inspect", "human-dev"]);
    assert_eq!(inspected["task"], id, "{inspected}");
    assert!(
        inspected["text"]
            .as_str()
            .unwrap()
            .contains("MODEL_ADOPTED_OK"),
        "{inspected}"
    );

    // Human lists as table and closes by name.
    let table_output = fixture
        .env
        .std_command()
        .args(["terminal", "list", "--table"])
        .output()
        .unwrap();
    assert!(table_output.status.success());
    let table_text = String::from_utf8_lossy(&table_output.stdout);
    assert!(table_text.contains("human-dev"), "{table_text}");
    assert!(table_text.contains("terminal"), "{table_text}");

    let closed = fixture
        .env
        .json_command(&["terminal", "close", "human-dev"]);
    assert_eq!(closed["taskId"], id, "{closed}");
    assert_eq!(closed["killRequested"], true, "{closed}");
    assert_eq!(closed["state"], "exited", "{closed}");
}

#[test]
fn native_attach_supports_live_takeover_toggle_and_name_lookup() {
    let instance = "process-live-toggle";
    let fixture = WorkerFixture::start(instance);
    let created = fixture.tool(
        "task_manage",
        json!({
            "command": "create",
            "name": "live-toggle",
            "cwd": "./"
        }),
    );
    let id = created["task"]["id"].as_str().unwrap().to_owned();

    // Attach by terminal name with initial takeover.
    let mut attach = LocalAttach::start(&fixture.env, "live-toggle");
    attach.input(b"printf 'HUMAN_INIT_OK\\n'\r");
    attach.expect("HUMAN_INIT_OK");

    // While human holds control, model input is rejected.
    let rejected = fixture.tool_raw(
        "task_input",
        json!({"task": id, "input": "printf 'BLOCKED\\n'\r"}),
    );
    assert_eq!(rejected["type"], "error", "{rejected}");
    assert_eq!(
        rejected["error"]["code"], "process.controlOwned",
        "{rejected}"
    );

    // Human presses Ctrl+] t to release control and switch to OBSERVE mode live.
    attach.input(&[0x1d, b't']);
    attach.expect("[OBSERVE]");

    // Model can now write while the human watches live in the same attach session.
    let model_reply = fixture.tool(
        "task_input",
        json!({
            "task": id,
            "input": "printf 'MODEL_WHILE_OBSERVING\\n'\r",
            "waitMs": 5000
        }),
    );
    assert!(
        model_reply["stdout"]
            .as_str()
            .unwrap()
            .contains("MODEL_WHILE_OBSERVING"),
        "{model_reply}"
    );
    attach.expect("MODEL_WHILE_OBSERVING");

    // Human presses Ctrl+] t again to reclaim control live.
    attach.received.clear();
    attach.input(&[0x1d, b't']);
    attach.expect("[CONTROL]");

    let rejected_again = fixture.tool_raw(
        "task_input",
        json!({"task": id, "input": "printf 'BLOCKED_AGAIN\\n'\r"}),
    );
    assert_eq!(rejected_again["type"], "error", "{rejected_again}");
    assert_eq!(
        rejected_again["error"]["code"], "process.controlOwned",
        "{rejected_again}"
    );

    // Detach immediately with Ctrl+] d.
    attach.input(&[0x1d, b'd']);
    attach.wait_detached();

    // Close cleanly.
    let closed = fixture.tool("task_manage", json!({"command": "close", "task": id}));
    assert_eq!(closed["state"], "exited", "{closed}");
}

#[test]
fn terminal_descriptor_metadata_inspect_and_release_restores_pre_takeover_size() {
    let instance = "terminal-meta-resize-restore";
    let fixture = WorkerFixture::start(instance);
    let call = |method: &str, message: Value| {
        fixture.env.rpc(
            instance,
            "terminal",
            &json!({
                "protocol": "rpc",
                "type": "request",
                "id": method,
                "method": method,
                "message": message
            }),
        )
    };
    let opened = call(
        "terminal.open",
        json!({
            "cols": 120,
            "rows": 36,
            "cwd": "./",
            "workspace": fixture.env.protocol_workspace(),
            "name": "human-shell",
            "persistent": true
        }),
    );
    assert_eq!(opened["type"], "reply", "{opened}");
    let descriptor = &opened["message"];
    let id = descriptor["terminalId"].as_str().unwrap().to_owned();
    assert_eq!(descriptor["name"], "human-shell", "{descriptor}");
    assert_eq!(descriptor["persistent"], true, "{descriptor}");
    assert_eq!(descriptor["humanControl"], false, "{descriptor}");
    assert_eq!(descriptor["cols"], 120, "{descriptor}");
    assert_eq!(descriptor["rows"], 36, "{descriptor}");

    let written = call(
        "terminal.write",
        json!({
            "terminalId": id,
            "generation": descriptor["generation"],
            "version": descriptor["version"],
            "clientSeq": 1,
            "data": STANDARD.encode("echo INSPECT_MARKER_42\r")
        }),
    );
    assert_eq!(written["type"], "reply", "{written}");

    let deadline = Instant::now() + Duration::from_secs(5);
    let inspected = loop {
        let inspected = call(
            "terminal.inspect",
            json!({"terminalId": id, "generation": descriptor["generation"]}),
        );
        assert_eq!(inspected["type"], "reply", "{inspected}");
        if inspected["message"]["lines"]
            .as_array()
            .is_some_and(|lines| {
                lines.iter().any(|line| {
                    line.as_str()
                        .is_some_and(|s| s.contains("INSPECT_MARKER_42"))
                })
            })
        {
            break inspected;
        }
        assert!(
            Instant::now() < deadline,
            "terminal.inspect did not observe INSPECT_MARKER_42: {inspected}"
        );
        std::thread::sleep(Duration::from_millis(25));
    };
    assert_eq!(inspected["message"]["cols"], 120, "{inspected}");
    assert_eq!(inspected["message"]["rows"], 36, "{inspected}");
    assert_eq!(
        inspected["message"]["session"]["name"], "human-shell",
        "{inspected}"
    );
    let lines = inspected["message"]["lines"].as_array().unwrap();
    assert!(!lines.is_empty(), "{inspected}");
    assert!(
        lines.iter().any(|line| line
            .as_str()
            .is_some_and(|s| s.contains("INSPECT_MARKER_42"))),
        "{inspected}"
    );
    assert!(
        inspected["message"]["cursor"]["row"].is_u64(),
        "{inspected}"
    );
    assert!(
        inspected["message"]["cursor"]["col"].is_u64(),
        "{inspected}"
    );

    let control = call(
        "terminal.control",
        json!({"terminalId": id, "generation": descriptor["generation"]}),
    );
    assert_eq!(control["type"], "reply", "{control}");
    let controller = control["message"]["controller"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(
        control["message"]["session"]["humanControl"], true,
        "{control}"
    );

    let resized = call(
        "terminal.resize",
        json!({
            "terminalId": id,
            "generation": descriptor["generation"],
            "version": control["message"]["session"]["version"],
            "clientSeq": 2,
            "controller": controller,
            "cols": 60,
            "rows": 20
        }),
    );
    assert_eq!(resized["type"], "reply", "{resized}");

    let during = call(
        "terminal.inspect",
        json!({"terminalId": id, "generation": descriptor["generation"]}),
    );
    assert_eq!(during["message"]["cols"], 60, "{during}");
    assert_eq!(during["message"]["rows"], 20, "{during}");

    let released = call(
        "terminal.control",
        json!({
            "terminalId": id,
            "generation": descriptor["generation"],
            "controller": controller
        }),
    );
    assert_eq!(released["type"], "reply", "{released}");
    assert_eq!(released["message"]["released"], true, "{released}");
    assert_eq!(released["message"]["session"]["cols"], 120, "{released}");
    assert_eq!(released["message"]["session"]["rows"], 36, "{released}");
    assert_eq!(
        released["message"]["session"]["humanControl"], false,
        "{released}"
    );
    assert!(
        released["message"]["session"]["version"].as_u64().unwrap()
            > resized["message"]["version"].as_u64().unwrap(),
        "{released}"
    );

    // Releasing control after a human resize restores pre-takeover dimensions (120x36).
    let after = call(
        "terminal.inspect",
        json!({"terminalId": id, "generation": descriptor["generation"]}),
    );
    assert_eq!(after["type"], "reply", "{after}");
    assert_eq!(after["message"]["cols"], 120, "{after}");
    assert_eq!(after["message"]["rows"], 36, "{after}");
    assert_eq!(
        after["message"]["session"]["humanControl"], false,
        "{after}"
    );

    let closed = fixture.tool("task_manage", json!({"command": "close", "task": id}));
    assert_eq!(closed["state"], "exited", "{closed}");
}

#[test]
fn pipe_tasks_expose_observe_and_kill_via_terminal_rpc_and_open_accepts_shell() {
    let instance = "terminal-pipe-and-shell";
    let fixture = WorkerFixture::start(instance);
    let call = |method: &str, message: Value| {
        fixture.env.rpc(
            instance,
            "terminal",
            &json!({
                "protocol": "rpc",
                "type": "request",
                "id": method,
                "method": method,
                "message": message
            }),
        )
    };

    let started = fixture.tool(
        "bash_run",
        json!({
            "command": "printf 'PIPE_READY\\n'; sleep 30",
            "pty": false,
            "waitMs": 20
        }),
    );
    let pipe_id = started["task"]["id"].as_str().unwrap().to_owned();

    let listed = call("terminal.list", json!({}));
    assert_eq!(listed["type"], "reply", "{listed}");
    let pipe_desc = listed["message"]
        .as_array()
        .unwrap()
        .iter()
        .find(|item| item["terminalId"] == pipe_id)
        .expect("pipe task should appear in terminal.list")
        .clone();
    assert_eq!(pipe_desc["pty"], false, "{pipe_desc}");
    assert_eq!(pipe_desc["cols"], 0, "{pipe_desc}");
    assert_eq!(pipe_desc["rows"], 0, "{pipe_desc}");

    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let attached = call(
            "terminal.attach",
            json!({
                "terminalId": pipe_id,
                "generation": pipe_desc["generation"],
                "fromSeq": 0,
                "restore": true
            }),
        );
        assert_eq!(attached["type"], "reply", "{attached}");
        assert!(attached["message"].get("snapshot").is_none(), "{attached}");
        let replay_text: String = attached["message"]["replay"]
            .as_array()
            .unwrap()
            .iter()
            .map(|frame| {
                let bytes = STANDARD
                    .decode(frame["dataBase64"].as_str().unwrap())
                    .unwrap();
                String::from_utf8_lossy(&bytes).into_owned()
            })
            .collect();
        if replay_text.contains("PIPE_READY") {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "pipe attach did not observe PIPE_READY: {attached}"
        );
        std::thread::sleep(Duration::from_millis(20));
    }

    let control_err = call(
        "terminal.control",
        json!({"terminalId": pipe_id, "generation": pipe_desc["generation"]}),
    );
    assert_eq!(control_err["type"], "error", "{control_err}");
    assert_eq!(
        control_err["error"]["code"], "process.notTerminal",
        "{control_err}"
    );

    let write_err = call(
        "terminal.write",
        json!({
            "terminalId": pipe_id,
            "generation": pipe_desc["generation"],
            "version": pipe_desc["version"],
            "clientSeq": 1,
            "data": STANDARD.encode("echo nope\n")
        }),
    );
    assert_eq!(write_err["type"], "error", "{write_err}");
    assert_eq!(
        write_err["error"]["code"], "process.notTerminal",
        "{write_err}"
    );

    let inspect_err = call(
        "terminal.inspect",
        json!({"terminalId": pipe_id, "generation": pipe_desc["generation"]}),
    );
    assert_eq!(inspect_err["type"], "error", "{inspect_err}");
    assert_eq!(
        inspect_err["error"]["code"], "process.notTerminal",
        "{inspect_err}"
    );

    let killed_pipe = call(
        "terminal.kill",
        json!({
            "terminalId": pipe_id,
            "generation": pipe_desc["generation"],
            "version": pipe_desc["version"],
            "clientSeq": 2
        }),
    );
    assert_eq!(killed_pipe["type"], "reply", "{killed_pipe}");
    let waited = fixture.wait_task(&pipe_id, Value::Null);
    assert_ne!(waited["task"]["status"], "running", "{waited}");

    let opened_shell = call(
        "terminal.open",
        json!({
            "cols": 80,
            "rows": 24,
            "cwd": "./",
            "workspace": fixture.env.protocol_workspace(),
            "shell": "/bin/sh",
            "command": "printf 'SHELL_OVERRIDE_OK\\n'"
        }),
    );
    assert_eq!(opened_shell["type"], "reply", "{opened_shell}");
    let shell_desc = &opened_shell["message"];
    assert_eq!(shell_desc["pty"], true, "{shell_desc}");
    let shell_id = shell_desc["terminalId"].as_str().unwrap();

    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let inspected = call(
            "terminal.inspect",
            json!({"terminalId": shell_id, "generation": shell_desc["generation"]}),
        );
        assert_eq!(inspected["type"], "reply", "{inspected}");
        if inspected["message"]["lines"]
            .as_array()
            .is_some_and(|lines| {
                lines.iter().any(|line| {
                    line.as_str()
                        .is_some_and(|s| s.contains("SHELL_OVERRIDE_OK"))
                })
            })
        {
            break;
        }
        assert!(
            Instant::now() < deadline,
            "shell override terminal did not output SHELL_OVERRIDE_OK: {inspected}"
        );
        std::thread::sleep(Duration::from_millis(25));
    }

    let killed_shell = call(
        "terminal.kill",
        json!({
            "terminalId": shell_id,
            "generation": shell_desc["generation"],
            "version": shell_desc["version"],
            "clientSeq": 3
        }),
    );
    assert_eq!(killed_shell["type"], "reply", "{killed_shell}");
}

#[test]
fn process_host_self_retires_when_socket_or_lock_is_deleted() {
    for delete_lock in [false, true] {
        let mut fixture = Fixture::start();
        let pid_file = fixture.env.workspace().join("child.pid");
        let _task_id = fixture.spawn(
            &format!("echo $$ > '{}' && sleep 60", pid_file.display()),
            false,
            None,
            false,
        );

        let deadline = Instant::now() + Duration::from_secs(5);
        let child_pid: i32 = loop {
            if let Ok(raw) = std::fs::read_to_string(&pid_file)
                && let Ok(pid) = raw.trim().parse::<i32>()
            {
                break pid;
            }
            assert!(
                Instant::now() < deadline,
                "managed child did not record pid"
            );
            std::thread::sleep(Duration::from_millis(20));
        };

        if delete_lock {
            let lock_file = fixture
                .env
                .instance_root(INSTANCE)
                .join("state")
                .join("process-host.lock");
            std::fs::remove_file(&lock_file).unwrap();
        } else {
            std::fs::remove_file(&fixture.socket).unwrap();
        }

        let status = support::wait_child(&mut fixture.child, Duration::from_secs(5))
            .expect("orphaned process host should self-retire and exit");
        assert!(status.success(), "expected clean exit, got {status:?}");

        let reap_deadline = Instant::now() + Duration::from_secs(5);
        loop {
            // SAFETY: kill(pid, 0) only probes process existence.
            let alive = unsafe { libc::kill(child_pid, 0) } == 0;
            if !alive {
                break;
            }
            assert!(
                Instant::now() < reap_deadline,
                "managed child pid {child_pid} survived orphaned process host exit"
            );
            std::thread::sleep(Duration::from_millis(20));
        }
    }
}

#[test]
fn process_kill_and_natural_exit_unbind_leased_terminals() {
    let fixture = Fixture::start();

    let spawned_kill = fixture.call(
        "process.v1.spawnLeasedTerminal",
        json!({
            "spawn": {
                "command": "",
                "interactive": true,
                "tty": true,
                "cols": 80,
                "rows": 24,
                "cwd": fixture.env.protocol_workspace(),
                "stdin": "sleep 60\r",
            },
            "lease": { "leaseId": "lease-kill", "ttlMs": 60_000, "owner": null },
        }),
    );
    let kill_id = spawned_kill["id"].as_str().unwrap().to_string();
    assert!(
        fixture.call(
            "process.v1.terminalLeaseUpdate",
            json!({
                "lease": { "leaseId": "lease-kill", "ttlMs": 60_000, "owner": null },
                "extend": false,
            }),
        )["remainingMs"]
            .is_u64()
    );
    fixture.call("process.v1.kill", json!({ "id": kill_id }));
    assert!(
        fixture.call(
            "process.v1.terminalLeaseUpdate",
            json!({
                "lease": { "leaseId": "lease-kill", "ttlMs": 60_000, "owner": null },
                "extend": false,
            }),
        )["remainingMs"]
            .is_null()
    );

    let spawned_exit = fixture.call(
        "process.v1.spawnLeasedTerminal",
        json!({
            "spawn": {
                "command": "",
                "interactive": true,
                "tty": true,
                "cols": 80,
                "rows": 24,
                "cwd": fixture.env.protocol_workspace(),
                "stdin": "exit 0\r",
            },
            "lease": { "leaseId": "lease-exit", "ttlMs": 60_000, "owner": null },
        }),
    );
    let exit_id = spawned_exit["id"].as_str().unwrap().to_string();
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let described = fixture.call("process.v1.describe", json!({ "id": exit_id }));
        if described["state"] != "running" {
            break;
        }
        assert!(Instant::now() < deadline, "leased terminal did not exit");
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(
        fixture.call(
            "process.v1.terminalLeaseUpdate",
            json!({
                "lease": { "leaseId": "lease-exit", "ttlMs": 60_000, "owner": null },
                "extend": false,
            }),
        )["remainingMs"]
            .is_null()
    );
}
