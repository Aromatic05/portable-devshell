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
        let child = env
            .std_command()
            .args(["_process-host", "--instance", INSTANCE])
            .stdout(Stdio::null())
            .spawn()
            .unwrap();
        let mut fixture = Self {
            child,
            socket: env.socket_file(INSTANCE).with_file_name("process.sock"),
            env,
            generation: String::new(),
        };
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if let Ok(resp) = request(&fixture.socket, "process.handshake", json!({}))
                && resp["ok"] == true
            {
                fixture.generation = resp["result"]["generation"].as_str().unwrap().to_owned();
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

    fn call_raw(&self, method: &str, mut input: Value) -> Value {
        if method != "process.handshake" && input.get("generation").is_none() {
            input["generation"] = json!(self.generation);
        }
        request(&self.socket, method, input).unwrap()
    }

    fn call(&self, method: &str, input: Value) -> Value {
        let result = self.call_raw(method, input);
        assert_eq!(result["ok"], true, "{result}");
        result["result"].clone()
    }

    fn call_err(&self, method: &str, input: Value, code: &str) {
        let reply = self.call_raw(method, input);
        assert_eq!(reply["ok"], false, "{method}: {reply}");
        assert_eq!(reply["error"]["code"], code, "{method}: {reply}");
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
            json!({ "id": id, "fromSeq": from_seq, "waitMs": wait_ms }),
        )
    }

    fn input(&self, id: &str, bytes: &[u8]) {
        self.call(
            "process.v1.input",
            json!({ "id": id, "dataBase64": STANDARD.encode(bytes) }),
        );
    }

    fn capture(&self, id: &str, channel: &str, limit: Value) -> Vec<u8> {
        let page = self.call(
            "process.v1.capture",
            json!({ "id": id, "channel": channel, "offset": 0, "limit": limit }),
        );
        STANDARD
            .decode(page["dataBase64"].as_str().unwrap())
            .unwrap()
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
        .is_ok_and(|r| r["ok"] == true);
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
        .filter(|f| f["channel"] == channel)
        .flat_map(|f| STANDARD.decode(f["dataBase64"].as_str().unwrap()).unwrap())
        .collect();
    String::from_utf8(bytes).unwrap()
}

fn wait_for_output(fixture: &Fixture, id: &str, channel: &str, marker: &str) {
    let deadline = Instant::now() + Duration::from_secs(5);
    let (mut cursor, mut received) = (0, String::new());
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

fn poll_inspect_contains(
    fixture: &WorkerFixture,
    id: &str,
    generation: &Value,
    needle: &str,
) -> Value {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let msg = fixture.terminal_ok(
            "terminal.inspect",
            json!({ "terminalId": id, "generation": generation }),
        );
        if msg["lines"].as_array().is_some_and(|lines| {
            lines
                .iter()
                .any(|l| l.as_str().is_some_and(|s| s.contains(needle)))
        }) {
            return msg;
        }
        assert!(
            Instant::now() < deadline,
            "terminal.inspect did not observe {needle}: {msg}"
        );
        std::thread::sleep(Duration::from_millis(25));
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
        fixture.call_err(
            "process.v1.spawn",
            json!({ "command": "true", "cwd": fixture.env.protocol_workspace(), "tty": true, (field): value }),
            "rpc.invalidParams",
        );
    }
    assert_eq!(fixture.call("process.v1.list", json!({})), json!([]));
}

