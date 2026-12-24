#![cfg(unix)]

#[allow(dead_code)]
#[path = "support/process.rs"]
mod process_fixture;
mod support;

use std::fs::File;
use std::io::{ErrorKind, Read, Write};
use std::os::unix::net::{UnixListener, UnixStream};
use std::thread;
use std::time::{Duration, Instant};

use process_fixture::WorkerFixture;
use serde_json::{Value, json};

const INSTANCE: &str = "process-cancel-fake";
const CALL_ID: &str = "process-call";

struct FakeHost {
    listener: UnixListener,
    _owner: File,
    worker: WorkerFixture,
}

impl FakeHost {
    fn start() -> Self {
        let worker = WorkerFixture::start(INSTANCE);
        let owner = File::create(
            worker
                .env
                .instance_root(INSTANCE)
                .join("state/process-host.lock"),
        )
        .unwrap();
        owner.lock().unwrap();
        let listener = UnixListener::bind(
            worker
                .env
                .socket_file(INSTANCE)
                .with_file_name("process.sock"),
        )
        .unwrap();
        listener.set_nonblocking(true).unwrap();
        Self {
            listener,
            _owner: owner,
            worker,
        }
    }

    fn call(&self, method: &str, input: Value, exchange: impl FnOnce()) -> Value {
        thread::scope(|scope| {
            let result = scope.spawn(|| {
                self.worker.env.rpc_req(INSTANCE, "tool", CALL_ID, method, json!({
                    "input": input,
                    "context": { "ctxId": INSTANCE, "workspace": self.worker.env.protocol_workspace() },
                }))
            });
            exchange();
            result.join().unwrap()
        })
    }

    fn cancel(&self) {
        let ack = self.worker.env.rpc_req(
            INSTANCE,
            "tool",
            "cancel",
            "tool.call.cancel",
            json!({ "rpcRequestId": CALL_ID, "ctxId": INSTANCE }),
        );
        assert_eq!(ack["message"]["cancelled"], true, "{ack}");
    }

    fn expect(&self, method: &str) -> HostRequest {
        let deadline = Instant::now() + Duration::from_secs(3);
        loop {
            let mut stream = match self.listener.accept() {
                Ok((stream, _)) => stream,
                Err(e) if e.kind() == ErrorKind::WouldBlock => {
                    assert!(Instant::now() < deadline, "missing {method} request");
                    thread::sleep(Duration::from_millis(2));
                    continue;
                }
                Err(e) => panic!("accept {method}: {e}"),
            };
            stream.set_nonblocking(false).unwrap();
            stream
                .set_read_timeout(Some(Duration::from_secs(3)))
                .unwrap();
            let mut length = [0; 4];
            stream.read_exact(&mut length).unwrap();
            let mut body = vec![0; u32::from_be_bytes(length) as usize];
            stream.read_exact(&mut body).unwrap();
            let request = HostRequest {
                stream,
                request: serde_json::from_slice(&body).unwrap(),
            };
            match request.request["method"].as_str().unwrap() {
                "process.handshake" => {
                    let identity = json!({"securityMode": "disabled", "execution": null});
                    request.reply(json!({
                        "version": 2, "pid": std::process::id(), "instance": INSTANCE, "generation": "fake",
                        "executionIdentity": blake3::hash(&serde_json::to_vec(&identity).unwrap()).to_hex().as_str(),
                    }));
                }
                "process.v1.list" => request.reply(json!([])),
                actual => {
                    assert_eq!(actual, method, "{}", request.request);
                    return request;
                }
            }
        }
    }

    fn task_req(&self, method: &str, id: &Value) -> HostRequest {
        let req = self.expect(method);
        assert_eq!(&req.request["params"]["id"], id);
        req
    }

    fn desc(&self, id: &Value, state: &str, bytes: usize) -> Value {
        json!({
            "id": id, "workspace": self.worker.env.protocol_workspace(), "state": state,
            "latestSeq": u64::from(bytes > 0), "shellGeneration": 1,
            "capture": {
                "stdout": {"storedBytes": bytes, "sourceBytes": bytes, "truncated": false},
                "stderr": {"storedBytes": 0, "sourceBytes": 0, "truncated": false},
            },
        })
    }

    fn read_reply(&self, id: &Value, state: &str, bytes: usize) -> Value {
        json!({"process": self.desc(id, state, bytes), "frames": []})
    }

    fn assert_resumable(&self, id: &Value) {
        let resumed = self.call("task_input", json!({"task": id, "waitMs": 0}), || {
            self.task_req("process.v1.describe", id)
                .reply(self.desc(id, "running", 0));
        });
        assert_eq!(
            (
                &resumed["message"]["task"]["id"],
                &resumed["message"]["termination"]
            ),
            (id, &json!("running"))
        );
    }
}

struct HostRequest {
    stream: UnixStream,
    request: Value,
}

impl HostRequest {
    fn reply(self, result: Value) {
        self.respond(json!({"ok": true, "result": result}));
    }

