#![cfg(unix)]

mod support;

use std::io::{Read, Write};
use std::os::unix::net::UnixStream;
use std::path::Path;
use std::time::{Duration, Instant};

use serde_json::{Value, json};
use support::TestEnv;

fn host_rpc(socket: &Path, method: &str, params: Value) -> Value {
    let mut stream = UnixStream::connect(socket).unwrap();
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    stream
        .set_write_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    let body = serde_json::to_vec(
        &json!({ "type": "request", "id": "lease-test", "method": method, "params": params }),
    )
    .unwrap();
    stream
        .write_all(&(body.len() as u32).to_be_bytes())
        .unwrap();
    stream.write_all(&body).unwrap();
    let mut len = [0; 4];
    stream.read_exact(&mut len).unwrap();
    let mut resp = vec![0; u32::from_be_bytes(len) as usize];
    stream.read_exact(&mut resp).unwrap();
    serde_json::from_slice(&resp).unwrap()
}

struct ResumeOnDrop(i32);

impl Drop for ResumeOnDrop {
    fn drop(&mut self) {
        // SAFETY: sending SIGCONT to the test Process Host PID resumes it.
        unsafe {
            libc::kill(self.0, libc::SIGCONT);
        }
    }
}

struct LeaseWorker {
    env: TestEnv,
    instance: &'static str,
}

impl LeaseWorker {
    fn start(instance: &'static str) -> Self {
        let env = TestEnv::new();
        env.json_command(&["start", "--instance", instance]);
        Self { env, instance }
    }

    fn restart(&self) {
        self.env.stop(self.instance);
        self.env
            .json_command(&["start", "--instance", self.instance]);
    }

    fn host_socket(&self) -> std::path::PathBuf {
        self.env
            .socket_file(self.instance)
            .with_file_name("process.sock")
    }

    fn rpc(&self, port: &str, method: &str, message: Value) -> Value {
        self.env.rpc_req(
            self.instance,
            port,
            &uuid::Uuid::new_v4().to_string(),
            method,
            message,
        )
    }

    fn ok(&self, port: &str, method: &str, message: Value) -> Value {
        let reply = self.rpc(port, method, message);
        assert_eq!(reply["type"], "reply", "{port}/{method}: {reply}");
        reply["message"].clone()
    }

    fn err(&self, port: &str, method: &str, message: Value, code: &str) {
        let reply = self.rpc(port, method, message);
        assert_eq!(reply["type"], "error", "{port}/{method}: {reply}");
        assert_eq!(reply["error"]["code"], code, "{port}/{method}: {reply}");
    }

    fn open_terminal_cmd(
        &self,
        cmd: &str,
        lease_id: Option<&str>,
        ttl_ms: u64,
    ) -> (String, u64, u64) {
        let mut msg = json!({ "cols": 80, "rows": 24, "workspace": self.env.protocol_workspace(), "command": cmd });
        if let Some(id) = lease_id {
            msg["operationLeaseId"] = json!(id);
            msg["leaseTtlMs"] = json!(ttl_ms);
        }
        let opened = self.ok("terminal", "terminal.open", msg);
        (
            opened["terminalId"].as_str().unwrap().into(),
            opened["generation"].as_u64().unwrap(),
            opened["version"].as_u64().unwrap(),
        )
    }

    fn open_terminal(&self, lease_id: &str, ttl_ms: u64) -> (String, u64, u64) {
        self.open_terminal_cmd("sleep 60", Some(lease_id), ttl_ms)
    }

    fn receive_req(&self, name: &str, lease_id: &str, ttl_ms: u64) -> Value {
        json!({
            "workspace": self.env.protocol_workspace(), "targetPath": format!("./{name}"),
            "operationLeaseId": lease_id, "leaseTtlMs": ttl_ms,
            "descriptor": {
                "type": "file", "name": name, "mediaType": "application/octet-stream",
                "payloadBytes": 0, "payloadBlake3": blake3::hash(b"").to_hex().to_string(),
            },
        })
    }

    fn begin_receive(&self, lease_id: &str, ttl_ms: u64) -> Value {
        self.ok(
            "artifact",
            "artifact.receive.begin",
            self.receive_req("lease.bin", lease_id, ttl_ms),
        )["receiveId"]
            .clone()
    }

    fn assert_receive_removed(&self, id: Value) {
        self.err(
            "artifact",
            "artifact.receive.finish",
            json!({ "receiveId": id }),
            "artifact.receiveNotFound",
        );
    }

    fn terminal_state(&self, id: &str, generation: u64) -> Value {
        self.ok(
            "terminal",
            "terminal.inspect",
            json!({ "terminalId": id, "generation": generation }),
        )["session"]["state"]
            .clone()
    }

    fn wait_exited(&self, terminal_id: &str, generation: u64) {
        let deadline = Instant::now() + Duration::from_secs(5);
        while self.terminal_state(terminal_id, generation) != "exited" {
            assert!(
                Instant::now() < deadline,
                "terminal {terminal_id} did not exit"
            );
            std::thread::sleep(Duration::from_millis(25));
        }
    }
}

