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
    let body = serde_json::to_vec(&json!({
        "type": "request", "id": "lease-test", "method": method, "params": params,
    }))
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
        self.env
            .json_command(&["stop", "--instance", self.instance]);
        self.env
            .json_command(&["start", "--instance", self.instance]);
    }

    fn rpc(&self, port: &str, method: &str, message: Value) -> Value {
        self.env.rpc(
            self.instance,
            port,
            &json!({
                "protocol": "rpc", "type": "request", "id": uuid::Uuid::new_v4().to_string(),
                "method": method, "message": message,
            }),
        )
    }

    fn ok(&self, port: &str, method: &str, message: Value) -> Value {
        let reply = self.rpc(port, method, message);
        assert_eq!(reply["type"], "reply", "{port}/{method}: {reply}");
        reply["message"].clone()
    }

    fn open_terminal(&self, lease_id: &str, ttl_ms: u64) -> (String, u64, u64) {
        let opened = self.ok(
            "terminal",
            "terminal.open",
            json!({
                "cols": 80, "rows": 24, "workspace": self.env.protocol_workspace(),
                "command": "sleep 60", "operationLeaseId": lease_id, "leaseTtlMs": ttl_ms,
            }),
        );
        (
            opened["terminalId"].as_str().unwrap().into(),
            opened["generation"].as_u64().unwrap(),
            opened["version"].as_u64().unwrap(),
        )
    }

    fn begin_receive(&self, lease_id: &str, ttl_ms: u64) -> Value {
        self.ok(
            "artifact",
            "artifact.receive.begin",
            json!({
                "workspace": self.env.protocol_workspace(), "targetPath": "./lease.bin",
                "operationLeaseId": lease_id, "leaseTtlMs": ttl_ms,
                "descriptor": {
                    "type": "file", "name": "lease.bin", "mediaType": "application/octet-stream",
                    "payloadBytes": 0, "payloadBlake3": blake3::hash(b"").to_hex().to_string(),
                },
            }),
        )["receiveId"]
            .clone()
    }

    fn assert_receive_removed(&self, id: Value) {
        let reply = self.rpc(
            "artifact",
            "artifact.receive.finish",
            json!({ "receiveId": id }),
        );
        assert_eq!(
            reply["error"]["code"], "artifact.receiveNotFound",
            "{reply}"
        );
    }

    fn wait_exited(&self, terminal_id: &str, generation: u64) {
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            let inspected = self.ok(
                "terminal",
                "terminal.inspect",
                json!({ "terminalId": terminal_id, "generation": generation }),
            );
            if inspected["session"]["state"] == "exited" {
                return;
            }
            assert!(
                Instant::now() < deadline,
                "terminal {terminal_id} did not exit: {inspected}"
            );
            std::thread::sleep(Duration::from_millis(25));
        }
    }
}