    fn respond(mut self, mut response: Value) {
        response["type"] = json!("response");
        response["id"] = self.request["id"].clone();
        let body = serde_json::to_vec(&response).unwrap();
        self.stream
            .write_all(&(body.len() as u32).to_be_bytes())
            .unwrap();
        self.stream.write_all(&body).unwrap();
    }
}

#[test]
fn cancelled_terminal_create_closes_the_spawned_terminal_before_returning() {
    let host = FakeHost::start();
    let mut id = Value::Null;
    let resp = host.call("task_manage", json!({"command": "create"}), || {
        let spawn = host.expect("process.v1.spawn");
        id = spawn.request["params"]["id"].clone();
        assert!(id.is_string(), "{id}");
        host.cancel();
        spawn.reply(host.desc(&id, "running", 0));
        host.task_req("process.v1.kill", &id)
            .reply(json!({"accepted": true}));
        host.task_req("process.v1.read", &id)
            .reply(host.read_reply(&id, "exited", 0));
    });
    assert_eq!(resp["error"]["code"], "tool.cancelled", "{resp}");
    assert_eq!(
        resp["error"]["details"],
        json!({"taskId": id, "taskStart": "confirmed", "killRequested": true, "state": "exited"})
    );
}

#[test]
fn bash_cancellation_during_final_capture_kills_before_losing_the_first_handle() {
    let host = FakeHost::start();
    let mut id = Value::Null;
    let resp = host.call(
        "bash_run",
        json!({"command": "printf x; sleep 60", "waitMs": 0}),
        || {
            let spawn = host.expect("process.v1.spawn");
            id = spawn.request["params"]["id"].clone();
            spawn.reply(host.desc(&id, "running", 1));
            let capture = host.task_req("process.v1.capture", &id);
            host.cancel();
            capture.reply(json!({"dataBase64": "eA=="}));
            host.task_req("process.v1.kill", &id)
                .reply(json!({"accepted": true}));
            host.task_req("process.v1.read", &id)
                .reply(host.read_reply(&id, "running", 1));
            host.task_req("process.v1.read", &id)
                .reply(host.read_reply(&id, "exited", 1));
        },
    );
    assert_eq!(resp["error"]["code"], "tool.cancelled", "{resp}");
    assert_eq!(
        resp["error"]["details"],
        json!({"taskId": id, "taskStart": "confirmed", "killRequested": true, "state": "exited"})
    );
}

#[test]
fn cancelled_task_wait_returns_the_unadvanced_cursor_without_killing() {
    let host = FakeHost::start();
    let id = json!("process-observed");
    let first = host.call("task_input", json!({"task": id, "waitMs": 0}), || {
        host.task_req("process.v1.describe", &id)
            .reply(host.desc(&id, "running", 0));
    });
    assert_eq!(first["type"], "reply", "{first}");
    let cursor = first["message"]["cursor"].as_str().unwrap();
    let resp = host.call(
        "task_input",
        json!({"task": id, "cursor": cursor, "untilExit": true, "waitMs": 10000}),
        || {
            host.task_req("process.v1.describe", &id)
                .reply(host.desc(&id, "running", 0));
            let waiting = host.task_req("process.v1.read", &id);
            host.cancel();
            waiting.reply(host.read_reply(&id, "running", 1));
        },
    );
    assert_eq!(
        (
            &resp["error"]["code"],
            &resp["error"]["details"]["taskId"],
            &resp["error"]["details"]["cursor"]
        ),
        (&json!("tool.cancelled"), &id, &json!(cursor))
    );

    let resumed = host.call(
        "task_input",
        json!({"task": id, "cursor": cursor, "waitMs": 0}),
        || {
            host.task_req("process.v1.describe", &id)
                .reply(host.desc(&id, "running", 1));
            let capture = host.task_req("process.v1.capture", &id);
            assert_eq!(capture.request["params"]["offset"], 0);
            capture.reply(json!({"dataBase64": "eA=="}));
        },
    );
    assert_eq!(
        (
            &resumed["message"]["termination"],
            &resumed["message"]["stdout"]
        ),
        (&json!("running"), &json!("x"))
    );
}

#[test]
fn cancelled_close_distinguishes_an_accepted_kill_from_observed_exit() {
    let host = FakeHost::start();
    let id = json!("process-closing");
    let resp = host.call(
        "task_manage",
        json!({"command": "close", "task": id}),
        || {
            host.task_req("process.v1.describe", &id)
                .reply(host.desc(&id, "running", 0));
            let kill = host.task_req("process.v1.kill", &id);
            host.cancel();
            kill.reply(json!({"accepted": true}));
        },
    );
    assert_eq!(resp["error"]["code"], "tool.cancelled", "{resp}");
    assert_eq!(
        resp["error"]["details"],
        json!({"taskId": id, "killRequested": true, "state": "running"})
    );
}

