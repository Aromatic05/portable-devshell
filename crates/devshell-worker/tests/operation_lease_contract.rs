#![cfg(unix)]

mod support;

use std::time::{Duration, Instant};

use serde_json::{Value, json};
use support::TestEnv;

fn start_worker(instance: &str) -> TestEnv {
    let env = TestEnv::new();
    env.json_command(&["start", "--instance", instance]);
    env
}

fn rpc_request(env: &TestEnv, instance: &str, port: &str, method: &str, message: Value) -> Value {
    env.rpc(
        instance,
        port,
        &json!({
            "protocol": "rpc",
            "type": "request",
            "id": uuid::Uuid::new_v4().to_string(),
            "method": method,
            "message": message,
        }),
    )
}

fn rpc_ok(env: &TestEnv, instance: &str, port: &str, method: &str, message: Value) -> Value {
    let reply = rpc_request(env, instance, port, method, message);
    assert_eq!(reply["type"], "reply", "{port}/{method}: {reply}");
    reply["message"].clone()
}

fn wait_terminal_exited(env: &TestEnv, instance: &str, terminal_id: &str, generation: u64) {
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        let inspected = rpc_ok(
            env,
            instance,
            "terminal",
            "terminal.inspect",
            json!({ "terminalId": terminal_id, "generation": generation }),
        );
        if inspected["session"]["state"] == "exited" {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "terminal {terminal_id} did not exit before deadline: {inspected}"
        );
        std::thread::sleep(Duration::from_millis(25));
    }
}

#[test]
fn terminal_open_with_operation_lease_expires_and_kills_controlled_terminal() {
    let instance = "lease-term-ctrl";
    let env = start_worker(instance);
    let lease_id = "lease-controlled-terminal";

    let opened = rpc_ok(
        &env,
        instance,
        "terminal",
        "terminal.open",
        json!({
            "cols": 80,
            "rows": 24,
            "workspace": env.protocol_workspace(),
            "command": "sleep 60",
            "operationLeaseId": lease_id,
            "leaseTtlMs": 400,
        }),
    );
    let terminal_id = opened["terminalId"].as_str().unwrap().to_string();
    let generation = opened["generation"].as_u64().unwrap();
    let version = opened["version"].as_u64().unwrap();

    // Acquire controller ownership and resize (bumping version) to ensure lease expiry
    // still kills the terminal reliably despite active controller + version change.
    let controlled = rpc_ok(
        &env,
        instance,
        "terminal",
        "terminal.control",
        json!({
            "terminalId": terminal_id,
            "generation": generation,
            "controller": null,
        }),
    );
    let controller = controlled["controller"].as_str().unwrap().to_string();
    rpc_ok(
        &env,
        instance,
        "terminal",
        "terminal.resize",
        json!({
            "terminalId": terminal_id,
            "generation": generation,
            "version": version,
            "clientSeq": 1,
            "controller": controller,
            "cols": 100,
            "rows": 30,
        }),
    );
    let inspected = rpc_ok(
        &env,
        instance,
        "terminal",
        "terminal.inspect",
        json!({ "terminalId": terminal_id, "generation": generation }),
    );
    assert_eq!(inspected["session"]["humanControl"], true);
    assert_eq!(inspected["session"]["version"], version + 1);

    // Wait for the lease to expire and verify the controlled terminal is killed.
    wait_terminal_exited(&env, instance, &terminal_id, generation);

    // Expired lease cannot be renewed on core or terminal ports.
    let renew_core = rpc_request(
        &env,
        instance,
        "core",
        "worker.operationLease.renew",
        json!({ "leaseId": lease_id, "ttlMs": 10_000 }),
    );
    assert_eq!(renew_core["type"], "error");
    assert_eq!(renew_core["error"]["code"], "worker.leaseExpired");

    let renew_term = rpc_request(
        &env,
        instance,
        "terminal",
        "terminal.operationLease.renew",
        json!({ "leaseId": lease_id, "ttlMs": 10_000 }),
    );
    assert_eq!(renew_term["type"], "error");
    assert_eq!(renew_term["error"]["code"], "worker.leaseExpired");
}

#[test]
fn terminal_kill_releases_only_its_own_registration_on_shared_lease() {
    let instance = "lease-term-kill";
    let env = start_worker(instance);
    let lease_id = "lease-shared-terminals";

    let open_one = rpc_ok(
        &env,
        instance,
        "terminal",
        "terminal.open",
        json!({
            "cols": 80,
            "rows": 24,
            "workspace": env.protocol_workspace(),
            "command": "sleep 60",
            "operationLeaseId": lease_id,
            "leaseTtlMs": 60_000,
        }),
    );
    let open_two = rpc_ok(
        &env,
        instance,
        "terminal",
        "terminal.open",
        json!({
            "cols": 80,
            "rows": 24,
            "workspace": env.protocol_workspace(),
            "command": "sleep 60",
            "operationLeaseId": lease_id,
            "leaseTtlMs": 60_000,
        }),
    );
    let t1 = open_one["terminalId"].as_str().unwrap().to_string();
    let g1 = open_one["generation"].as_u64().unwrap();
    let v1 = open_one["version"].as_u64().unwrap();
    let t2 = open_two["terminalId"].as_str().unwrap().to_string();
    let g2 = open_two["generation"].as_u64().unwrap();

    // Kill terminal 1 via terminal.kill; this releases ONLY terminal 1's registration.
    rpc_ok(
        &env,
        instance,
        "terminal",
        "terminal.kill",
        json!({
            "terminalId": t1,
            "generation": g1,
            "version": v1,
            "clientSeq": 1,
        }),
    );
    wait_terminal_exited(&env, instance, &t1, g1);

    // Lease must still be active for terminal 2.
    let renewed = rpc_ok(
        &env,
        instance,
        "terminal",
        "terminal.operationLease.renew",
        json!({ "leaseId": lease_id, "ttlMs": 60_000 }),
    );
    assert_eq!(renewed["leaseId"], lease_id);

    // Revoking the shared lease kills terminal 2.
    let revoked = rpc_ok(
        &env,
        instance,
        "terminal",
        "terminal.operationLease.revoke",
        json!({ "leaseId": lease_id }),
    );
    assert_eq!(revoked["revoked"], true);
    wait_terminal_exited(&env, instance, &t2, g2);
}