#[test]
fn hosted_terminal_lease_rejects_another_owner_on_worker_join_and_kill() {
    let fixture = Fixture::start();
    let owner = json!(["peer", "terminal", "terminal", "grant"]);
    let created = fixture.call("process.v1.spawnLeasedTerminal", json!({
        "spawn": { "command": "", "interactive": true, "tty": true, "cwd": fixture.env.protocol_workspace() },
        "lease": { "leaseId": "owned", "ttlMs": 60_000, "owner": owner },
    }));
    fixture.env.json_command(&["start", "--instance", INSTANCE]);

    let tid = created["id"].as_str().unwrap();
    let version = created["terminal"]["version"].as_u64().unwrap();
    for (port, method, message) in [
        (
            "artifact",
            "artifact.receive.begin",
            json!({
                "workspace": fixture.env.protocol_workspace(), "targetPath": "./lease.bin",
                "operationLeaseId": "owned", "descriptor": {
                    "type": "file", "name": "lease.bin", "mediaType": "application/octet-stream",
                    "payloadBytes": 0, "payloadBlake3": blake3::hash(b"").to_hex().to_string(),
                },
            }),
        ),
        (
            "core",
            "worker.operationLease.revoke",
            json!({"leaseId": "owned"}),
        ),
        (
            "terminal",
            "terminal.operationLease.renew",
            json!({"leaseId": "owned", "ttlMs": 1}),
        ),
        (
            "terminal",
            "terminal.kill",
            json!({ "terminalId": tid, "generation": 1, "version": version, "clientSeq": 1, "owner": owner }),
        ),
        (
            "terminal",
            "terminal.attach",
            json!({ "terminalId": tid, "generation": 1, "fromSeq": 0, "restore": false }),
        ),
        (
            "terminal",
            "terminal.write",
            json!({ "terminalId": tid, "generation": 1, "version": version, "clientSeq": 1, "data": "aGVsbG8K" }),
        ),
        (
            "terminal",
            "terminal.resize",
            json!({ "terminalId": tid, "generation": 1, "version": version, "clientSeq": 1, "cols": 100, "rows": 30 }),
        ),
        (
            "terminal",
            "terminal.control",
            json!({ "terminalId": tid, "generation": 1, "controller": null }),
        ),
        (
            "terminal",
            "terminal.control",
            json!({ "terminalId": tid, "generation": 1, "controller": "ctrl-1", "renew": true }),
        ),
        (
            "terminal",
            "terminal.inspect",
            json!({ "terminalId": tid, "generation": 1 }),
        ),
        (
            "terminal",
            "terminal.directOffer",
            json!({ "terminalId": tid, "generation": 1, "sdp": "v=0\r\n" }),
        ),
        (
            "terminal",
            "terminal.directInvalidate",
            json!({ "terminalId": tid }),
        ),
    ] {
        let reply = fixture.env.rpc_req(INSTANCE, port, method, method, message);
        assert_eq!(
            reply["error"]["code"], "permission_denied",
            "{method}: {reply}"
        );
    }

    // Peer B (different host or credential) is rejected on Process Host terminal RPCs,
    // while Peer A from another source port succeeds across all terminal RPCs.
    let peer_a_other_port = json!(["peer", "core", "core", "grant"]);
    let peer_b = json!(["peer-b", "terminal", "terminal", "grant"]);
    let peer_a_wrong_cred = json!(["peer", "terminal", "terminal", "other-grant"]);
    for unauthorized in [&peer_b, &peer_a_wrong_cred] {
        for (method, params) in [
            (
                "process.v1.terminalAttach",
                json!({ "terminal": { "terminalId": tid, "generation": 1, "fromSeq": 0, "restore": false }, "owner": unauthorized }),
            ),
            (
                "process.v1.terminalWrite",
                json!({ "terminal": { "terminalId": tid, "generation": 1, "version": version, "clientSeq": 1, "data": "YQ==" }, "owner": unauthorized }),
            ),
            (
                "process.v1.terminalResize",
                json!({ "terminal": { "terminalId": tid, "generation": 1, "version": version, "clientSeq": 1, "cols": 90, "rows": 25 }, "owner": unauthorized }),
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
            fixture.call_err(method, params, "permission_denied");
        }
    }

    fixture.call(
        "process.v1.terminalAuthorize",
        json!({ "id": tid, "owner": peer_a_other_port }),
    );
    let attached = fixture.call("process.v1.terminalAttach", json!({
        "terminal": { "terminalId": tid, "generation": 1, "fromSeq": 0, "restore": false }, "owner": peer_a_other_port,
    }));
    assert_eq!(attached["session"]["terminalId"], tid);
    fixture.call(
        "process.v1.inspect",
        json!({ "id": tid, "owner": peer_a_other_port }),
    );
    let (sub_first, _sub_stream) = request_stream(
        &fixture.socket,
        "process.v1.subscribe",
        json!({ "generation": fixture.generation, "id": tid, "takeover": true, "remote": true, "owner": peer_a_other_port }),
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
    let next_version = fixture.call("process.v1.terminalResize", json!({
        "terminal": { "terminalId": tid, "generation": 1, "version": version, "clientSeq": 1, "controller": controller, "cols": 90, "rows": 25 },
        "owner": peer_a_other_port,
    }))["version"].as_u64().unwrap();
    fixture.call("process.v1.terminalWrite", json!({
        "terminal": { "terminalId": tid, "generation": 1, "version": next_version, "clientSeq": 2, "controller": controller, "data": "Cg==" },
        "owner": peer_a_other_port,
    }));
    fixture.call(
        "process.v1.releaseControl",
        json!({ "id": tid, "controller": controller, "owner": peer_a_other_port }),
    );

    fixture.env.stop(INSTANCE);
    assert_eq!(
        fixture.call("process.v1.describe", json!({"id": tid}))["state"],
        "running"
    );
}

#[test]
fn completed_tasks_remain_available_during_capture_and_durable_wait() {
    let fixture = Fixture::start();
    let (created, mut lease) = request_stream(
        &fixture.socket,
        "process.v1.spawn",
        json!({ "generation": fixture.generation, "retain": true, "command": "printf retained", "cwd": fixture.env.protocol_workspace() }),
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
    for _ in 0..63 {
        let id = fixture.spawn(":", false, None, false);
        finish(&fixture, &id);
    }
    for (id, expected) in [(held, "retained"), (waited.as_str(), "waited")] {
        assert_eq!(
            fixture.capture(id, "stdout", json!(32)),
            expected.as_bytes()
        );
    }
    assert_eq!(
        fixture.call(
            "process.v1.confirmWait",
            json!({"id": waited, "owner": "wait-call"})
        )["retained"],
        true
    );
    // Close the lease and wait for the Host to drop its reference before checking reclamation.
    lease.shutdown(std::net::Shutdown::Write).unwrap();
    assert_eq!(lease.read(&mut [0]).unwrap(), 0);
    let id = fixture.spawn(":", false, None, false);
    finish(&fixture, &id);
    fixture.call_err(
        "process.v1.describe",
        json!({"id": held}),
        "process.notFound",
    );
    fixture.call("process.v1.reconcileWait", json!({"owners": []}));
    let id = fixture.spawn(":", false, None, false);
    finish(&fixture, &id);
    fixture.call_err(
        "process.v1.describe",
        json!({"id": waited}),
        "process.notFound",
    );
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

    let stdout = fixture.capture(
        &id,
        "stdout",
        boundary["capture"]["stdout"]["storedBytes"].clone(),
    );
    fixture.input(&id, b"next\n");
    wait_for_output(&fixture, &id, "stdout", "new-out");
    wait_for_output(&fixture, &id, "stderr", "new-err");
    let stderr = fixture.capture(
        &id,
        "stderr",
        boundary["capture"]["stderr"]["storedBytes"].clone(),
    );
    assert_eq!(
        (stdout.as_slice(), stderr.as_slice()),
        (b"old-out".as_slice(), b"old-err".as_slice())
    );

    let next = fixture.read(&id, seq, 0);
    assert_eq!(
        (output(&next, "stdout"), output(&next, "stderr")),
        ("new-out".into(), "new-err".into())
    );
    assert_eq!(
        (
            &next["process"]["capture"]["stdout"]["storedBytes"],
            &next["process"]["capture"]["stderr"]["storedBytes"]
        ),
        (&json!(14), &json!(14))
    );
    let quiet = fixture.read(&id, next["latestSeq"].as_u64().unwrap(), 0);
    assert_eq!(
        (&quiet["process"]["state"], &quiet["frames"]),
        (&json!("running"), &json!([]))
    );
}

#[test]
fn independent_host_owns_pipe_and_pty_across_request_disconnects() {
    let fixture = Fixture::start();
    assert_eq!(
        fixture.call("process.handshake", json!({}))["pid"]
            .as_u64()
            .unwrap(),
        u64::from(fixture.child.id())
    );

    let pipe = fixture.spawn(
        "printf 'ready\\n'; IFS= read -r value; printf 'out:%s\\n' \"$value\"; printf 'error\\n' >&2; exit 7",
        false, None, true,
    );
    wait_for_output(&fixture, &pipe, "stdout", "ready");
    fixture.input(&pipe, b"hello\n");
    let finished = finish(&fixture, &pipe);
    assert_eq!(
        (
            &finished["process"]["state"],
            &finished["process"]["exit"]["exitCode"]
        ),
        (&json!("exited"), &json!(7))
    );
    assert_eq!(
        (output(&finished, "stdout"), output(&finished, "stderr")),
        ("ready\nout:hello\n".into(), "error\n".into())
    );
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
    assert_eq!(
        (&resized["cols"], &resized["rows"]),
        (&json!(100), &json!(40))
    );
    fixture.input(&pty, b"world\n");
    let finished = finish(&fixture, &pty);
    assert_eq!(
        (
            &finished["process"]["state"],
            &finished["process"]["exit"]["exitCode"]
        ),
        (&json!("exited"), &json!(9))
    );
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
    assert_eq!(finish(&fixture, &running)["process"]["exit"]["signal"], 9);
    let _ = fixture.spawn("sleep 30", true, None, true);
    fixture.call("process.v1.retire", json!({}));
}

#[test]
fn worker_restart_preserves_process_host_and_retirement_releases_it() {
    let fixture = Fixture::start();
    let before = fixture.call("process.handshake", json!({}));
    assert_eq!(
        (&before["instance"], &before["version"]),
        (&json!(INSTANCE), &json!(2))
    );
    let task = fixture.spawn(
        "printf 'ready\\n'; IFS= read -r value; printf 'received:%s\\n' \"$value\"",
        false,
        None,
        true,
    );
    wait_for_output(&fixture, &task, "stdout", "ready");
    assert!(
        fixture
            .env
            .json_command(&["terminal", "list"])
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["id"] == task)
    );
    assert_eq!(
        fixture.env.json_command(&["start", "--instance", INSTANCE])["started"],
        true
    );
    assert_eq!(
        fixture.env.json_command(&["stop", "--instance", INSTANCE])["stopped"],
        true
    );
    assert_eq!(
        fixture.env.json_command(&["start", "--instance", INSTANCE])["started"],
        true
    );
    assert_eq!(fixture.call("process.handshake", json!({})), before);
    assert_eq!(fixture.read(&task, 0, 0)["process"]["state"], "running");
    fixture.call_err(
        "process.v1.kill",
        json!({"id": task, "generation": "previous-generation"}),
        "process.staleGeneration",
    );
    fixture.input(&task, b"reconnected\n");
    assert!(output(&finish(&fixture, &task), "stdout").contains("received:reconnected"));
    let _running = fixture.spawn("sleep 30", true, None, true);
    fixture.env.stop(INSTANCE);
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
            match value {
                Some(v) => {
                    environment.insert(key.to_owned(), v.to_owned());
                }
                None => {
                    environment.remove(key);
                }
            }
        }
        let environment: Vec<_> = environment
            .into_iter()
            .map(|(k, v)| {
                let mut bytes = k.as_bytes().to_vec();
                bytes.push(b'=');
                bytes.extend_from_slice(v.as_bytes());
                CString::new(bytes).unwrap()
            })
            .collect();
        let argv: Vec<_> = args
            .iter()
            .map(|a| a.as_ptr())
            .chain(std::iter::once(std::ptr::null()))
            .collect();
        let envp: Vec<_> = environment
            .iter()
            .map(|v| v.as_ptr())
            .chain(std::iter::once(std::ptr::null()))
            .collect();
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
                .any(|b| b == marker.as_bytes())
            {
                return;
            }
            match self.master.as_mut().unwrap().read(&mut buffer) {
                Ok(n) if n != 0 => self.received.extend_from_slice(&buffer[..n]),
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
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
            match self.master.as_mut().unwrap().read(&mut buffer) {
                Ok(n) => self.received.extend_from_slice(&buffer[..n]),
                Err(e)
                    if matches!(
                        e.kind(),
                        std::io::ErrorKind::WouldBlock | std::io::ErrorKind::Interrupted
                    ) || e.raw_os_error() == Some(nix::libc::EIO) => {}
                Err(e) => panic!("read while detaching: {e}"),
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
    assert_eq!(
        (&started["termination"], &started["task"]["pty"]),
        (&json!("running"), &json!(true))
    );
    let task = started["task"]["id"].as_str().unwrap().to_owned();
    assert!(
        fixture
            .env
            .json_command(&["terminal", "list"])
            .as_array()
            .unwrap()
            .iter()
            .any(|i| i["id"] == task && i["instance"] == INSTANCE)
    );

    let mut attach = LocalAttach::start(&fixture.env, &task);
    attach.expect("attach-ready");
    let rejected = fixture.tool_raw("task_input", json!({"task": task, "input": "unwanted\n"}));
    assert_eq!(rejected["type"], "error", "{rejected}");
    assert!(
        rejected["error"]["message"]
            .as_str()
            .unwrap()
            .contains("controlled by another participant")
    );
    assert_eq!(
        fixture.tool("task_input", json!({"task": task, "waitMs": 0}))["task"]["humanControl"],
        true
    );

    attach.input(b"operator\n");
    attach.expect("human:operator");
    attach.expect("\x1b]2;raw-title\x07");
    attach.detach();

    let inspected = fixture.tool("task_inspect", json!({"task": task}));
    assert_eq!(
        (
            &inspected["task"],
            &inspected["state"],
            &inspected["humanControl"]
        ),
        (&json!(task), &json!("running"), &json!(false))
    );
    assert!(
        inspected.get("formatted").is_none() && inspected.get("restore").is_none(),
        "{inspected}"
    );
    assert!(
        inspected["text"]
            .as_str()
            .unwrap()
            .contains("human:operator")
    );

    fixture.tool("task_input", json!({"task": task, "input": "agent\n"}));
    let finished = fixture.wait_task(&task, Value::Null);
    assert_eq!(finished["exitCode"], 0);
    let out = finished["stdout"].as_str().unwrap();
    assert!(out.contains("human:operator") && out.contains("model:agent"));
}

#[test]
fn hosted_pipe_wait_deadline_and_retained_output() {
    let fixture = WorkerFixture::start(INSTANCE);
    let task = fixture.tool("bash_run", json!({
        "command": "while [ ! -f pipe-release ]; do sleep 0.05; done; printf 'out:pipe\\n'; printf 'error\\n' >&2; exit 7",
        "waitMs": 0,
    }));
    assert_eq!(
        (&task["termination"], &task["task"]["pty"]),
        (&json!("running"), &json!(false))
    );
    let id = task["task"]["id"].as_str().unwrap();
    let err = fixture.tool_err(
        "task_input",
        json!({"task": id, "input": "pipe\n"}),
        "process.stdinClosed",
    );
    assert_eq!(
        err["message"],
        "stdin is closed for non-PTY tasks; use task_manage(command=\"close\", task=...) to stop a running task, or rerun bash_run with pty=true for interactive input"
    );
    fixture.env.write("pipe-release", b"");
    let result = fixture.wait_task(id, task["cursor"].clone());
    assert_eq!(
        (&result["exitCode"], &result["stdout"], &result["stderr"]),
        (&json!(7), &json!("out:pipe\n"), &json!("error\n"))
    );

    let large = fixture.tool(
        "bash_run",
        json!({ "command": "head -c 6291456 /dev/zero | tr '\\000' x", "waitMs": 10000 }),
    );
    assert_eq!(
        (
            &large["exitCode"],
            &large["stdoutBytes"],
            &large["stdoutTruncated"],
            &large["stdoutArtifact"]["storedBytes"]
        ),
        (&json!(0), &json!(6291456), &json!(true), &json!(6291456))
    );
}

#[test]
fn remote_terminal_rpc_controls_the_model_pty_and_releases_it() {
    let fixture = WorkerFixture::start(INSTANCE);
    let started = fixture.tool("bash_run", json!({
        "command": "stty -echo; printf 'ready\\n'; IFS= read -r human; printf 'remote:%s\\n' \"$human\"; IFS= read -r model; printf 'model:%s\\n' \"$model\"",
        "pty": true, "waitMs": 20,
    }));
    let id = started["task"]["id"].as_str().unwrap();
    let listed = fixture.terminal_ok("terminal.list", json!({}));
    let descriptor = listed
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["terminalId"] == id)
        .unwrap();
    let taken = fixture.terminal_ok(
        "terminal.control",
        json!({"terminalId": id, "generation": descriptor["generation"]}),
    );
    let token = taken["controller"].as_str().unwrap();

    assert_eq!(
        fixture.tool_raw("task_input", json!({"task": id, "input": "unwanted\n"}))["type"],
        "error"
    );
    assert_eq!(
        fixture.tool("task_input", json!({"task": id, "waitMs": 0}))["task"]["humanControl"],
        true
    );

    let resized = fixture.terminal_ok("terminal.resize", json!({
        "terminalId": id, "generation": descriptor["generation"], "version": taken["session"]["version"],
        "clientSeq": 1, "controller": token, "cols": 101, "rows": 31,
    }));
    fixture.terminal_ok(
        "terminal.write",
        json!({
            "terminalId": id, "generation": descriptor["generation"], "version": resized["version"],
            "clientSeq": 2, "controller": token, "data": STANDARD.encode("operator\n"),
        }),
    );
    fixture.terminal_ok(
        "terminal.control",
        json!({"terminalId": id, "generation": descriptor["generation"], "controller": token}),
    );
    fixture.tool("task_input", json!({"task": id, "input": "agent\n"}));
    let result = fixture.wait_task(id, Value::Null);
    assert_eq!(result["exitCode"], 0, "{result}");
    let out = result["stdout"].as_str().unwrap();
    assert!(out.contains("remote:operator") && out.contains("model:agent"));
}

#[test]
fn persistent_terminal_auto_respawns_after_exit_and_closes_cleanly() {
    let fixture = WorkerFixture::start("process-persistent");
    let created = fixture.tool("task_manage", json!({
        "command": "create", "name": "dev-shell", "cwd": "./", "shell": "/bin/sh", "cols": 90, "rows": 30
    }));
    assert!(
        created["cursor"]
            .as_str()
            .is_some_and(|c| c.starts_with("tc3_")),
        "{created}"
    );
    let summary = &created["task"];
    assert_eq!(
        (
            &summary["kind"],
            &summary["persistent"],
            &summary["pty"],
            &summary["state"],
            &summary["name"],
            &summary["command"]
        ),
        (
            &json!("terminal"),
            &json!(true),
            &json!(true),
            &json!("running"),
            &json!("dev-shell"),
            &json!("/bin/sh")
        )
    );
    assert!(
        summary["cwd"].as_str().is_some() && summary["createdAtMs"].as_u64().unwrap_or(0) > 0,
        "{created}"
    );
    let id = summary["id"].as_str().unwrap().to_owned();

    let job_id = fixture.tool("bash_run", json!({"command": "printf listed-job"}))["task"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let listed = fixture.tool("task_manage", json!({"command": "list"}));
    let tasks = listed["tasks"].as_array().unwrap();
    let term_entry = tasks
        .iter()
        .find(|e| e["id"] == id)
        .expect("terminal in list");
    assert_eq!(
        (
            &term_entry["kind"],
            &term_entry["persistent"],
            &term_entry["name"],
            &term_entry["command"]
        ),
        (
            &json!("terminal"),
            &json!(true),
            &json!("dev-shell"),
            &json!("/bin/sh")
        )
    );
    assert!(term_entry["cwd"].as_str().is_some());
    let job_entry = tasks
        .iter()
        .find(|e| e["id"] == job_id)
        .expect("task in list");
    assert_eq!(
        (
            &job_entry["kind"],
            &job_entry["persistent"],
            &job_entry["command"]
        ),
        (&json!("task"), &json!(false), &json!("printf listed-job"))
    );
    assert!(job_entry["cwd"].as_str().is_some());

    let extract_pid = |text: &str, marker: &str| -> Option<String> {
        text.split(marker).skip(1).find_map(|rest| {
            let digits: String = rest.chars().take_while(|c| c.is_ascii_digit()).collect();
            (!digits.is_empty()).then_some(digits)
        })
    };
    let first = fixture.tool(
        "task_input",
        json!({ "task": id, "input": "printf '\\nFIRST-PID:%s\\n' \"$$\"\n", "waitMs": 5000 }),
    );
    assert_eq!(first["termination"], "running", "{first}");
    assert!(first["task"].get("alternateScreen").is_none(), "{first}");
    let first_pid = extract_pid(first["stdout"].as_str().unwrap(), "FIRST-PID:")
        .unwrap_or_else(|| panic!("missing FIRST-PID in {first}"));
    let mut cursor = first["cursor"].as_str().unwrap().to_owned();
    assert!(cursor.starts_with("tc3_"), "{cursor}");

    let mut alt_reply = fixture.tool("task_input", json!({ "task": id, "input": "printf '\\033[?1049hALT-ACTIVE\\n'\n", "cursor": cursor, "waitMs": 2000 }));
    cursor = alt_reply["cursor"].as_str().unwrap().to_owned();
    let alt_deadline = Instant::now() + Duration::from_secs(5);
    while !alt_reply["stdout"].as_str().unwrap().contains("ALT-ACTIVE") {
        assert!(
            Instant::now() < alt_deadline,
            "did not observe ALT-ACTIVE: {alt_reply}"
        );
        alt_reply = fixture.tool(
            "task_input",
            json!({"task": id, "cursor": cursor, "waitMs": 500}),
        );
        cursor = alt_reply["cursor"].as_str().unwrap().to_owned();
    }
    assert_eq!(alt_reply["task"]["alternateScreen"], true, "{alt_reply}");

    let after_exit = fixture.tool("task_input", json!({ "task": id, "input": "printf '\\033[?1049h'; exit\n", "cursor": cursor, "waitMs": 1500 }));
    assert_eq!(after_exit["termination"], "running", "{after_exit}");
    cursor = after_exit["cursor"].as_str().unwrap().to_owned();
    let mut respawn_output = after_exit["stdout"].as_str().unwrap().to_owned();

    let deadline = Instant::now() + Duration::from_secs(5);
    let second_pid = loop {
        let reply = fixture.tool_raw("task_input", json!({ "task": id, "input": "printf '\\nSECOND-PID:%s\\n' \"$$\"\n", "cursor": cursor, "waitMs": 2000 }));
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
        "expected respawn reset banner: {respawn_output:?}"
    );

    let inspected = fixture.tool("task_inspect", json!({"task": id}));
    assert_eq!(
        (
            &inspected["task"],
            &inspected["state"],
            &inspected["cols"],
            &inspected["rows"],
            &inspected["alternateScreen"]
        ),
        (
            &json!(id),
            &json!("running"),
            &json!(90),
            &json!(30),
            &json!(false)
        )
    );
    assert!(
        inspected.get("formatted").is_none() && inspected.get("restore").is_none(),
        "{inspected}"
    );
    assert!(
        inspected["text"]
            .as_str()
            .unwrap()
            .contains(&format!("SECOND-PID:{second_pid}")),
        "{inspected}"
    );

    fixture.tool_err(
        "task_input",
        json!({ "task": id, "untilExit": true, "waitMs": 500 }),
        "tool.invalidArguments",
    );

    let tail_only = fixture.tool(
        "task_input",
        json!({ "task": id, "input": "printf '\\nTAIL-ONLY-MARKER\\n'\n", "waitMs": 2000 }),
    );
    assert_eq!(tail_only["termination"], "running", "{tail_only}");
    let tail_stdout = tail_only["stdout"].as_str().unwrap();
    assert!(
        tail_stdout.contains("TAIL-ONLY-MARKER")
            && !tail_stdout.contains(&format!("FIRST-PID:{first_pid}")),
        "{tail_only}"
    );
    cursor = tail_only["cursor"].as_str().unwrap().to_owned();

    let closed = fixture.tool("task_manage", json!({"command": "close", "task": id}));
    assert_eq!(
        (
            &closed["taskId"],
            &closed["killRequested"],
            &closed["state"]
        ),
        (&json!(id), &json!(true), &json!("exited"))
    );
    assert_ne!(
        fixture.tool(
            "task_input",
            json!({ "task": id, "cursor": cursor, "waitMs": 1000 })
        )["termination"],
        "running"
    );
}

#[test]
fn persistent_terminal_rejects_stale_cursor_after_shell_respawn() {
    let fixture = WorkerFixture::start("process-stale-shell-cursor");
    let created = fixture.tool(
        "task_manage",
        json!({ "command": "create", "name": "cursor-shell", "cwd": "./", "shell": "/bin/sh" }),
    );
    let id = created["task"]["id"].as_str().unwrap().to_owned();
    let stale_cursor = created["cursor"].as_str().unwrap().to_owned();
    assert!(stale_cursor.starts_with("tc3_"), "{created}");

    let first = fixture.tool(
        "task_input",
        json!({ "task": id, "input": "printf '\\033[?1049h'; exit\n", "waitMs": 1500 }),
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
        let mut req = json!({ "task": id, "cursor": stale_cursor, "waitMs": 0 });
        if let Some(input) = input {
            req["input"] = json!(input);
        }
        let err = fixture.tool_err("task_input", req, "process.staleCursor");
        assert_eq!(
            err["message"],
            "task cursor belongs to a previous shell instance; omit cursor to read from the current shell instance"
        );
    }

    let fresh = fixture.tool(
        "task_input",
        json!({ "task": id, "input": "printf 'AFTER-RESPAWN-OK\\n'\n", "waitMs": 2000 }),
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
    let started = fixture.tool("bash_run", json!({
        "command": r"printf 'out\344'; printf 'err\360\237' >&2; while [ ! -f release-utf8 ]; do sleep 0.02; done; printf '\270\255'; printf '\232\200' >&2",
        "waitMs": 500,
    }));
    let id = started["task"]["id"].as_str().unwrap();
    fixture.env.write("release-utf8", b"");
    let rest = fixture.wait_task(id, started["cursor"].clone());
    assert_eq!(
        (&started["stdout"], &started["stderr"]),
        (&json!("out"), &json!("err"))
    );
    assert_eq!(
        (&rest["stdout"], &rest["stderr"], &rest["exitCode"]),
        (&json!("中"), &json!("🚀"), &json!(0))
    );
}

#[test]
fn task_input_opaque_cursor_and_manage_validation() {
    let fixture = WorkerFixture::start("process-cursor-validation");
    let started = fixture.tool(
        "bash_run",
        json!({ "command": "printf 'line-1\\n'; sleep 0.15; printf 'line-2\\n'", "waitMs": 0 }),
    );
    let id = started["task"]["id"].as_str().unwrap().to_owned();
    let cursor1 = started["cursor"].as_str().unwrap().to_owned();
    assert!(cursor1.starts_with("tc3_"), "{started}");

    let err = fixture.tool_err(
        "task_input",
        json!({"task": id, "cursor": "not-a-cursor", "waitMs": 100}),
        "tool.invalidArguments",
    );
    assert_eq!(err["message"], "invalid task cursor");

    let mut combined = started["stdout"].as_str().unwrap().to_owned();
    let rest = fixture.tool(
        "task_input",
        json!({ "task": id, "cursor": cursor1, "waitMs": 5000, "untilExit": true }),
    );
    assert_eq!(
        (&rest["termination"], &rest["untilExit"]),
        (&json!("exited"), &json!(true))
    );
    combined.push_str(rest["stdout"].as_str().unwrap());
    assert_eq!(combined, "line-1\nline-2\n");

    let other = fixture.tool(
        "bash_run",
        json!({"command": "printf 12345678901234567890"}),
    );
    let err = fixture.tool_err(
        "task_input",
        json!({"task": other["task"]["id"], "cursor": rest["cursor"], "waitMs": 0}),
        "tool.invalidArguments",
    );
    assert_eq!(err["message"], "task cursor does not belong to task");

    for invalid in [
        json!({"command": "close"}),
        json!({"command": "close", "task": "   "}),
        json!({"command": "create", "name": "-invalid-start"}),
        json!({"command": "create", "workdir": "./"}),
        json!({"command": "unknown"}),
    ] {
        assert_eq!(
            fixture.tool_raw("task_manage", invalid.clone())["type"],
            "error",
            "{invalid}"
        );
    }

    assert!(
        fixture.tool(
            "task_manage",
            json!({"command": "list", "task": id, "name": "ignored", "cwd": "ignored"})
        )["tasks"]
            .is_array()
    );
    let created = fixture.tool("task_manage", json!({ "command": "create", "task": id, "name": "lenient-create", "cwd": "./", "shell": "/bin/sh", "cols": 80, "rows": 24 }));
    let tid = created["task"]["id"].as_str().unwrap();
    let closed = fixture.tool("task_manage", json!({ "command": "close", "task": tid, "name": "ignored", "cwd": "ignored", "shell": "/bin/sh", "cols": 80, "rows": 24 }));
    assert_eq!(closed["taskId"], tid, "{closed}");
}

#[test]
fn persistent_terminal_rapid_exit_breaks_respawn_loop() {
    let fixture = WorkerFixture::start("process-respawn-circuit");
    let false_bin = if cfg!(target_os = "macos") {
        "/usr/bin/false"
    } else {
        "/bin/false"
    };
    let id = fixture.tool(
        "task_manage",
        json!({ "command": "create", "name": "broken-shell", "cwd": "./", "shell": false_bin }),
    )["task"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let deadline = Instant::now() + Duration::from_secs(6);
    loop {
        let listed = fixture.tool("task_manage", json!({"command": "list"}));
        let entry = listed["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["id"] == id)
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
        let err = fixture.tool_err("task_input", input, "process.taskFailed");
        assert_eq!(
            err["message"],
            "persistent terminal shell exited repeatedly"
        );
    }
    assert_eq!(
        fixture.tool("bash_run", json!({"command": "printf healthy"}))["stdout"],
        "healthy"
    );
}

#[test]
fn task_input_without_cursor_reports_timeout_when_no_new_output_follows_input() {
    let fixture = WorkerFixture::start("process-input-timeout-reason");
    let started = fixture.tool("bash_run", json!({
        "command": "stty -echo; printf 'READY\\n'; IFS= read -r line; printf 'GOT:%s\\n' \"$line\"",
        "pty": true, "waitMs": 300
    }));
    let id = started["task"]["id"].as_str().unwrap().to_owned();
    assert_eq!(started["termination"], "running", "{started}");
    assert!(
        started["stdout"].as_str().unwrap().contains("READY"),
        "{started}"
    );

    let no_response = fixture.tool(
        "task_input",
        json!({ "task": id, "input": "a", "waitMs": 200 }),
    );
    assert_eq!(
        (&no_response["termination"], &no_response["waitReason"]),
        (&json!("running"), &json!("timeout"))
    );

    let done = fixture.tool("task_input", json!({ "task": id, "input": "bc\n", "cursor": no_response["cursor"], "waitMs": 3000, "untilExit": true }));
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
        json!({ "command": "printf 'PTY-DONE\\n'", "pty": true, "waitMs": 5000 }),
    );
    assert_eq!(finished["termination"], "exited", "{finished}");
    let id = finished["task"]["id"].as_str().unwrap();

    let err = fixture.tool_err(
        "task_input",
        json!({ "task": id, "input": "hello\n", "waitMs": 0 }),
        "process.exited",
    );
    assert_eq!(
        err["message"],
        "process has already exited; omit input to read retained output"
    );
    let read_back = fixture.tool("task_input", json!({ "task": id, "waitMs": 0 }));
    assert_eq!(read_back["termination"], "exited", "{read_back}");
    assert!(
        read_back["stdout"].as_str().unwrap().contains("PTY-DONE"),
        "{read_back}"
    );
}

#[test]
fn task_input_settle_cap_returns_promptly_under_continuous_output() {
    let fixture = WorkerFixture::start("process-settle-cap");
    let started = fixture.tool("bash_run", json!({
        "command": "stty -echo; printf 'READY\\n'; IFS= read -r _; while true; do printf 'tick\\n'; sleep 0.03; done",
        "pty": true, "waitMs": 500
    }));
    assert_eq!(started["termination"], "running", "{started}");
    let id = started["task"]["id"].as_str().unwrap();

    let begin = Instant::now();
    let reply = fixture.tool(
        "task_input",
        json!({ "task": id, "input": "go\n", "waitMs": 5000 }),
    );
    let elapsed = begin.elapsed();
    assert_eq!(
        (&reply["termination"], &reply["waitReason"]),
        (&json!("running"), &json!("output"))
    );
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
            "pty": true, "waitMs": 500
        }),
    );
    assert_eq!(started["termination"], "running", "{started}");
    let id = started["task"]["id"].as_str().unwrap().to_owned();

    let delayed = fixture.tool(
        "task_input",
        json!({ "task": id, "input": "sleep 0.35; printf 'DELAYED-OUT\\n'\n", "waitMs": 2500 }),
    );
    assert_eq!(
        (&delayed["termination"], &delayed["waitReason"]),
        (&json!("running"), &json!("output"))
    );
    assert!(
        delayed["stdout"].as_str().unwrap().contains("DELAYED-OUT"),
        "{delayed}"
    );

    let begin = Instant::now();
    let silent = fixture.tool(
        "task_input",
        json!({ "task": id, "cursor": delayed["cursor"], "input": "sleep 5\n", "waitMs": 500 }),
    );
    let elapsed = begin.elapsed();
    assert_eq!(
        (&silent["termination"], &silent["waitReason"]),
        (&json!("running"), &json!("timeout"))
    );
    assert!(
        elapsed >= Duration::from_millis(450),
        "echo-only output should wait until waitMs expires (elapsed: {elapsed:?}, reply: {silent})"
    );
}

#[test]
fn task_input_supports_tmux_send_keys_literal_mode_and_empty_array_poll() {
    let fixture = WorkerFixture::start("process-tmux-send-keys");

    for (count, input, literal, expected_hex) in [
        (
            17,
            json!([
                "A", "Enter", "C-c", "C-d", "Escape", "Up", "S-Tab", "C-Left"
            ]),
            false,
            vec![
                "41", "0d", "03", "04", "1b", "1b", "5b", "41", "1b", "5b", "5a", "1b", "5b", "31",
                "3b", "35", "44",
            ],
        ),
        (
            10,
            json!(["Enter", "C-c", "Up"]),
            true,
            vec!["45", "6e", "74", "65", "72", "43", "2d", "63", "55", "70"],
        ),
    ] {
        let pty = fixture.tool("bash_run", json!({
            "command": format!("stty raw -echo; printf 'READY\\n'; dd bs=1 count={count} 2>/dev/null | od -An -tx1 -v"),
            "pty": true, "waitMs": 500
        }));
        assert_eq!(pty["termination"], "running", "{pty}");
        let mut req =
            json!({ "task": pty["task"]["id"], "input": input, "untilExit": true, "waitMs": 5000 });
        if literal {
            req["literal"] = json!(true);
        }
        let out = fixture.tool("task_input", req);
        assert_eq!(out["termination"], "exited", "{out}");
        let hex: Vec<&str> = out["stdout"].as_str().unwrap().split_whitespace().collect();
        assert_eq!(hex, expected_hex, "unexpected raw PTY bytes: {out}");
    }

    let shell = fixture.tool(
        "bash_run",
        json!({
            "command": "printf 'SH-READY\\n'; while IFS= read -r cmd; do sh -c \"$cmd\"; done",
            "pty": true, "waitMs": 500
        }),
    );
    assert_eq!(shell["termination"], "running", "{shell}");
    let shell_id = shell["task"]["id"].as_str().unwrap().to_owned();
    let delayed = fixture.tool("task_input", json!({ "task": shell_id, "input": ["sleep 0.35; printf 'TMUX-DELAYED\\n'", "Enter"], "waitMs": 2500 }));
    assert_eq!(delayed["waitReason"], "output", "{delayed}");
    assert!(
        delayed["stdout"].as_str().unwrap().contains("TMUX-DELAYED"),
        "{delayed}"
    );

    let pipe = fixture.tool(
        "bash_run",
        json!({ "command": "printf 'PIPE-POLL\\n'; sleep 2", "waitMs": 200 }),
    );
    assert_eq!(pipe["termination"], "running", "{pipe}");
    let pipe_id = pipe["task"]["id"].as_str().unwrap().to_owned();
    let polled = fixture.tool(
        "task_input",
        json!({ "task": pipe_id, "input": [], "waitMs": 0 }),
    );
    assert_eq!(polled["termination"], "running", "{polled}");
    assert!(
        polled["stdout"].as_str().unwrap().contains("PIPE-POLL"),
        "{polled}"
    );

    fixture.tool("task_manage", json!({"command": "close", "task": shell_id}));
    fixture.tool("task_manage", json!({"command": "close", "task": pipe_id}));
}

#[test]
fn persistent_terminal_closes_promptly_during_respawn_backoff() {
    let fixture = WorkerFixture::start("process-close-during-backoff");
    let false_bin = if cfg!(target_os = "macos") {
        "/usr/bin/false"
    } else {
        "/bin/false"
    };
    let id = fixture.tool(
        "task_manage",
        json!({ "command": "create", "name": "backoff-shell", "cwd": "./", "shell": false_bin }),
    )["task"]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    std::thread::sleep(Duration::from_millis(120));

    let begin = Instant::now();
    let closed = fixture.tool("task_manage", json!({"command": "close", "task": id}));
    let elapsed = begin.elapsed();
    assert_eq!(
        (
            &closed["taskId"],
            &closed["killRequested"],
            &closed["state"]
        ),
        (&json!(id), &json!(true), &json!("exited"))
    );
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
    assert_eq!(
        (
            &created["instance"],
            &created["name"],
            &created["persistent"],
            &created["state"]
        ),
        (
            &json!(instance),
            &json!("human-dev"),
            &json!(true),
            &json!("running")
        )
    );

    let listed = fixture.tool("task_manage", json!({"command": "list"}));
    assert!(
        listed["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["id"] == id && e["name"] == "human-dev"),
        "{listed}"
    );
    let reply = fixture.tool(
        "task_input",
        json!({ "task": id, "input": "printf 'MODEL_ADOPTED_OK\\n'\r", "waitMs": 5000 }),
    );
    assert!(
        reply["stdout"]
            .as_str()
            .unwrap()
            .contains("MODEL_ADOPTED_OK"),
        "{reply}"
    );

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

    let table_output = fixture
        .env
        .std_command()
        .args(["terminal", "list", "--table"])
        .output()
        .unwrap();
    assert!(table_output.status.success());
    let table_text = String::from_utf8_lossy(&table_output.stdout);
    assert!(
        table_text.contains("human-dev") && table_text.contains("terminal"),
        "{table_text}"
    );

    let closed = fixture
        .env
        .json_command(&["terminal", "close", "human-dev"]);
    assert_eq!(
        (
            &closed["taskId"],
            &closed["killRequested"],
            &closed["state"]
        ),
        (&json!(id), &json!(true), &json!("exited"))
    );
}

#[test]
fn native_attach_supports_live_takeover_toggle_and_name_lookup() {
    let fixture = WorkerFixture::start("process-live-toggle");
    let id = fixture.tool(
        "task_manage",
        json!({ "command": "create", "name": "live-toggle", "cwd": "./" }),
    )["task"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    let mut attach = LocalAttach::start(&fixture.env, "live-toggle");
    attach.input(b"printf 'HUMAN_INIT_OK\\n'\r");
    attach.expect("HUMAN_INIT_OK");
    fixture.tool_err(
        "task_input",
        json!({"task": id, "input": "printf 'BLOCKED\\n'\r"}),
        "process.controlOwned",
    );

    attach.input(&[0x1d, b't']);
    attach.expect("[OBSERVE]");
    let model_reply = fixture.tool(
        "task_input",
        json!({ "task": id, "input": "printf 'MODEL_WHILE_OBSERVING\\n'\r", "waitMs": 5000 }),
    );
    assert!(
        model_reply["stdout"]
            .as_str()
            .unwrap()
            .contains("MODEL_WHILE_OBSERVING"),
        "{model_reply}"
    );
    attach.expect("MODEL_WHILE_OBSERVING");

    attach.received.clear();
    attach.input(&[0x1d, b't']);
    attach.expect("[CONTROL]");
    fixture.tool_err(
        "task_input",
        json!({"task": id, "input": "printf 'BLOCKED_AGAIN\\n'\r"}),
        "process.controlOwned",
    );

    attach.input(&[0x1d, b'd']);
    attach.wait_detached();
    assert_eq!(
        fixture.tool("task_manage", json!({"command": "close", "task": id}))["state"],
        "exited"
    );
}

#[test]
fn terminal_descriptor_metadata_inspect_and_release_restores_pre_takeover_size() {
    let fixture = WorkerFixture::start("terminal-meta-resize-restore");
    let desc = fixture.terminal_ok(
        "terminal.open",
        json!({
            "cols": 120, "rows": 36, "cwd": "./", "workspace": fixture.env.protocol_workspace(),
            "name": "human-shell", "persistent": true
        }),
    );
    let id = desc["terminalId"].as_str().unwrap().to_owned();
    assert_eq!(
        (
            &desc["name"],
            &desc["persistent"],
            &desc["humanControl"],
            &desc["cols"],
            &desc["rows"]
        ),
        (
            &json!("human-shell"),
            &json!(true),
            &json!(false),
            &json!(120),
            &json!(36)
        )
    );

    fixture.terminal_ok(
        "terminal.write",
        json!({
            "terminalId": id, "generation": desc["generation"], "version": desc["version"],
            "clientSeq": 1, "data": STANDARD.encode("echo INSPECT_MARKER_42\r")
        }),
    );
    let inspected = poll_inspect_contains(&fixture, &id, &desc["generation"], "INSPECT_MARKER_42");
    assert_eq!(
        (
            &inspected["cols"],
            &inspected["rows"],
            &inspected["session"]["name"]
        ),
        (&json!(120), &json!(36), &json!("human-shell"))
    );
    assert!(
        !inspected["lines"].as_array().unwrap().is_empty()
            && inspected["cursor"]["row"].is_u64()
            && inspected["cursor"]["col"].is_u64()
    );

    let control = fixture.terminal_ok(
        "terminal.control",
        json!({"terminalId": id, "generation": desc["generation"]}),
    );
    let controller = control["controller"].as_str().unwrap().to_owned();
    assert_eq!(control["session"]["humanControl"], true, "{control}");

    let resized = fixture.terminal_ok("terminal.resize", json!({
        "terminalId": id, "generation": desc["generation"], "version": control["session"]["version"],
        "clientSeq": 2, "controller": controller, "cols": 60, "rows": 20
    }));
    let during = fixture.terminal_ok(
        "terminal.inspect",
        json!({"terminalId": id, "generation": desc["generation"]}),
    );
    assert_eq!((&during["cols"], &during["rows"]), (&json!(60), &json!(20)));

    let released = fixture.terminal_ok(
        "terminal.control",
        json!({ "terminalId": id, "generation": desc["generation"], "controller": controller }),
    );
    assert_eq!(
        (
            &released["released"],
            &released["session"]["cols"],
            &released["session"]["rows"],
            &released["session"]["humanControl"]
        ),
        (&json!(true), &json!(120), &json!(36), &json!(false))
    );
    assert!(
        released["session"]["version"].as_u64().unwrap() > resized["version"].as_u64().unwrap(),
        "{released}"
    );

    let after = fixture.terminal_ok(
        "terminal.inspect",
        json!({"terminalId": id, "generation": desc["generation"]}),
    );
    assert_eq!(
        (
            &after["cols"],
            &after["rows"],
            &after["session"]["humanControl"]
        ),
        (&json!(120), &json!(36), &json!(false))
    );
    assert_eq!(
        fixture.tool("task_manage", json!({"command": "close", "task": id}))["state"],
        "exited"
    );
}

#[test]
fn pipe_tasks_expose_observe_and_kill_via_terminal_rpc_and_open_accepts_shell() {
    let fixture = WorkerFixture::start("terminal-pipe-and-shell");
    let pipe_id = fixture.tool(
        "bash_run",
        json!({ "command": "printf 'PIPE_READY\\n'; sleep 30", "pty": false, "waitMs": 20 }),
    )["task"]["id"]
        .as_str()
        .unwrap()
        .to_owned();

    let listed = fixture.terminal_ok("terminal.list", json!({}));
    let pipe_desc = listed
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["terminalId"] == pipe_id)
        .expect("pipe in terminal.list")
        .clone();
    assert_eq!(
        (&pipe_desc["pty"], &pipe_desc["cols"], &pipe_desc["rows"]),
        (&json!(false), &json!(0), &json!(0))
    );

    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let attached = fixture.terminal_ok("terminal.attach", json!({ "terminalId": pipe_id, "generation": pipe_desc["generation"], "fromSeq": 0, "restore": true }));
        assert!(attached.get("snapshot").is_none(), "{attached}");
        let replay_text: String = attached["replay"]
            .as_array()
            .unwrap()
            .iter()
            .map(|f| {
                String::from_utf8_lossy(
                    &STANDARD.decode(f["dataBase64"].as_str().unwrap()).unwrap(),
                )
                .into_owned()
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

    for (method, msg) in [
        (
            "terminal.control",
            json!({"terminalId": pipe_id, "generation": pipe_desc["generation"]}),
        ),
        (
            "terminal.write",
            json!({"terminalId": pipe_id, "generation": pipe_desc["generation"], "version": pipe_desc["version"], "clientSeq": 1, "data": STANDARD.encode("echo nope\n")}),
        ),
        (
            "terminal.inspect",
            json!({"terminalId": pipe_id, "generation": pipe_desc["generation"]}),
        ),
    ] {
        fixture.terminal_err(method, msg, "process.notTerminal");
    }

    fixture.terminal_ok("terminal.kill", json!({ "terminalId": pipe_id, "generation": pipe_desc["generation"], "version": pipe_desc["version"], "clientSeq": 2 }));
    assert_ne!(
        fixture.wait_task(&pipe_id, Value::Null)["task"]["status"],
        "running"
    );

    let shell_desc = fixture.terminal_ok(
        "terminal.open",
        json!({
            "cols": 80, "rows": 24, "cwd": "./", "workspace": fixture.env.protocol_workspace(),
            "shell": "/bin/sh", "command": "printf 'SHELL_OVERRIDE_OK\\n'"
        }),
    );
    assert_eq!(shell_desc["pty"], true, "{shell_desc}");
    let shell_id = shell_desc["terminalId"].as_str().unwrap();
    poll_inspect_contains(
        &fixture,
        shell_id,
        &shell_desc["generation"],
        "SHELL_OVERRIDE_OK",
    );
    fixture.terminal_ok("terminal.kill", json!({ "terminalId": shell_id, "generation": shell_desc["generation"], "version": shell_desc["version"], "clientSeq": 3 }));
}

#[test]
fn process_host_self_retires_when_socket_or_lock_is_deleted() {
    for delete_lock in [false, true] {
        let mut fixture = Fixture::start();
        let pid_file = fixture.env.workspace().join("child.pid");
        let _ = fixture.spawn(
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
            std::fs::remove_file(
                fixture
                    .env
                    .instance_root(INSTANCE)
                    .join("state/process-host.lock"),
            )
            .unwrap();
        } else {
            std::fs::remove_file(&fixture.socket).unwrap();
        }

        let status = support::wait_child(&mut fixture.child, Duration::from_secs(5))
            .expect("orphaned process host should self-retire and exit");
        assert!(status.success(), "expected clean exit, got {status:?}");

        let reap_deadline = Instant::now() + Duration::from_secs(5);
        while unsafe { libc::kill(child_pid, 0) } == 0 {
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
    let check_lease =
        |lease_id: &str| {
            fixture.call("process.v1.terminalLeaseUpdate", json!({
            "lease": { "leaseId": lease_id, "ttlMs": 60_000, "owner": null }, "extend": false,
        }))["remainingMs"].clone()
        };
    let spawn_leased = |lease_id: &str, stdin: &str| {
        fixture.call("process.v1.spawnLeasedTerminal", json!({
            "spawn": { "command": "", "interactive": true, "tty": true, "cols": 80, "rows": 24, "cwd": fixture.env.protocol_workspace(), "stdin": stdin },
            "lease": { "leaseId": lease_id, "ttlMs": 60_000, "owner": null },
        }))["id"].as_str().unwrap().to_string()
    };

    let kill_id = spawn_leased("lease-kill", "sleep 60\r");
    assert!(check_lease("lease-kill").is_u64());
    fixture.call("process.v1.kill", json!({ "id": kill_id }));
    assert!(check_lease("lease-kill").is_null());

    let exit_id = spawn_leased("lease-exit", "exit 0\r");
    let deadline = Instant::now() + Duration::from_secs(5);
    while fixture.call("process.v1.describe", json!({ "id": exit_id }))["state"] == "running" {
        assert!(Instant::now() < deadline, "leased terminal did not exit");
        std::thread::sleep(Duration::from_millis(20));
    }
    assert!(check_lease("lease-exit").is_null());
}