#[test]
fn restart_preserves_terminal_deadlines_renewals_and_unleased_sessions() {
    let worker = LeaseWorker::start("lease-term-restart");
    let (plain, pg, _) = worker.open_terminal_cmd("sleep 25", None, 0);
    let (renewed, rg, _) = worker.open_terminal("renewed", 3_000);
    let (original, og, _) = worker.open_terminal("original", 3_000);
    worker.restart();
    let receive = worker.begin_receive("renewed", 500);
    worker.ok(
        "core",
        "worker.operationLease.renew",
        json!({ "leaseId": "renewed", "ttlMs": 60_000 }),
    );
    assert_eq!(worker.terminal_state(&original, og), "running");
    worker.wait_exited(&original, og);
    assert_eq!(worker.terminal_state(&renewed, rg), "running");
    assert_eq!(
        worker.ok(
            "core",
            "worker.operationLease.revoke",
            json!({ "leaseId": "renewed" })
        )["revoked"],
        true
    );
    worker.wait_exited(&renewed, rg);
    worker.assert_receive_removed(receive);
    assert_eq!(worker.terminal_state(&plain, pg), "running");
}

#[test]
fn shortening_a_shared_lease_expires_both_worker_and_host_registrations() {
    let worker = LeaseWorker::start("lease-mixed");
    let receive = worker.begin_receive("mixed", 60_000);
    let (tid, generation, _) = worker.open_terminal("mixed", 60_000);
    worker.ok(
        "terminal",
        "terminal.operationLease.renew",
        json!({ "leaseId": "mixed", "ttlMs": 500 }),
    );
    worker.wait_exited(&tid, generation);
    worker.assert_receive_removed(receive);
}

#[test]
fn terminal_open_with_operation_lease_expires_and_kills_controlled_terminal() {
    let worker = LeaseWorker::start("lease-term-ctrl");
    let lease_id = "lease-controlled-terminal";
    let (tid, generation, version) = worker.open_terminal(lease_id, 400);

    let controller = worker.ok(
        "terminal",
        "terminal.control",
        json!({ "terminalId": tid, "generation": generation, "controller": null }),
    )["controller"]
        .as_str()
        .unwrap()
        .to_string();
    worker.ok(
        "terminal",
        "terminal.resize",
        json!({
            "terminalId": tid, "generation": generation, "version": version,
            "clientSeq": 1, "controller": controller, "cols": 100, "rows": 30,
        }),
    );
    let inspected = worker.ok(
        "terminal",
        "terminal.inspect",
        json!({ "terminalId": tid, "generation": generation }),
    );
    assert_eq!(
        (
            &inspected["session"]["humanControl"],
            &inspected["session"]["version"]
        ),
        (&json!(true), &json!(version + 1))
    );

    worker.wait_exited(&tid, generation);
    for (port, method) in [
        ("core", "worker.operationLease.renew"),
        ("terminal", "terminal.operationLease.renew"),
    ] {
        worker.err(
            port,
            method,
            json!({ "leaseId": lease_id, "ttlMs": 10_000 }),
            "worker.leaseExpired",
        );
    }
}

#[test]
fn terminal_kill_releases_only_its_own_registration_on_shared_lease() {
    let worker = LeaseWorker::start("lease-term-kill");
    let lease_id = "lease-shared-terminals";
    let (t1, g1, v1) = worker.open_terminal(lease_id, 60_000);
    let (t2, g2, _) = worker.open_terminal(lease_id, 60_000);
    worker.restart();

    worker.ok(
        "terminal",
        "terminal.kill",
        json!({ "terminalId": t1, "generation": g1, "version": v1, "clientSeq": 1 }),
    );
    worker.wait_exited(&t1, g1);
    assert_eq!(
        worker.ok(
            "terminal",
            "terminal.operationLease.renew",
            json!({ "leaseId": lease_id, "ttlMs": 60_000 })
        )["leaseId"],
        lease_id
    );
    assert_eq!(
        worker.ok(
            "terminal",
            "terminal.operationLease.revoke",
            json!({ "leaseId": lease_id })
        )["revoked"],
        true
    );
    worker.wait_exited(&t2, g2);
    worker.restart();
    worker.err("terminal", "terminal.open", json!({ "cols": 80, "rows": 24, "workspace": worker.env.protocol_workspace(), "operationLeaseId": lease_id }), "worker.leaseExpired");
}

#[test]
fn natural_terminal_exit_unbinds_operation_lease() {
    let worker = LeaseWorker::start("lease-natural-exit");
    let lease_id = "lease-natural-exit";
    let (tid, generation, _) = worker.open_terminal_cmd("exit 0", Some(lease_id), 60_000);
    worker.wait_exited(&tid, generation);
    worker.err(
        "core",
        "worker.operationLease.renew",
        json!({ "leaseId": lease_id, "ttlMs": 60_000 }),
        "worker.leaseExpired",
    );
}

