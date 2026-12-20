#![cfg(unix)]

mod support;

use std::time::{Duration, Instant};

use serde_json::{Value, json};
use support::TestEnv;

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
        self.env.json_command(&["stop", "--instance", self.instance]);
        self.env.json_command(&["start", "--instance", self.instance]);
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
        self.ok("artifact", "artifact.receive.begin", json!({
            "workspace": self.env.protocol_workspace(), "targetPath": "./lease.bin",
            "operationLeaseId": lease_id, "leaseTtlMs": ttl_ms,
            "descriptor": {
                "type": "file", "name": "lease.bin", "mediaType": "application/octet-stream",
                "payloadBytes": 0, "payloadBlake3": blake3::hash(b"").to_hex().to_string(),
            },
        }))["receiveId"].clone()
    }

    fn assert_receive_removed(&self, id: Value) {
        let reply = self.rpc("artifact", "artifact.receive.finish", json!({ "receiveId": id }));
        assert_eq!(reply["error"]["code"], "artifact.receiveNotFound", "{reply}");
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
        "terminal", "terminal.open",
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
        "core", "worker.operationLease.renew",
        json!({ "leaseId": "renewed", "ttlMs": 60_000 }),
    );
    let state = |id: &str, generation: u64| {
        worker.ok(
            "terminal", "terminal.inspect",
            json!({ "terminalId": id, "generation": generation }),
        )["session"]["state"].clone()
    };
    assert_eq!(state(&original, og), "running");
    worker.wait_exited(&original, og);
    assert_eq!(state(&renewed, rg), "running");
    assert_eq!(worker.ok(
        "core", "worker.operationLease.revoke", json!({ "leaseId": "renewed" }),
    )["revoked"], true);
    worker.wait_exited(&renewed, rg);
    worker.assert_receive_removed(receive);
    assert_eq!(state(plain["terminalId"].as_str().unwrap(), plain["generation"].as_u64().unwrap()), "running");
}

#[test]
fn shortening_a_shared_lease_expires_both_worker_and_host_registrations() {
    let worker = LeaseWorker::start("lease-mixed");
    let receive = worker.begin_receive("mixed", 60_000);
    let (tid, generation, _) = worker.open_terminal("mixed", 60_000);
    worker.ok(
        "terminal", "terminal.operationLease.renew",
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
    let reopened = worker.rpc("terminal", "terminal.open", json!({
        "cols": 80, "rows": 24, "workspace": worker.env.protocol_workspace(),
        "operationLeaseId": lease_id,
    }));
    assert_eq!(reopened["error"]["code"], "worker.leaseExpired", "{reopened}");
}