#[test]
fn cancelled_create_with_lost_spawn_reply_and_rejected_kill_keeps_a_recoverable_id() {
    let host = FakeHost::start();
    let mut id = Value::Null;
    let resp = host.call("task_manage", json!({"command": "create"}), || {
        let spawn = host.expect("process.v1.spawn");
        id = spawn.request["params"]["id"].clone();
        assert!(id.is_string(), "{id}");
        host.cancel();
        drop(spawn);
        host.task_req("process.v1.kill", &id)
            .reply(json!({"accepted": false}));
    });
    assert_eq!(resp["error"]["code"], "tool.cancelled", "{resp}");
    let details = &resp["error"]["details"];
    assert_eq!(
        (
            &details["taskId"],
            &details["taskStart"],
            &details["cleanupError"]["code"]
        ),
        (&id, &json!("unknown"), &json!("process.killFailed"))
    );
    assert!(
        details.get("killRequested").is_none() && details.get("state").is_none(),
        "{resp}"
    );
    host.assert_resumable(&id);
}

#[test]
fn cancelled_task_input_without_cursor_can_resume_at_the_pre_input_tail() {
    let host = FakeHost::start();
    let id = json!("process-input");
    let resp = host.call(
        "task_input",
        json!({"task": id, "input": "hello\n"}),
        || {
            host.task_req("process.v1.describe", &id)
                .reply(host.desc(&id, "running", 1));
            let input = host.task_req("process.v1.input", &id);
            assert_eq!(input.request["params"]["dataBase64"], "aGVsbG8K");
            host.cancel();
            input.reply(json!({"accepted": true}));
        },
    );
    assert_eq!(
        (&resp["error"]["code"], &resp["error"]["details"]["taskId"]),
        (&json!("tool.cancelled"), &id)
    );
    let cursor = resp["error"]["details"]["cursor"].as_str().unwrap();
    let resumed = host.call(
        "task_input",
        json!({"task": id, "cursor": cursor, "waitMs": 0}),
        || {
            host.task_req("process.v1.describe", &id)
                .reply(host.desc(&id, "running", 2));
            let capture = host.task_req("process.v1.capture", &id);
            assert_eq!(capture.request["params"]["offset"], 1);
            capture.reply(json!({"dataBase64": "eQ=="}));
        },
    );
    assert_eq!(
        (
            &resumed["message"]["termination"],
            &resumed["message"]["stdout"]
        ),
        (&json!("running"), &json!("y"))
    );
}

#[test]
fn failed_read_after_bash_spawn_ack_keeps_the_live_task_handle() {
    let host = FakeHost::start();
    let mut id = Value::Null;
    let resp = host.call("bash_run", json!({"command": "true", "waitMs": 1000}), || {
        let spawn = host.expect("process.v1.spawn");
        id = spawn.request["params"]["id"].clone();
        assert!(id.is_string());
        spawn.reply(host.desc(&id, "running", 0));
        host.task_req("process.v1.read", &id).respond(json!({
            "ok": false,
            "error": {"code": "process.hostFailed", "message": "Read RPC failed", "retryable": true, "details": {"operation": "read"}},
        }));
    });
    assert_eq!(
        (&resp["error"]["code"], &resp["error"]["retryable"]),
        (&json!("process.hostFailed"), &json!(false))
    );
    assert_eq!(
        resp["error"]["details"],
        json!({"taskId": id, "taskStart": "confirmed", "operation": "read"})
    );
    host.assert_resumable(&id);
}

#[test]
fn failed_capture_after_bash_spawn_ack_keeps_the_task_handle() {
    let host = FakeHost::start();
    let mut id = Value::Null;
    let resp = host.call("bash_run", json!({"command": "true", "waitMs": 0}), || {
        let spawn = host.expect("process.v1.spawn");
        id = spawn.request["params"]["id"].clone();
        assert!(id.is_string());
        spawn.reply(host.desc(&id, "running", 1));
        drop(host.task_req("process.v1.capture", &id));
    });
    assert_eq!(resp["error"]["code"], "process.ioFailed", "{resp}");
    assert_eq!(
        resp["error"]["details"],
        json!({"taskId": id, "taskStart": "confirmed"})
    );
}

#[test]
fn terminal_spawn_ack_without_a_summary_still_returns_the_requested_handle() {
    let host = FakeHost::start();
    let mut id = Value::Null;
    let resp = host.call("task_manage", json!({"command": "create"}), || {
        let spawn = host.expect("process.v1.spawn");
        id = spawn.request["params"]["id"].clone();
        assert!(id.is_string());
        spawn.reply(json!({"state": "running"}));
    });
    assert_eq!(resp["error"]["code"], "process.hostFailed", "{resp}");
    assert_eq!(
        resp["error"]["details"],
        json!({"taskId": id, "taskStart": "confirmed"})
    );
}

#[test]
fn worker_honors_preallocated_creation_identity() {
    let fixture = WorkerFixture::start("process-preallocated");
    let id = format!("process-{}", uuid::Uuid::new_v4());
    let resp = fixture.env.rpc_req(
        "process-preallocated",
        "tool",
        "preallocated",
        "bash_run",
        json!({
            "context": {"workspace": fixture.env.protocol_workspace(), "taskCreationId": id},
            "input": {"command": "printf identity"},
        }),
    );
    assert_eq!(
        (
            &resp["type"],
            &resp["message"]["task"]["id"],
            &resp["message"]["stdout"]
        ),
        (&json!("reply"), &json!(id), &json!("identity"))
    );
}