#[test]
fn host_only_revoke_split_renew_and_ipc_failure_prevent_split_brain() {
    let worker = LeaseWorker::start("lease-split-brain");
    let host_socket = worker.host_socket();

    // 1. renew: Process Host reporting worker.leaseExpired expires & cleans up local lease.
    let _ = worker.open_terminal("split-renew", 60_000);
    let recv_split = worker.begin_receive("split-renew", 60_000);
    let host_gen = host_rpc(&host_socket, "process.handshake", json!({}))["result"]["generation"]
        .as_str()
        .unwrap()
        .to_string();
    let revoked_on_host = host_rpc(
        &host_socket,
        "process.v1.terminalLeaseRevoke",
        json!({ "generation": host_gen, "leaseId": "split-renew", "owner": null }),
    );
    assert_eq!(
        (&revoked_on_host["ok"], &revoked_on_host["result"]),
        (&json!(true), &json!(true))
    );
    worker.err(
        "core",
        "worker.operationLease.renew",
        json!({ "leaseId": "split-renew", "ttlMs": 60_000 }),
        "worker.leaseExpired",
    );
    worker.assert_receive_removed(recv_split);

    // 2. revoke: host-only lease (`hosted == true`) tombstones locally on Worker.
    let _ = worker.open_terminal("host-only", 60_000);
    worker.restart();
    assert_eq!(
        worker.ok(
            "core",
            "worker.operationLease.revoke",
            json!({ "leaseId": "host-only" })
        )["revoked"],
        true
    );
    assert_eq!(
        host_rpc(
            &host_socket,
            "process.v1.retire",
            json!({ "generation": host_gen })
        )["ok"],
        true
    );
    let deadline = Instant::now() + Duration::from_secs(5);
    while host_socket.exists() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
    }
    worker.err(
        "artifact",
        "artifact.receive.begin",
        worker.receive_req("host-only.bin", "host-only", 60_000),
        "worker.leaseExpired",
    );

    // 3. revoke: Process Host IPC failure still revokes local lease & runs cleanup callbacks.
    let _ = worker.open_terminal_cmd("sleep 60", None, 0);
    let recv_ipc = worker.begin_receive("ipc-fail", 60_000);
    std::fs::remove_file(&host_socket).unwrap();
    worker.err(
        "core",
        "worker.operationLease.revoke",
        json!({ "leaseId": "ipc-fail" }),
        "process.hostFailed",
    );
    worker.assert_receive_removed(recv_ipc);

    let lock_file = worker
        .env
        .instance_root(worker.instance)
        .join("state/process-host.lock");
    let wait_retire = Instant::now() + Duration::from_secs(5);
    while Instant::now() < wait_retire {
        let retry = worker.rpc(
            "artifact",
            "artifact.receive.begin",
            worker.receive_req("ipc-fail.bin", "ipc-fail", 60_000),
        );
        if retry["error"]["code"] == "worker.leaseExpired" {
            return;
        }
        assert!(lock_file.exists(), "{retry}");
        std::thread::sleep(Duration::from_millis(25));
    }
    panic!("local tombstone for ipc-fail did not take effect");
}

#[test]
fn blocking_host_ipc_does_not_block_unrelated_lease_operations() {
    let worker = LeaseWorker::start("lease-nonblocking");
    let _ = worker.open_terminal_cmd("sleep 60", None, 0);
    let host_pid = host_rpc(&worker.host_socket(), "process.handshake", json!({}))["result"]["pid"]
        .as_i64()
        .unwrap() as i32;
    let recv_target = worker.begin_receive("target", 60_000);
    let recv_other = worker.ok(
        "artifact",
        "artifact.receive.begin",
        worker.receive_req("other.bin", "other", 60_000),
    )["receiveId"]
        .clone();

    // Pause Process Host so `renew("target")` blocks inside Process Host IPC.
    assert_eq!(unsafe { libc::kill(host_pid, libc::SIGSTOP) }, 0);
    let resume = ResumeOnDrop(host_pid);

    let worker_ref = &worker;
    std::thread::scope(|s| {
        let renew_thread = s.spawn(move || {
            worker_ref.rpc(
                "core",
                "worker.operationLease.renew",
                json!({ "leaseId": "target", "ttlMs": 60_000 }),
            )
        });
        std::thread::sleep(Duration::from_millis(120));

        let started = Instant::now();
        worker_ref.ok(
            "artifact",
            "artifact.receive.finish",
            json!({ "receiveId": recv_other }),
        );
        let elapsed = started.elapsed();
        assert!(
            elapsed < Duration::from_millis(500),
            "unrelated lease operation blocked during Process Host IPC ({elapsed:?})"
        );

        drop(resume);
        assert_eq!(renew_thread.join().unwrap()["type"], "reply");
    });
    worker.ok(
        "artifact",
        "artifact.receive.finish",
        json!({ "receiveId": recv_target }),
    );
}