#[test]
fn restart_preserves_terminal_deadlines_renewals_and_unleased_sessions() {
    let worker = LeaseWorker::start("lease-term-restart");
    let plain = worker.ok(
        "terminal",
        "terminal.open",
        json!({
            "cols": 80, "rows": 24, "workspace": worker.env.protocol_workspace(),
            "command": "sleep 25",
        }),
    );
    let (renewed, rg, _) = worker.open_terminal("renewed", 3_000);
    let (original, og, _) = worker.open_terminal("original", 3_000);
    worker.restart();
    let receive = worker.begin_receive("renewed", 500);
    worker.ok(
        "core",
        "worker.operationLease.renew",
        json!({ "leaseId": "renewed", "ttlMs": 60_000 }),
    );
    let state = |id: &str, generation: u64| {
        worker.ok(
            "terminal",
            "terminal.inspect",
            json!({ "terminalId": id, "generation": generation }),
        )["session"]["state"]
            .clone()
    };
    assert_eq!(state(&original, og), "running");
    worker.wait_exited(&original, og);
    assert_eq!(state(&renewed, rg), "running");
    assert_eq!(
        worker.ok(
            "core",
            "worker.operationLease.revoke",
            json!({ "leaseId": "renewed" }),
        )["revoked"],
        true
    );
    worker.wait_exited(&renewed, rg);
    worker.assert_receive_removed(receive);
    assert_eq!(
        state(
            plain["terminalId"].as_str().unwrap(),
            plain["generation"].as_u64().unwrap()
        ),
        "running"
    );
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
    assert_eq!(inspected["session"]["humanControl"], true);
    assert_eq!(inspected["session"]["version"], version + 1);

    worker.wait_exited(&tid, generation);

    for (port, method) in [
        ("core", "worker.operationLease.renew"),
        ("terminal", "terminal.operationLease.renew"),
    ] {
        let reply = worker.rpc(
            port,
            method,
            json!({ "leaseId": lease_id, "ttlMs": 10_000 }),
        );
        assert_eq!(reply["type"], "error");
        assert_eq!(reply["error"]["code"], "worker.leaseExpired");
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
    let reopened = worker.rpc(
        "terminal",
        "terminal.open",
        json!({
            "cols": 80, "rows": 24, "workspace": worker.env.protocol_workspace(),
            "operationLeaseId": lease_id,
        }),
    );
    assert_eq!(
        reopened["error"]["code"], "worker.leaseExpired",
        "{reopened}"
    );
}

#[test]
fn natural_terminal_exit_unbinds_operation_lease() {
    let worker = LeaseWorker::start("lease-natural-exit");
    let lease_id = "lease-natural-exit";
    let opened = worker.ok(
        "terminal",
        "terminal.open",
        json!({
            "cols": 80, "rows": 24, "workspace": worker.env.protocol_workspace(),
            "command": "exit 0", "operationLeaseId": lease_id, "leaseTtlMs": 60_000,
        }),
    );
    let tid = opened["terminalId"].as_str().unwrap();
    let generation = opened["generation"].as_u64().unwrap();
    worker.wait_exited(tid, generation);

    let reply = worker.rpc(
        "core",
        "worker.operationLease.renew",
        json!({ "leaseId": lease_id, "ttlMs": 60_000 }),
    );
    assert_eq!(reply["type"], "error", "{reply}");
    assert_eq!(reply["error"]["code"], "worker.leaseExpired", "{reply}");
}

#[test]
fn host_only_revoke_split_renew_and_ipc_failure_prevent_split_brain() {
    let worker = LeaseWorker::start("lease-split-brain");
    let host_socket = worker
        .env
        .socket_file(worker.instance)
        .with_file_name("process.sock");

    // 1. renew: Process Host reporting worker.leaseExpired expires & cleans up local lease.
    let (_tid, _gen, _) = worker.open_terminal("split-renew", 60_000);
    let recv_split = worker.begin_receive("split-renew", 60_000);
    let handshake = host_rpc(&host_socket, "process.handshake", json!({}))["result"].clone();
    let host_gen = handshake["generation"].as_str().unwrap().to_string();
    let revoked_on_host = host_rpc(
        &host_socket,
        "process.v1.terminalLeaseRevoke",
        json!({ "generation": host_gen, "leaseId": "split-renew", "owner": null }),
    );
    assert_eq!(revoked_on_host["ok"], true, "{revoked_on_host}");
    assert_eq!(revoked_on_host["result"], true, "{revoked_on_host}");

    let renew_reply = worker.rpc(
        "core",
        "worker.operationLease.renew",
        json!({ "leaseId": "split-renew", "ttlMs": 60_000 }),
    );
    assert_eq!(renew_reply["type"], "error", "{renew_reply}");
    assert_eq!(
        renew_reply["error"]["code"], "worker.leaseExpired",
        "{renew_reply}"
    );
    worker.assert_receive_removed(recv_split);

    // 2. revoke: host-only lease (`hosted == true`) tombstones locally on Worker.
    let (_tid2, _gen2, _) = worker.open_terminal("host-only", 60_000);
    worker.restart();
    assert_eq!(
        worker.ok(
            "core",
            "worker.operationLease.revoke",
            json!({ "leaseId": "host-only" }),
        )["revoked"],
        true
    );
    let retired = host_rpc(
        &host_socket,
        "process.v1.retire",
        json!({ "generation": host_gen }),
    );
    assert_eq!(retired["ok"], true, "{retired}");
    let deadline = Instant::now() + Duration::from_secs(5);
    while host_socket.exists() && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(20));
    }
    let reuse = worker.rpc(
        "artifact",
        "artifact.receive.begin",
        json!({
            "workspace": worker.env.protocol_workspace(), "targetPath": "./host-only.bin",
            "operationLeaseId": "host-only", "leaseTtlMs": 60_000,
            "descriptor": {
                "type": "file", "name": "host-only.bin", "mediaType": "application/octet-stream",
                "payloadBytes": 0, "payloadBlake3": blake3::hash(b"").to_hex().to_string(),
            },
        }),
    );
    assert_eq!(reuse["type"], "error", "{reuse}");
    assert_eq!(reuse["error"]["code"], "worker.leaseExpired", "{reuse}");

    // 3. revoke: Process Host IPC failure still revokes local lease & runs cleanup callbacks.
    let _ = worker.ok(
        "terminal",
        "terminal.open",
        json!({
            "cols": 80, "rows": 24, "workspace": worker.env.protocol_workspace(),
            "command": "sleep 60",
        }),
    );
    let recv_ipc = worker.begin_receive("ipc-fail", 60_000);
    std::fs::remove_file(&host_socket).unwrap();
    let revoke_reply = worker.rpc(
        "core",
        "worker.operationLease.revoke",
        json!({ "leaseId": "ipc-fail" }),
    );
    assert_eq!(revoke_reply["type"], "error", "{revoke_reply}");
    assert_eq!(
        revoke_reply["error"]["code"], "process.hostFailed",
        "{revoke_reply}"
    );
    worker.assert_receive_removed(recv_ipc);
    // Wait for orphaned Process Host to self-retire, then verify local tombstone holds.
    let lock_file = worker
        .env
        .instance_root(worker.instance)
        .join("state")
        .join("process-host.lock");
    let wait_retire = Instant::now() + Duration::from_secs(5);
    while Instant::now() < wait_retire {
        let retry = worker.rpc(
            "artifact",
            "artifact.receive.begin",
            json!({
                "workspace": worker.env.protocol_workspace(), "targetPath": "./ipc-fail.bin",
                "operationLeaseId": "ipc-fail", "leaseTtlMs": 60_000,
                "descriptor": {
                    "type": "file", "name": "ipc-fail.bin", "mediaType": "application/octet-stream",
                    "payloadBytes": 0, "payloadBlake3": blake3::hash(b"").to_hex().to_string(),
                },
            }),
        );
        if retry["error"]["code"] == "worker.leaseExpired" {
            return;
        }
        assert!(
            lock_file.exists() || retry["error"]["code"] == "worker.leaseExpired",
            "{retry}"
        );
        std::thread::sleep(Duration::from_millis(25));
    }
    panic!("local tombstone for ipc-fail did not take effect");
}

