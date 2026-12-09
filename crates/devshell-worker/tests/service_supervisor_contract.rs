use std::process::{Command, Stdio};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::Value;

fn worker_bin() -> &'static str {
    env!("CARGO_BIN_EXE_devshell-worker")
}

fn query_status(home: &std::path::Path, instance: &str) -> Option<Value> {
    let out = Command::new(worker_bin())
        .args(["status", "--instance", instance])
        .env("PORTABLE_DEVSHELL_HOME", home)
        .output()
        .ok()?;
    if !out.status.success() {
        return None;
    }
    serde_json::from_slice(&out.stdout).ok()
}

fn wait_for_running_pid(
    home: &std::path::Path,
    instance: &str,
    exclude_pid: Option<u64>,
    timeout: Duration,
) -> u64 {
    let deadline = Instant::now() + timeout;
    loop {
        if let Some(status) = query_status(home, instance)
            && status.get("running").and_then(Value::as_bool) == Some(true)
            && let Some(pid) = status.get("pid").and_then(Value::as_u64)
            && exclude_pid != Some(pid)
        {
            return pid;
        }
        assert!(
            Instant::now() < deadline,
            "timed out waiting for running worker daemon (exclude_pid={exclude_pid:?})"
        );
        thread::sleep(Duration::from_millis(100));
    }
}

fn force_kill_pid(pid: u64) {
    #[cfg(unix)]
    {
        let status = Command::new("kill")
            .args(["-9", &pid.to_string()])
            .status()
            .expect("spawn kill -9");
        assert!(status.success(), "kill -9 {pid} failed");
    }
    #[cfg(windows)]
    {
        let status = Command::new("taskkill")
            .args(["/F", "/PID", &pid.to_string()])
            .status()
            .expect("spawn taskkill");
        assert!(status.success(), "taskkill /F /PID {pid} failed");
    }
}

#[test]
fn service_supervisor_restarts_crashed_worker_and_exits_cleanly_on_user_stop() {
    let home = tempfile::tempdir().expect("tempdir");
    let instance = "sup-crash-test";

    let mut supervisor = Command::new(worker_bin())
        .args([
            "_service-run",
            "--instance",
            instance,
            "--home",
            &home.path().display().to_string(),
        ])
        .env("DEVSHELL_WORKER_SUPERVISOR_POLL_MS", "100")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("spawn _service-run");

    // 1. Supervisor starts the Worker daemon cleanly via --home (without PORTABLE_DEVSHELL_HOME in env).
    let pid1 = wait_for_running_pid(home.path(), instance, None, Duration::from_secs(10));
    let config_path = home.path().join(instance).join("config.toml");
    let original_config = std::fs::read(&config_path).expect("instance config");

    // 2. Simulate an unexpected Worker crash (SIGKILL / taskkill /F).
    force_kill_pid(pid1);

    // 3. Supervisor detects the crash and automatically restarts a new healthy Worker daemon.
    let pid2 = wait_for_running_pid(home.path(), instance, Some(pid1), Duration::from_secs(10));
    assert_ne!(pid1, pid2);

    // 4. Intentional user stop causes the supervisor to exit cleanly with code 0 without restarting.
    let stop_out = Command::new(worker_bin())
        .args(["stop", "--instance", instance])
        .env("PORTABLE_DEVSHELL_HOME", home.path())
        .output()
        .expect("run stop");
    assert!(
        stop_out.status.success(),
        "devshell-worker stop failed: {}",
        String::from_utf8_lossy(&stop_out.stderr)
    );

    let deadline = Instant::now() + Duration::from_secs(8);
    let exit_status = loop {
        if let Some(status) = supervisor.try_wait().expect("try_wait supervisor") {
            break status;
        }
        if Instant::now() >= deadline {
            let _ = supervisor.kill();
            panic!("supervisor did not exit cleanly after devshell-worker stop");
        }
        thread::sleep(Duration::from_millis(100));
    };
    assert!(
        exit_status.success(),
        "expected supervisor exit 0 after user stop, got {exit_status:?}"
    );

    // Confirm daemon stayed stopped.
    let final_status = query_status(home.path(), instance).expect("final status");
    assert_eq!(
        final_status.get("running").and_then(Value::as_bool),
        Some(false)
    );

    // A fresh activation by the native manager (e.g. at next login) resumes
    // the same Instance without a new enrollment or configuration rewrite.
    let mut resumed = Command::new(worker_bin())
        .args(["_service-run", "--instance", instance, "--home"])
        .arg(home.path())
        .env("DEVSHELL_WORKER_SUPERVISOR_POLL_MS", "100")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .expect("restart service supervisor");
    wait_for_running_pid(home.path(), instance, Some(pid2), Duration::from_secs(10));
    assert_eq!(std::fs::read(&config_path).unwrap(), original_config);
    let stop_out = Command::new(worker_bin())
        .args(["stop", "--instance", instance])
        .env("PORTABLE_DEVSHELL_HOME", home.path())
        .output()
        .expect("stop resumed worker");
    assert!(stop_out.status.success());
    let deadline = Instant::now() + Duration::from_secs(8);
    loop {
        if let Some(status) = resumed.try_wait().expect("wait resumed supervisor") {
            assert!(status.success());
            break;
        }
        if Instant::now() >= deadline {
            let _ = resumed.kill();
            panic!("resumed supervisor did not exit cleanly");
        }
        thread::sleep(Duration::from_millis(100));
    }
}