#[test]
fn blocking_host_ipc_does_not_block_unrelated_lease_operations() {
    let worker = LeaseWorker::start("lease-nonblocking");
    let _ = worker.ok(
        "terminal",
        "terminal.open",
        json!({
            "cols": 80, "rows": 24, "workspace": worker.env.protocol_workspace(),
            "command": "sleep 60",
        }),
    );
    let host_socket = worker
        .env
        .socket_file(worker.instance)
        .with_file_name("process.sock");
    let host_pid = host_rpc(&host_socket, "process.handshake", json!({}))["result"]["pid"]
        .as_i64()
        .unwrap() as i32;

    let recv_target = worker.begin_receive("target", 60_000);
    let recv_other = worker.ok(
        "artifact",
        "artifact.receive.begin",
        json!({
            "workspace": worker.env.protocol_workspace(), "targetPath": "./other.bin",
            "operationLeaseId": "other", "leaseTtlMs": 60_000,
            "descriptor": {
                "type": "file", "name": "other.bin", "mediaType": "application/octet-stream",
                "payloadBytes": 0, "payloadBlake3": blake3::hash(b"").to_hex().to_string(),
            },
        }),
    )["receiveId"]
        .clone();

    // Pause Process Host so `renew("target")` blocks inside Process Host IPC.
    // SAFETY: sending SIGSTOP to our test Process Host PID pauses it temporarily.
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

        // Finishing an unrelated leased receive acquires the lease registry lock
        // and must complete promptly while `renew("target")` is blocked in IPC.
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
        let renew_reply = renew_thread.join().unwrap();
        assert_eq!(renew_reply["type"], "reply", "{renew_reply}");
    });
    worker.ok(
        "artifact",
        "artifact.receive.finish",
        json!({ "receiveId": recv_target }),
    );
}
