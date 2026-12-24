#[path = "support/endpoint.rs"]
mod endpoint;
mod support;

use std::fs;
use std::io::Read;
use std::path::Path;
#[cfg(windows)]
use std::process::Command;
use std::process::Stdio;
use std::time::{Duration, Instant};

use base64::{Engine as _, engine::general_purpose::STANDARD as BASE64};
use endpoint::{TransportEndpointReader, TransportEndpointWriter, TransportSession};
use serde_json::{Value, json};
use support::TestEnv;

fn run_bin_json(env: &TestEnv, bin: &Path, args: &[&str]) -> Value {
    let out = env
        .std_command_for(bin)
        .current_dir(env.workspace())
        .args(args)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "{}",
        String::from_utf8_lossy(&out.stderr)
    );
    serde_json::from_slice(&out.stdout).unwrap()
}

fn cmd_json(cmd: &mut assert_cmd::Command, args: &[&str]) -> Value {
    let stdout = cmd
        .args(args)
        .assert()
        .success()
        .get_output()
        .stdout
        .clone();
    serde_json::from_slice(&stdout).unwrap()
}

fn ws_tool(env: &TestEnv, instance: &str, id: &str, method: &str, input: Value) -> Value {
    env.rpc_req(
        instance,
        "tool",
        id,
        method,
        json!({ "input": input, "context": { "workspace": env.workspace() } }),
    )
}

fn ws_tool_ok(env: &TestEnv, instance: &str, id: &str, method: &str, input: Value) -> Value {
    let reply = ws_tool(env, instance, id, method, input);
    assert_eq!(reply["type"], "reply", "{method}: {reply}");
    reply["message"].clone()
}

fn rpc_ok(
    env: &TestEnv,
    instance: &str,
    port: &str,
    id: &str,
    method: &str,
    message: Value,
) -> Value {
    let reply = env.rpc_req(instance, port, id, method, message);
    assert_eq!(reply["type"], "reply", "{method}: {reply}");
    reply["message"].clone()
}

fn rpc_err(
    env: &TestEnv,
    instance: &str,
    port: &str,
    id: &str,
    method: &str,
    message: Value,
    code: &str,
) -> Value {
    let reply = env.rpc_req(instance, port, id, method, message);
    assert_eq!(reply["type"], "error", "{method}: {reply}");
    assert_eq!(reply["error"]["code"], code, "{method}: {reply}");
    reply["error"].clone()
}

fn read_pid(env: &TestEnv, instance: &str) -> i32 {
    fs::read_to_string(env.instance_root(instance).join("state/worker.pid"))
        .unwrap()
        .trim()
        .parse()
        .unwrap()
}

fn assert_runtime_cleaned(env: &TestEnv, instance: &str) {
    assert!(
        !env.instance_root(instance)
            .join("state/worker.pid")
            .exists()
    );
    #[cfg(unix)]
    assert!(!env.socket_file(instance).exists());
}

fn tool_names(env: &TestEnv, instance: &str, id: &str) -> Vec<String> {
    rpc_ok(env, instance, "tool", id, "tools.list", json!({}))["tools"]
        .as_array()
        .unwrap()
        .iter()
        .map(|t| t["name"].as_str().unwrap().to_owned())
        .collect()
}

#[test]
fn start_is_workspace_neutral_and_keeps_config_minimal() {
    let env = TestEnv::new();
    let instance = "aromatic-pc";
    let start = cmd_json(
        env.command().current_dir(env.workspace()),
        &["start", "--instance", instance],
    );
    assert_eq!(
        (&start["ok"], &start["started"]),
        (&json!(true), &json!(true))
    );
    assert!(start.get("workspace").is_none(), "{start}");

    let root = env.instance_root(instance);
    for rel in ["config.toml", "logs/worker.log", "state/worker.pid"] {
        assert!(root.join(rel).exists(), "missing {rel}");
    }
    #[cfg(unix)]
    assert!(env.socket_file(instance).exists());

    let config = fs::read_to_string(root.join("config.toml")).unwrap();
    assert!(config.contains("instance = \"aromatic-pc\""));
    for forbidden in ["workspace", "socket", "pid", "home", "workerPath", "tools"] {
        assert!(
            !config.contains(forbidden),
            "unexpected `{forbidden}` in {config}"
        );
    }

    let status = env.json_command(&["status", "--instance", instance]);
    assert_eq!(
        (&status["state"], &status["running"]),
        (&json!("running"), &json!(true))
    );
    assert!(status.get("workspace").is_none(), "{status}");
    env.stop(instance);
}

#[test]
fn start_reuses_identical_content_from_different_sha_directories() {
    let env = TestEnv::new();
    let instance = "aromatic-worker-upgrade";
    let source = assert_cmd::cargo::cargo_bin("devshell-worker");
    let binary_name = source.file_name().unwrap();
    let old_binary = env.home().join("1".repeat(64)).join(binary_name);
    let new_binary = env.home().join("2".repeat(64)).join(binary_name);
    for bin in [&old_binary, &new_binary] {
        fs::create_dir_all(bin.parent().unwrap()).unwrap();
        fs::copy(&source, bin).unwrap();
    }

    let old_pid = run_bin_json(&env, &old_binary, &["start", "--instance", instance])["pid"]
        .as_u64()
        .unwrap();
    let new_start = run_bin_json(&env, &new_binary, &["start", "--instance", instance]);
    assert_eq!(
        (&new_start["started"], new_start["pid"].as_u64().unwrap()),
        (&json!(false), old_pid)
    );
    let status = run_bin_json(&env, &new_binary, &["status", "--instance", instance]);
    assert_eq!(status["workerSha256"], worker_binary_sha256());
    env.std_command_for(&new_binary)
        .args(["stop", "--instance", instance])
        .status()
        .unwrap();
}

#[cfg(target_os = "linux")]
#[test]
fn start_replaces_same_version_daemon_with_different_content_sha() {
    let env = TestEnv::new();
    let instance = "aromatic-same-version";
    let source = assert_cmd::cargo::cargo_bin("devshell-worker");
    let other = env.home().join(source.file_name().unwrap());
    let mut bytes = fs::read(&source).unwrap();
    bytes.extend_from_slice(b"different build identity");
    fs::copy(&source, &other).unwrap();
    fs::write(&other, bytes).unwrap();

    let started = env.json_command(&["start", "--instance", instance]);
    let replaced = run_bin_json(&env, &other, &["start", "--instance", instance]);
    assert_eq!(replaced["started"], true);
    assert_ne!(replaced["pid"], started["pid"]);
    let status = env.json_command(&["status", "--instance", instance]);
    assert_eq!(status["pid"], replaced["pid"]);
    assert_ne!(status["workerSha256"], worker_binary_sha256());
    env.std_command_for(&other)
        .args(["stop", "--instance", instance])
        .status()
        .unwrap();
}

#[cfg(target_os = "linux")]
#[test]
fn staged_upgrade_starts_installed_inode_and_rejects_expired_ownership() {
    use ring::digest;
    use std::os::unix::fs::{MetadataExt, symlink};

    let env = TestEnv::new();
    let instance = "aromatic-staged-upgrade";
    let source = assert_cmd::cargo::cargo_bin("devshell-worker");
    let home = env.instance_root(instance).parent().unwrap().to_path_buf();
    let target = format!(
        "linux-{}",
        if cfg!(target_arch = "x86_64") {
            "x64"
        } else {
            "arm64"
        }
    );
    let mut old_bytes = fs::read(&source).unwrap();
    old_bytes.extend_from_slice(b"previous build");
    let old_sha: String = digest::digest(&digest::SHA256, &old_bytes)
        .as_ref()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    let old_binary = home
        .join("workers")
        .join(&target)
        .join(&old_sha)
        .join("devshell-worker");
    let staged_binary = home
        .join("workers")
        .join(&target)
        .join(worker_binary_sha256())
        .join("devshell-worker");
    for dir in [
        old_binary.parent().unwrap(),
        staged_binary.parent().unwrap(),
        &home.join("bin"),
    ] {
        fs::create_dir_all(dir).unwrap();
    }
    fs::copy(&source, &old_binary).unwrap();
    fs::write(&old_binary, &old_bytes).unwrap();
    fs::copy(&source, &staged_binary).unwrap();
    let alias = home.join("bin/devshell-worker");
    symlink(&old_binary, &alias).unwrap();

    let old_pid = run_bin_json(&env, &old_binary, &["start", "--instance", instance])["pid"]
        .as_u64()
        .unwrap();
    fs::write(
        env.instance_root(instance).join("state/reverse-generation"),
        "7\n",
    )
    .unwrap();

    for (pid, generation) in [(old_pid + 1, 7), (old_pid, 6)] {
        let expired = env
            .std_command_for(&staged_binary)
            .args([
                "_upgrade-restart",
                "--instance",
                instance,
                "--expected-pid",
                &pid.to_string(),
                "--expected-generation",
                &generation.to_string(),
            ])
            .output()
            .unwrap();
        assert!(!expired.status.success());
        assert!(String::from_utf8_lossy(&expired.stderr).contains("update expired"));
        assert_eq!(fs::canonicalize(&alias).unwrap(), old_binary);
        let status = env.json_command(&["status", "--instance", instance]);
        assert_eq!(
            (&status["pid"], &status["workerSha256"]),
            (&json!(old_pid), &json!(old_sha))
        );
    }

    assert!(!staged_binary.with_extension("sha256").exists());
    let before = fs::metadata(&staged_binary).unwrap();
    let updated = env
        .std_command_for(&staged_binary)
        .args([
            "_upgrade-restart",
            "--instance",
            instance,
            "--expected-pid",
            &old_pid.to_string(),
            "--expected-generation",
            "7",
        ])
        .output()
        .unwrap();
    assert!(
        updated.status.success(),
        "{}",
        String::from_utf8_lossy(&updated.stderr)
    );
    assert_ne!(before.ino(), fs::metadata(&staged_binary).unwrap().ino());
    assert_eq!(fs::canonicalize(&alias).unwrap(), staged_binary);

    let status = env.json_command(&["status", "--instance", instance]);
    assert_eq!(
        (&status["running"], &status["workerSha256"]),
        (&json!(true), &json!(worker_binary_sha256()))
    );
    assert_ne!(status["pid"], old_pid);

    let handshake = rpc_ok(
        &env,
        instance,
        "core",
        "installed-identity",
        "worker.handshake",
        json!({
            "protocolRange": {"min": "1.1.0", "max": "1.1.0"},
            "clientName": "upgrade-contract", "clientVersion": "1.0.0"
        }),
    );
    assert_eq!(
        (&handshake["workerVersion"], &handshake["workerSha256"]),
        (
            &json!(env!("CARGO_PKG_VERSION")),
            &json!(worker_binary_sha256())
        )
    );
    wait_until_process_exits(old_pid as i32);
    env.stop(instance);
}

#[test]
fn handshake_tools_and_bash_run_flow_work_over_framed_rpc() {
    let env = TestEnv::new();
    let instance = "aromatic-server";
    env.start(instance);

    let handshake = rpc_ok(
        &env,
        instance,
        "core",
        "1",
        "worker.handshake",
        json!({
            "protocolRange": { "min": "0.9.0", "max": "1.2.0" },
            "clientName": "portable-devshell", "clientVersion": "0.1.0"
        }),
    );
    assert_eq!(
        (
            &handshake["protocolVersion"],
            &handshake["workerVersion"],
            &handshake["workerSha256"]
        ),
        (
            &json!("1.1.0"),
            &json!(env!("CARGO_PKG_VERSION")),
            &json!(worker_binary_sha256())
        )
    );
    for omitted in ["workspace", "skillsDirectory", "tools"] {
        assert!(handshake.get(omitted).is_none(), "{handshake}");
    }

    let tools = rpc_ok(&env, instance, "tool", "2", "tools.list", json!({}));
    let catalog = tools["tools"].as_array().unwrap();
    let names: Vec<_> = catalog
        .iter()
        .map(|t| t["name"].as_str().unwrap())
        .collect();
    assert_eq!(
        names,
        [
            "bash_run",
            "file_edit",
            "file_glob",
            "file_grep",
            "file_read",
            "task_input",
            "task_inspect",
            "task_manage"
        ]
    );
    for tool in catalog {
        assert!(
            tool["description"].is_string()
                && tool["inputSchema"].is_object()
                && tool["outputSchema"].is_object()
        );
        let serialized = serde_json::to_string(tool).unwrap();
        assert!(
            !serialized.contains("\"format\":\"uint8\"")
                && !serialized.contains("\"format\":\"int64\""),
            "{serialized}"
        );
        let caps = tool["requiredCapabilities"].as_array().unwrap();
        assert!(
            !caps.is_empty()
                && caps
                    .iter()
                    .all(|c| matches!(c.as_str(), Some("read" | "write" | "execute")))
        );
    }
    let find_tool = |name: &str| catalog.iter().find(|t| t["name"] == name).unwrap();

    let bash_schema = find_tool("bash_run");
    assert_eq!(
        bash_schema["inputSchema"]["properties"]["waitMs"]["maximum"],
        3_600_000
    );
    assert!(
        bash_schema["inputSchema"]["properties"]
            .get("pty")
            .is_some()
    );
    for removed in ["timeoutMs", "maxCaptureBytes", "stdin", "keepStdin", "tty"] {
        assert!(
            bash_schema["inputSchema"]["properties"]
                .get(removed)
                .is_none(),
            "bash_run should not expose {removed}"
        );
    }
    assert!(
        bash_schema["inputSchema"]["required"]
            .as_array()
            .is_some_and(|r| r.iter().any(|f| f == "command") && !r.iter().any(|f| f == "waitMs"))
    );
    assert_eq!(
        bash_schema["inputSchema"]["properties"]["command"]["minLength"],
        1
    );
    let desc = bash_schema["description"].as_str().unwrap();
    for field in ["task_input", "waitMs", "file_read"] {
        assert!(desc.contains(field));
    }
    assert_eq!(
        bash_schema["_meta"]["devshell"]["mcp"]["title"],
        "Run shell command"
    );

    let task_input = find_tool("task_input");
    assert_eq!(task_input["inputSchema"]["required"], json!(["task"]));
    assert_eq!(
        task_input["inputSchema"]["properties"]["input"]["items"]["type"],
        "string"
    );
    assert!(task_input["inputSchema"]["properties"].get("eof").is_none());
    for f in ["task", "input", "literal", "cursor", "waitMs", "untilExit"] {
        assert!(
            task_input["inputSchema"]["properties"].get(f).is_some(),
            "task_input missing {f}"
        );
    }
    for f in [
        "task",
        "cursor",
        "waitReason",
        "stdout",
        "stderr",
        "untilExit",
    ] {
        assert!(
            task_input["outputSchema"]["properties"].get(f).is_some(),
            "task_input output missing {f}"
        );
    }

    let task_inspect = find_tool("task_inspect");
    assert_eq!(task_inspect["inputSchema"]["required"], json!(["task"]));
    assert!(
        task_inspect["inputSchema"]["properties"]
            .get("terminal")
            .is_none()
    );
    for f in [
        "task",
        "state",
        "humanControl",
        "seq",
        "rows",
        "cols",
        "cursorRow",
        "cursorCol",
        "alternateScreen",
        "text",
    ] {
        assert!(
            task_inspect["outputSchema"]["properties"].get(f).is_some(),
            "task_inspect output missing {f}"
        );
    }
    for o in ["formatted", "restore"] {
        assert!(
            task_inspect["outputSchema"]["properties"].get(o).is_none(),
            "task_inspect should omit {o}"
        );
    }

    let task_manage = find_tool("task_manage");
    assert_eq!(task_manage["inputSchema"]["required"], json!(["command"]));
    for f in ["command", "task", "name", "cwd"] {
        assert!(
            task_manage["inputSchema"]["properties"].get(f).is_some(),
            "task_manage missing {f}"
        );
    }
    for o in ["shell", "cols", "rows"] {
        assert!(
            task_manage["inputSchema"]["properties"].get(o).is_none(),
            "task_manage should omit {o}"
        );
    }

    assert_eq!(
        find_tool("file_edit")["inputSchema"]["properties"]["changes"]["minLength"],
        1
    );
    let file_read = find_tool("file_read");
    assert_eq!(file_read["inputSchema"]["required"], json!(["files"]));
    assert!(
        file_read["inputSchema"]["properties"]["files"].is_object()
            && file_read["outputSchema"]["properties"]["files"].is_object()
    );
    assert_eq!(
        file_read["inputSchema"]["properties"]["files"]["minItems"],
        1
    );
    for o in ["path", "view", "selector"] {
        assert!(file_read["inputSchema"]["properties"].get(o).is_none());
    }
    let file_glob = find_tool("file_glob");
    assert_eq!(
        (
            &file_glob["inputSchema"]["properties"]["patterns"]["minItems"],
            &file_glob["inputSchema"]["properties"]["cursor"]["minLength"]
        ),
        (&json!(1), &json!(1))
    );
    let file_grep = find_tool("file_grep");
    assert_eq!(
        (
            &file_grep["inputSchema"]["properties"]["pattern"]["minLength"],
            &file_grep["inputSchema"]["properties"]["paths"]["minItems"],
            &file_grep["inputSchema"]["properties"]["cursor"]["minLength"]
        ),
        (&json!(1), &json!(1), &json!(1))
    );
    for retired in [
        "file_find",
        "file_info",
        "file_search",
        "tmux_run",
        "tmux_read",
        "tmux_input",
        "tmux_manage",
        "tmux_inspect",
        "task_read",
    ] {
        assert!(!names.contains(&retired));
    }

    #[cfg(unix)]
    let command = "printf ready";
    #[cfg(windows)]
    let command = "[Console]::Out.Write('ready')";

    rpc_err(
        &env,
        instance,
        "tool",
        "missing-workspace",
        "bash_run",
        json!({
            "input": { "command": command }, "context": { "ctxId": "ctx-explicit", "source": "mcp" }
        }),
        "rpc.invalidContext",
    );

    let bash_run = ws_tool_ok(
        &env,
        instance,
        "3",
        "bash_run",
        json!({ "command": command }),
    );
    assert_eq!(
        (
            &bash_run["exitCode"],
            &bash_run["termination"],
            &bash_run["stdoutTruncated"],
            &bash_run["stderrTruncated"],
            &bash_run["stdout"]
        ),
        (
            &json!(0),
            &json!("exited"),
            &json!(false),
            &json!(false),
            &json!("ready")
        )
    );
    assert!(bash_run.get("timedOut").is_none() && bash_run.get("artifactWarnings").is_none());

    assert_eq!(
        env.json_command(&["stop", "--instance", instance])["stopped"],
        true
    );
    let status = env.json_command(&["status", "--instance", instance]);
    assert_eq!(
        (&status["state"], &status["running"]),
        (&json!("stopped"), &json!(false))
    );
    assert!(status.get("workspace").is_none(), "{status}");
}

#[test]
fn file_glob_serialized_page_budget_preserves_every_continuation_entry() {
    let env = TestEnv::new();
    let instance = "aromatic-glob-page-budget";
    for i in 0..120 {
        env.write(
            &format!("budget-glob/entry-{i:03}-{}.txt", "a".repeat(90)),
            "present",
        );
    }
    env.start(instance);

    let mut cursor: Option<String> = None;
    let mut received = std::collections::BTreeSet::new();
    let mut pages = 0;
    loop {
        pages += 1;
        assert!(pages <= 20, "pagination must eventually terminate");
        let input = match cursor.as_deref() {
            Some(next) => json!({"cursor": next}),
            None => json!({"patterns": ["budget-glob/*.txt"]}),
        };
        let output = ws_tool_ok(&env, instance, &format!("glob-{pages}"), "file_glob", input);
        assert!(
            serde_json::to_vec(&output).unwrap().len() <= 6 * 1024,
            "file_glob pagination exceeded the default MCP model budget"
        );
        for entry in output["entries"].as_array().unwrap() {
            assert!(
                received.insert(entry["path"].as_str().unwrap().to_owned()),
                "duplicate path over continued file_glob pages"
            );
        }
        cursor = output["nextCursor"].as_str().map(str::to_owned);
        if cursor.is_none() {
            break;
        }
    }
    assert!(pages > 1, "large directory must produce more than one page");
    assert_eq!(
        received.len(),
        120,
        "no file entries can be lost between pages"
    );
    env.stop(instance);
}

#[test]
fn bash_run_accepts_bare_workspace_relative_cwd() {
    let env = TestEnv::new();
    let instance = "aromatic-bash-bare-cwd";
    env.write("root-marker.txt", "root");
    env.write("extensions/stats/marker.txt", "inside");
    env.start(instance);

    #[cfg(unix)]
    let (cmd, root_cmd) = (
        "test -f marker.txt && printf ready",
        "test -f root-marker.txt && printf root",
    );
    #[cfg(windows)]
    let (cmd, root_cmd) = (
        "if (Test-Path marker.txt) { [Console]::Out.Write('ready') } else { exit 7 }",
        "if (Test-Path root-marker.txt) { [Console]::Out.Write('root') } else { exit 7 }",
    );

    let sub = env.tool_ok(
        instance,
        "bare-cwd",
        "ctx-bare-cwd",
        "bash_run",
        json!({ "command": cmd, "cwd": "extensions/stats" }),
    );
    assert_eq!(
        (&sub["exitCode"], &sub["stdout"]),
        (&json!(0), &json!("ready"))
    );
    let root = env.tool_ok(
        instance,
        "dot-cwd",
        "ctx-dot-cwd",
        "bash_run",
        json!({ "command": root_cmd, "cwd": "." }),
    );
    assert_eq!(root["stdout"], "root");
    let home = env.tool_err(
        instance,
        "home-cwd",
        "ctx-home-cwd",
        "bash_run",
        json!({ "command": cmd, "cwd": "~/extensions/stats" }),
    );
    assert_eq!(home["code"], "bash.invalidCwd");
    env.stop(instance);
}

#[test]
fn handshake_rejects_unsupported_protocol_versions() {
    let env = TestEnv::new();
    let instance = "aromatic-lab";
    env.start(instance);

    let err = rpc_err(
        &env,
        instance,
        "core",
        "4",
        "worker.handshake",
        json!({ "protocolRange": { "min": "1.2.0", "max": "2.0.0" } }),
        "worker.protocolVersionUnsupported",
    );
    assert_eq!(
        (&err["retryable"], &err["details"]["workerProtocolVersion"]),
        (&json!(false), &json!("1.1.0"))
    );
    let legacy = rpc_ok(
        &env,
        instance,
        "core",
        "5",
        "worker.handshake",
        json!({ "protocolRange": { "min": "1.0.0", "max": "1.0.0" } }),
    );
    assert_eq!(legacy["protocolVersion"], "1.0.0");
    env.stop(instance);
}

#[cfg(unix)]
#[test]
fn workspace_temporary_storage_migrates_to_managed_scratch_and_recovers_after_workspace_loss() {
    let env = TestEnv::new();
    let instance = "aromatic-context-temp";
    let link = env.context_temp_link();
    fs::create_dir_all(&link).unwrap();
    fs::write(link.join("legacy-data"), b"discardable").unwrap();
    env.start(instance);

    let prepare = |id: &str| {
        let msg = rpc_ok(
            &env,
            instance,
            "core",
            id,
            "workspace.prepare",
            json!({ "workspace": env.protocol_workspace() }),
        );
        std::path::PathBuf::from(msg["temporaryDirectory"].as_str().unwrap())
    };
    let first_tmp = prepare("workspace-prepare-1");
    assert!(
        fs::symlink_metadata(&link)
            .unwrap()
            .file_type()
            .is_symlink()
    );
    let target = fs::read_link(&link).unwrap();
    assert!(
        first_tmp.starts_with(&link)
            && first_tmp
                .canonicalize()
                .unwrap()
                .starts_with(target.canonicalize().unwrap())
    );

    fs::remove_dir_all(first_tmp.parent().unwrap().canonicalize().unwrap()).unwrap();
    let second_tmp = prepare("workspace-prepare-2");
    assert!(
        second_tmp.starts_with(&link)
            && second_tmp
                .canonicalize()
                .unwrap()
                .starts_with(target.canonicalize().unwrap())
    );
    env.stop(instance);
}

#[cfg(target_os = "linux")]
#[test]
fn workspace_temporary_storage_without_xdg_runtime_uses_tmpfs() {
    let env = TestEnv::new();
    let instance = "aromatic-context-temp-fallback";
    env.command_without_runtime_dir()
        .current_dir(env.workspace())
        .args(["start", "--instance", instance])
        .assert()
        .success();
    let prepared = env.rpc_without_runtime_dir(
        instance,
        "core",
        &json!({
            "protocol": "rpc", "type": "request", "id": "workspace-prepare-no-xdg",
            "method": "workspace.prepare", "message": { "workspace": env.protocol_workspace() }
        }),
    );
    assert_eq!(prepared["type"], "reply");
    let target = fs::read_link(env.context_temp_link()).unwrap();
    assert!(target.starts_with("/tmp") || target.starts_with("/dev/shm"));
    assert_eq!(
        nix::sys::statfs::statfs(&target).unwrap().filesystem_type(),
        nix::sys::statfs::TMPFS_MAGIC
    );
    assert!(
        Path::new(prepared["message"]["temporaryDirectory"].as_str().unwrap())
            .canonicalize()
            .unwrap()
            .starts_with(target.canonicalize().unwrap())
    );
    env.command_without_runtime_dir()
        .args(["stop", "--instance", instance])
        .assert()
        .success();
}

#[test]
fn bash_run_returns_success_for_timeout_and_capture_truncation() {
    let env = TestEnv::new();
    let instance = "aromatic-timeout";
    env.start(instance);

    #[cfg(unix)]
    let (timeout_cmd, out_cmd, exact_cmd, medium_cmd, recovery_cmd, compact_cmd) = (
        "sleep 1",
        "head -c 5242880 /dev/zero | tr '\\000' x",
        "awk 'BEGIN { for (i = 0; i < 128; i++) printf \"x\" }'",
        r#"awk 'BEGIN { printf "\n\n"; for (i = 1; i <= 800; i++) print "line-" i }'"#,
        "awk 'BEGIN { for (i = 1; i <= 4000; i++) printf \"line-%04d\\n\", i }'",
        "printf compact",
    );
    #[cfg(windows)]
    let (timeout_cmd, out_cmd, exact_cmd, medium_cmd, recovery_cmd, compact_cmd) = (
        "Start-Sleep -Seconds 1",
        "[Console]::Out.Write([string]::new([char]'x', 5242880))",
        "[Console]::Out.Write([string]::new([char]'x', 128))",
        "[Console]::Out.WriteLine(); [Console]::Out.WriteLine(); 1..800 | ForEach-Object { [Console]::Out.WriteLine(('line-{0}' -f $_)) }",
        "1..4000 | ForEach-Object { [Console]::Out.WriteLine(('line-{0:D4}' -f $_)) }",
        "[Console]::Out.Write('compact')",
    );

    let default_ok = ws_tool_ok(
        &env,
        instance,
        "5-required",
        "bash_run",
        json!({ "command": "true" }),
    );
    assert_eq!(
        (&default_ok["exitCode"], &default_ok["termination"]),
        (&json!(0), &json!("exited"))
    );

    let wait_expired = ws_tool_ok(
        &env,
        instance,
        "5",
        "bash_run",
        json!({ "command": timeout_cmd, "waitMs": 10 }),
    );
    assert_eq!(
        (&wait_expired["termination"], &wait_expired["waitReason"]),
        (&json!("running"), &json!("timeout"))
    );
    assert!(wait_expired.get("exitCode").is_none());
    assert!(
        wait_expired["cursor"]
            .as_str()
            .is_some_and(|c| c.starts_with("tc3_"))
    );
    ws_tool_ok(
        &env,
        instance,
        "5-close",
        "task_manage",
        json!({ "command": "close", "task": wait_expired["task"]["id"] }),
    );

    let too_long = ws_tool(
        &env,
        instance,
        "5-limit",
        "bash_run",
        json!({ "command": "true", "waitMs": 3_600_001 }),
    );
    assert_eq!(
        (&too_long["type"], &too_long["error"]["code"]),
        (&json!("error"), &json!("tool.invalidArguments"))
    );
    assert!(
        too_long["error"]["message"]
            .as_str()
            .unwrap()
            .contains("3600000")
    );

    let limited = ws_tool_ok(
        &env,
        instance,
        "6",
        "bash_run",
        json!({ "command": out_cmd, "waitMs": 30_000 }),
    );
    assert_eq!(
        (
            &limited["termination"],
            &limited["stdoutTruncated"],
            &limited["stderrTruncated"]
        ),
        (&json!("exited"), &json!(true), &json!(false))
    );
    assert!(
        limited["stdout"]
            .as_str()
            .unwrap()
            .contains("... [output omitted] ...")
    );
    assert!(
        limited.get("timedOut").is_none()
            && limited.get("artifactWarnings").is_none()
            && limited.get("stderrArtifact").is_none()
    );
    assert!(limited["stdoutArtifact"]["handle"].as_str().is_some());
    assert_eq!(
        (
            &limited["stdoutArtifact"]["sourceBytes"],
            &limited["stdoutArtifact"]["storedBytes"],
            &limited["stdoutArtifact"]["artifactTruncated"]
        ),
        (&json!(5_242_880), &json!(5_242_880), &json!(false))
    );
    let truncated_path = limited["stdoutPath"]
        .as_str()
        .expect("truncated stdout must expose a file_read recovery path");
    assert!(
        truncated_path.starts_with("/.devshell/tool-results/")
            && truncated_path.ends_with("/stdout")
    );

    let exact = ws_tool_ok(
        &env,
        instance,
        "6-exact",
        "bash_run",
        json!({ "command": exact_cmd, "waitMs": 30_000 }),
    );
    assert_eq!(
        (
            &exact["stdoutBytes"],
            &exact["stdoutTruncated"],
            &exact["stdout"]
        ),
        (&json!(128), &json!(false), &json!("x".repeat(128)))
    );

    let medium = ws_tool_ok(
        &env,
        instance,
        "6-medium",
        "bash_run",
        json!({ "command": medium_cmd, "waitMs": 30_000 }),
    );
    assert_eq!(medium["stdoutTruncated"], false);
    let medium_path = medium["stdoutPath"]
        .as_str()
        .expect("model-sized stdout should have a recovery artifact");
    assert_eq!(
        ws_tool_ok(
            &env,
            instance,
            "6-medium-read",
            "file_read",
            json!({ "files": [{ "path": medium_path, "view": "content", "selector": "302-302:raw" }] })
        )["files"][0]["content"],
        "302:line-300"
    );
    assert_eq!(
        ws_tool_ok(
            &env,
            instance,
            "6-medium-read-raw",
            "file_read",
            json!({ "files": [{ "path": medium_path, "view": "raw", "selector": "1-3:raw" }] })
        )["files"][0]["content"],
        "\n\nline-1"
    );

    let recovery = ws_tool_ok(
        &env,
        instance,
        "7-recovery",
        "bash_run",
        json!({ "command": recovery_cmd, "waitMs": 30_000 }),
    );
    assert_eq!(recovery["stdoutTruncated"], false, "{recovery}");
    let recovery_path = recovery["stdoutPath"]
        .as_str()
        .expect("large inline stdout must expose a recovery path");
    assert_eq!(
        ws_tool_ok(
            &env,
            instance,
            "7-recover-middle",
            "file_read",
            json!({ "files": [{ "path": recovery_path, "view": "content", "selector": "2000-2002:raw" }] })
        )["files"][0]["content"],
        "2000:line-2000\n2001:line-2001\n2002:line-2002"
    );

    let compact = ws_tool_ok(
        &env,
        instance,
        "9",
        "bash_run",
        json!({ "command": compact_cmd, "waitMs": 30_000 }),
    );
    for k in [
        "stdoutArtifact",
        "stderrArtifact",
        "stdoutPath",
        "stderrPath",
    ] {
        assert!(compact.get(k).is_none(), "{compact}");
    }
    env.stop(instance);
}

#[test]
fn bash_run_closes_omitted_stdin_and_handles_bidirectional_pipe_pressure() {
    let env = TestEnv::new();
    let instance = "aromatic-bash-stdio";
    env.start(instance);

    #[cfg(unix)]
    let (eof_cmd, pressure_cmd) = (
        "cat; printf done",
        "head -c 524288 /dev/zero | tr '\\0' o; printf done >&2",
    );
    #[cfg(windows)]
    let (eof_cmd, pressure_cmd) = (
        "$null = [Console]::In.ReadToEnd(); [Console]::Out.Write('done')",
        "[Console]::Out.Write('o' * 524288); [Console]::Error.Write('done')",
    );

    let eof = ws_tool_ok(
        &env,
        instance,
        "stdin-eof",
        "bash_run",
        json!({ "command": eof_cmd, "waitMs": 2_000 }),
    );
    assert_eq!(
        (&eof["termination"], &eof["stdout"]),
        (&json!("exited"), &json!("done"))
    );
    let pressure = ws_tool_ok(
        &env,
        instance,
        "stdio-pressure",
        "bash_run",
        json!({ "command": pressure_cmd, "waitMs": 5_000 }),
    );
    assert_eq!(
        (
            &pressure["termination"],
            &pressure["stderr"],
            &pressure["stdoutBytes"]
        ),
        (&json!("exited"), &json!("done"), &json!(524288))
    );
    env.stop(instance);
}

#[cfg(unix)]
#[test]
fn bash_run_does_not_load_login_or_interactive_shell_profiles() {
    let env = TestEnv::new();
    fs::write(
        env.home().join(".bash_profile"),
        "export DEVSHELL_PROFILE_MARKER=login\n",
    )
    .unwrap();
    fs::write(
        env.home().join(".bashrc"),
        "export DEVSHELL_RC_MARKER=interactive\n",
    )
    .unwrap();
    let instance = "aromatic-bash-clean-profile";
    env.start(instance);
    let msg = ws_tool_ok(
        &env,
        instance,
        "clean-profile",
        "bash_run",
        json!({
            "command": "printf '%s/%s' \"${DEVSHELL_PROFILE_MARKER:-unset}\" \"${DEVSHELL_RC_MARKER:-unset}\"", "waitMs": 2_000
        }),
    );
    assert_eq!(msg["stdout"], "unset/unset");
    env.stop(instance);
}

#[cfg(unix)]
#[test]
fn bash_run_ignores_inherited_bash_env_but_allows_an_explicit_override() {
    let env = TestEnv::new();
    let bash_env = env.home().join("bash-env.sh");
    fs::write(&bash_env, "export DEVSHELL_BASH_ENV_MARKER=loaded\n").unwrap();
    let instance = "aromatic-bash-env";
    env.command_with_env("BASH_ENV", bash_env.to_string_lossy().as_ref())
        .current_dir(env.workspace())
        .args(["start", "--instance", instance])
        .assert()
        .success();

    let cmd = "printf '%s' \"${DEVSHELL_BASH_ENV_MARKER:-unset}\"";
    assert_eq!(
        ws_tool_ok(
            &env,
            instance,
            "inherited-bash-env",
            "bash_run",
            json!({ "command": cmd, "waitMs": 2_000 })
        )["stdout"],
        "unset"
    );
    assert_eq!(
        ws_tool_ok(
            &env,
            instance,
            "explicit-bash-env",
            "bash_run",
            json!({ "command": cmd, "env": { "BASH_ENV": bash_env }, "waitMs": 2_000 })
        )["stdout"],
        "loaded"
    );
    env.stop(instance);
}

#[cfg(unix)]
#[test]
fn bash_run_cleans_background_processes_after_the_shell_exits() {
    let env = TestEnv::new();
    let instance = "aromatic-bash-background";
    env.start(instance);
    let msg = ws_tool_ok(
        &env,
        instance,
        "background-child",
        "bash_run",
        json!({ "command": "sleep 2 & printf done", "waitMs": 500 }),
    );
    assert_eq!(
        (&msg["termination"], &msg["stdout"]),
        (&json!("exited"), &json!("done"))
    );
    assert!(
        msg["durationMs"].as_u64().unwrap() < 500,
        "background child kept bash_run alive: {msg}"
    );
    env.stop(instance);
}

#[cfg(unix)]
#[test]
fn bash_run_keeps_legal_large_capture_within_the_rpc_frame() {
    let env = TestEnv::new();
    let instance = "aromatic-bash-large-capture";
    env.start(instance);
    let msg = ws_tool_ok(
        &env,
        instance,
        "large-capture",
        "bash_run",
        json!({ "command": "head -c 7340032 /dev/zero | tr '\\0' x", "waitMs": 30_000 }),
    );
    assert_eq!(
        (
            &msg["termination"],
            &msg["stdoutBytes"],
            &msg["stdoutTruncated"],
            &msg["stdoutArtifact"]["sourceBytes"]
        ),
        (
            &json!("exited"),
            &json!(7_340_032),
            &json!(true),
            &json!(7_340_032)
        )
    );
    assert!(
        msg["stdout"].as_str().unwrap().len() <= 4 * 1024 * 1024 + 64,
        "{msg}"
    );
    env.stop(instance);
}

#[test]
fn rejects_old_cli_shapes_and_invalid_instance_names() {
    let env = TestEnv::new();
    for args in [
        &["init", "--instance", "legacy-test"][..],
        &["status", "--instance", "abc"][..],
        &["status", "--instance", "bad_name"][..],
        &["start", "--instance", "ok-name", "--home", "/tmp/devshell"][..],
    ] {
        env.command().args(args).assert().failure();
    }
}

#[test]
fn dropping_test_env_terminates_workers_started_inside_it() {
    let env = TestEnv::new();
    let pid = env.json_command(&["start", "--instance", "aromatic-drop-cleanup"])["pid"]
        .as_i64()
        .unwrap() as i32;
    drop(env);
    let cleaned = process_exits_within(pid, Duration::from_secs(2));
    if !cleaned {
        force_terminate_process(pid);
        assert!(
            process_exits_within(pid, Duration::from_secs(5)),
            "failed to clean leaked worker daemon {pid}"
        );
    }
    assert!(cleaned, "dropping TestEnv leaked worker daemon {pid}");
}

#[test]
fn independent_test_envs_isolate_same_named_worker_lifecycles() {
    let (first, second) = (TestEnv::new(), TestEnv::new());
    let instance = "aromatic-test-env-isolation";
    let first_started = first.json_command(&["start", "--instance", instance]);
    let second_started = second.json_command(&["start", "--instance", instance]);
    assert_ne!(first_started["pid"], second_started["pid"]);
    first.stop(instance);
    assert_eq!(
        second.json_command(&["status", "--instance", instance])["running"],
        true
    );
    second.stop(instance);
}

#[test]
fn missing_tool_returns_structured_error() {
    let env = TestEnv::new();
    let instance = "aromatic-errors";
    env.start(instance);
    rpc_err(
        &env,
        instance,
        "tool",
        "bad-3",
        "missing_tool",
        json!({ "input": {} }),
        "tool.notFound",
    );
    env.stop(instance);
}

#[test]
fn start_falls_back_to_stable_runtime_dir_when_xdg_runtime_dir_is_missing() {
    let env = TestEnv::new();
    let instance = "aromatic-mac";
    let start = cmd_json(
        env.command_without_runtime_dir()
            .current_dir(env.workspace()),
        &["start", "--instance", instance],
    );
    assert_eq!(
        (&start["ok"], &start["started"]),
        (&json!(true), &json!(true))
    );
    let status = cmd_json(
        &mut env.command_without_runtime_dir(),
        &["status", "--instance", instance],
    );
    assert_eq!(
        (&status["state"], &status["running"]),
        (&json!("running"), &json!(true))
    );
    let stop = cmd_json(
        &mut env.command_without_runtime_dir(),
        &["stop", "--instance", instance],
    );
    assert_eq!(stop["stopped"], true);
}

#[test]
fn workspace_security_mode_rejects_absolute_bash_cwd() {
    let env = TestEnv::new();
    let instance = "aromatic-secure";
    let outside = env.home().join("outside-bash");
    fs::create_dir_all(&outside).unwrap();
    env.start_workspace_mode(instance);
    let escaped = ws_tool(
        &env,
        instance,
        "7",
        "bash_run",
        json!({ "command": "pwd", "cwd": outside.to_string_lossy() }),
    );
    assert_eq!(
        (&escaped["type"], &escaped["error"]["code"]),
        (&json!("error"), &json!("security.denied"))
    );
    env.stop(instance);
}

#[test]
fn stateless_tools_still_enforce_workspace_security() {
    let env = TestEnv::new();
    let instance = "aromatic-stateless-secure";
    let outside = env.home().join("outside.txt");
    fs::write(&outside, "original\n").unwrap();
    env.start_workspace_mode(instance);

    for (method, input) in [
        ("bash_run", json!({"command": "pwd", "cwd": env.home()})),
        (
            "file_read",
            json!({"files": [{"path": outside, "view": "content"}]}),
        ),
        (
            "file_edit",
            json!({"changes": format!("*** Begin Edit\n*** Patch File: {}\n@@\n-original\n+changed\n*** End Edit", outside.display())}),
        ),
        ("file_glob", json!({"patterns": [outside]})),
        (
            "file_grep",
            json!({"paths": [outside], "pattern": "original"}),
        ),
        (
            "bash_run",
            json!({"command": "pwd", "cwd": env.home(), "waitMs": 0}),
        ),
        ("task_input", json!({"task": "denied"})),
        ("task_input", json!({"task": "denied", "input": "x"})),
        ("task_inspect", json!({"task": "denied"})),
        ("task_manage", json!({"command": "list"})),
        (
            "task_manage",
            json!({"command": "create", "cwd": env.home()}),
        ),
        (
            "bash_run",
            json!({"command": "pwd", "cwd": env.home(), "pty": true}),
        ),
        ("task_manage", json!({"command": "close", "task": "denied"})),
    ] {
        rpc_err(
            &env,
            instance,
            "tool",
            method,
            method,
            json!({
                "input": input,
                "context": { "ctxId": "57a7e1e5-5000-8000-8000-000000000000", "contextMode": "stateless", "source": "mcp" }
            }),
            "security.denied",
        );
    }
    assert_eq!(fs::read_to_string(outside).unwrap(), "original\n");
    env.stop(instance);
}

#[test]
fn workspace_security_mode_rejects_absolute_terminal_cwd() {
    let env = TestEnv::new();
    let instance = "aromatic-secure-terminal";
    let outside = env.home().join("outside-terminal");
    fs::create_dir_all(&outside).unwrap();
    env.start_workspace_mode(instance);
    rpc_err(
        &env,
        instance,
        "terminal",
        "terminal-security",
        "terminal.open",
        json!({
            "cols": 80, "rows": 24, "cwd": outside.to_string_lossy(), "command": "exit", "workspace": env.workspace()
        }),
        "security.denied",
    );
    env.stop(instance);
}

#[test]
fn status_reports_stale_and_start_recovers_from_stale_runtime_files() {
    let env = TestEnv::new();
    let instance = "aromatic-stale";
    env.start(instance);
    env.stop(instance);

    let root = env.instance_root(instance);
    fs::create_dir_all(root.join("state")).unwrap();
    fs::write(root.join("state/worker.pid"), "999999\n").unwrap();
    #[cfg(unix)]
    {
        fs::create_dir_all(env.socket_file(instance).parent().unwrap()).unwrap();
        fs::write(env.socket_file(instance), b"stale").unwrap();
    }

    let stale = env.json_command(&["status", "--instance", instance]);
    assert_eq!(
        (&stale["state"], &stale["running"]),
        (&json!("stale"), &json!(false))
    );
    assert!(stale["workspace"].is_null());

    let mut transport = env
        .std_command()
        .args(["transport", "--instance", instance])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn()
        .unwrap();
    drop(TransportEndpointWriter::new(transport.stdin.take().unwrap(), instance).unwrap());
    let mut output = TransportEndpointReader::new(transport.stdout.take().unwrap());
    assert_eq!(output.read_to_end(&mut Vec::new()).unwrap(), 0);
    assert!(!transport.wait().unwrap().success());

    let restarted = cmd_json(
        env.command().current_dir(env.workspace()),
        &["start", "--instance", instance],
    );
    assert_eq!(restarted["started"], true);
    let running = env.json_command(&["status", "--instance", instance]);
    assert_eq!(
        (
            &running["state"],
            &running["running"],
            &running["workerSha256"]
        ),
        (
            &json!("running"),
            &json!(true),
            &json!(worker_binary_sha256())
        )
    );
    env.stop(instance);
}

#[cfg(unix)]
#[test]
fn start_terminates_an_unresponsive_live_daemon_before_replacing_it() {
    let env = TestEnv::new();
    let instance = "aromatic-stale-start";
    env.start(instance);
    let old_pid = read_pid(&env, instance);
    fs::remove_file(env.socket_file(instance)).unwrap();

    let restarted = cmd_json(
        env.command().current_dir(env.workspace()),
        &["start", "--instance", instance],
    );
    let new_pid = restarted["pid"].as_i64().unwrap() as i32;
    assert_ne!(new_pid, old_pid);
    wait_until_process_exits(old_pid);
    assert!(process_is_running(new_pid));
    env.stop(instance);
}

#[test]
fn concurrent_stop_waits_for_start_to_finish() {
    let env = TestEnv::new();
    let instance = "aromatic-start-stop";
    let start = env
        .std_command()
        .current_dir(env.workspace())
        .env("DEVSHELL_WORKER_TEST_DELAY_READY_MS", "300")
        .env("DEVSHELL_WORKER_TEST_READY_TIMEOUT_MS", "10000")
        .args(["start", "--instance", instance])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();

    wait_until_path_exists(&env.instance_root(instance).join("state/worker.pid"));
    let stopped = cmd_json(&mut env.command(), &["stop", "--instance", instance]);
    let start_output = start.wait_with_output().unwrap();
    assert!(
        start_output.status.success(),
        "{}",
        String::from_utf8_lossy(&start_output.stderr)
    );
    assert_eq!(stopped["stopped"], true);
    assert_runtime_cleaned(&env, instance);
}

#[cfg(unix)]
#[test]
fn stop_terminates_unresponsive_live_daemon_before_clearing_runtime_files() {
    let env = TestEnv::new();
    let instance = "aromatic-unresponsive";
    env.start(instance);
    let pid = read_pid(&env, instance);
    fs::remove_file(env.socket_file(instance)).unwrap();
    assert_eq!(
        env.json_command(&["status", "--instance", instance])["state"],
        "stale"
    );
    assert!(process_is_running(pid));
    assert_eq!(
        env.json_command(&["stop", "--instance", instance])["stopped"],
        true
    );
    wait_until_process_exits(pid);
    assert_runtime_cleaned(&env, instance);
}

#[test]
fn stop_force_terminates_a_responsive_daemon_when_stop_rpc_fails() {
    let env = TestEnv::new();
    let instance = "aromatic-stop-rpc-failure";
    env.command_with_env("DEVSHELL_WORKER_TEST_FAIL_STOP", "1")
        .current_dir(env.workspace())
        .args(["start", "--instance", instance])
        .assert()
        .success();
    let pid = read_pid(&env, instance);
    assert_eq!(
        env.json_command(&["status", "--instance", instance])["state"],
        "running"
    );
    assert_eq!(
        env.json_command(&["stop", "--instance", instance])["stopped"],
        true
    );
    wait_until_process_exits(pid);
    assert_runtime_cleaned(&env, instance);
}

#[test]
fn gc_skips_invalid_markers_and_responsive_instances() {
    let env = TestEnv::new();
    let (running, stopped) = ("aromatic-running", "aromatic-stopped");
    let (no_config, bad_config, mismatch) = (
        env.instance_root("aromatic-noconfig"),
        env.instance_root("aromatic-badcfg"),
        env.instance_root("aromatic-mismatch"),
    );
    env.start(running);
    env.start(stopped);
    env.stop(stopped);

    let root = env.instance_root(stopped);
    let control_history = root.join("control-worker/history.keep");
    let historical_log = root.join("logs/historical.keep");
    let historical_artifact = root.join("artifacts/history.keep");
    for (p, body) in [
        (&control_history, "keep\n"),
        (&historical_log, "old log\n"),
        (&historical_artifact, "old artifact\n"),
    ] {
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, body).unwrap();
    }
    for dir in [&no_config, &bad_config, &mismatch] {
        fs::create_dir_all(dir).unwrap();
    }
    fs::write(bad_config.join("config.toml"), "not = [toml").unwrap();
    fs::write(
        mismatch.join("config.toml"),
        "version = 1\ninstance = \"someone-else\"\ncreatedAt = 1\n",
    )
    .unwrap();

    let gc = env.json_command(&["gc", "--dry-run"]);
    assert!(
        gc["removed_instances"].as_array().unwrap().is_empty()
            && gc["skipped_stale_instances"].as_array().unwrap().is_empty()
    );
    assert_eq!(
        (
            &gc["cleaned_runtime_instances"][0],
            &gc["skipped_running_instances"][0]
        ),
        (&json!(stopped), &json!(running))
    );
    assert!(no_config.exists() && bad_config.exists() && mismatch.exists());

    let applied = env.json_command(&["gc"]);
    assert!(applied["removed_instances"].as_array().unwrap().is_empty());
    assert_eq!(applied["cleaned_runtime_instances"][0], stopped);
    assert!(root.join("config.toml").exists() && control_history.exists());
    assert_eq!(fs::read_to_string(&historical_log).unwrap(), "old log\n");
    assert_eq!(
        fs::read_to_string(&historical_artifact).unwrap(),
        "old artifact\n"
    );
    env.stop(running);
}

#[test]
fn daemon_start_failures_and_accept_loop_errors_clean_runtime_files() {
    let env = TestEnv::new();
    for (var, instance) in [
        ("DEVSHELL_WORKER_TEST_FAIL_AFTER_BIND", "aromatic-bindfail"),
        ("DEVSHELL_WORKER_TEST_FAIL_ACCEPT_LOOP", "aromatic-loopfail"),
    ] {
        env.command_with_env(var, "1")
            .current_dir(env.workspace())
            .args(["start", "--instance", instance])
            .assert()
            .failure();
        assert_runtime_cleaned(&env, instance);
    }
}

#[test]
fn readiness_timeout_terminates_the_spawned_daemon_and_cleans_runtime_files() {
    let env = TestEnv::new();
    let instance = "aromatic-ready-timeout";
    let start = env
        .std_command()
        .current_dir(env.workspace())
        .env("DEVSHELL_WORKER_TEST_DELAY_READY_MS", "1000")
        .env("DEVSHELL_WORKER_TEST_READY_TIMEOUT_MS", "100")
        .args(["start", "--instance", instance])
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    wait_until_path_exists(&env.instance_root(instance).join("state/worker.pid"));
    let daemon_pid = read_pid(&env, instance);
    assert!(!start.wait_with_output().unwrap().status.success());
    wait_until_process_exits(daemon_pid);
    assert_runtime_cleaned(&env, instance);
}

#[test]
fn long_tool_call_does_not_block_control_requests_on_the_same_rpc_connection() {
    let env = TestEnv::new();
    let instance = "aromatic-concurrent-rpc";
    env.start(instance);
    let mut session = TransportSession::connect(&env, instance);

    #[cfg(unix)]
    let long_command = "sleep 2; printf done";
    #[cfg(windows)]
    let long_command = "Start-Sleep -Seconds 2; [Console]::Out.Write('done')";

    session.send("tool", &json!({
        "protocol": "rpc", "type": "request", "id": "long-tool", "method": "bash_run",
        "message": { "input": { "command": long_command, "waitMs": 5000 }, "context": { "workspace": env.workspace() } }
    }));
    session.send("core", &json!({
        "protocol": "rpc", "type": "request", "id": "ping-during-tool", "method": "worker.ping", "message": {}
    }));

    let replies = session.recv_replies(2, Duration::from_secs(10), "concurrent RPC replies");
    let ping = replies
        .iter()
        .find(|r| r["id"] == "ping-during-tool")
        .unwrap();
    let tool = replies.iter().find(|r| r["id"] == "long-tool").unwrap();
    assert_eq!(ping["type"], "reply");
    assert_eq!(
        (&tool["type"], &tool["message"]["stdout"]),
        (&json!("reply"), &json!("done"))
    );
    session.close();
    env.stop(instance);
}

#[test]
fn persistent_rpc_bridge_forwards_terminal_notifications() {
    let env = TestEnv::new();
    let instance = "aromatic-terminal-notifications";
    env.start(instance);
    let mut session = TransportSession::connect(&env, instance);

    session.send(
        "terminal",
        &json!({
            "protocol": "rpc", "type": "request", "id": "terminal-open", "method": "terminal.open",
            "message": { "cols": 80, "rows": 24, "workspace": env.workspace() }
        }),
    );
    let opened = session
        .recv_replies(1, Duration::from_secs(5), "terminal-open")
        .pop()
        .unwrap();
    assert_eq!(
        (&opened["id"], &opened["type"]),
        (&json!("terminal-open"), &json!("reply"))
    );
    let terminal_id = opened["message"]["terminalId"].as_str().unwrap();
    let generation = opened["message"]["generation"].as_u64().unwrap();
    let version = opened["message"]["version"].as_u64().unwrap();

    #[cfg(unix)]
    let command = "printf '%s\\n' 'forward-notification-ready'\\r";
    #[cfg(windows)]
    let command = "powershell.exe -NoLogo -NoProfile -NonInteractive -Command \"[Console]::WriteLine('forward-notification-ready')\"\\r";
    session.send("terminal", &json!({
        "protocol": "rpc", "type": "request", "id": "terminal-write", "method": "terminal.write",
        "message": { "clientSeq": 1, "generation": generation, "terminalId": terminal_id, "version": version, "data": BASE64.encode(command.as_bytes()) }
    }));

    let deadline = Instant::now() + Duration::from_secs(5);
    let (mut write_accepted, mut output) = (false, String::new());
    #[cfg(windows)]
    let mut cursor_queries_answered = 0_usize;
    while Instant::now() < deadline
        && (!write_accepted || !output.contains("forward-notification-ready"))
    {
        let frame = session.recv_timeout(deadline.saturating_duration_since(Instant::now()));
        if frame["type"] == "reply" && frame["id"] == "terminal-write" {
            write_accepted = true;
        }
        if frame["protocol"] == "event"
            && frame["name"] == "output"
            && let Some(data) = frame["message"]["dataBase64"].as_str()
        {
            output.push_str(&String::from_utf8_lossy(&BASE64.decode(data).unwrap()));
            #[cfg(windows)]
            {
                let cursor_queries = output.matches("\u{1b}[6n").count();
                while cursor_queries_answered < cursor_queries {
                    let client_seq = 2 + cursor_queries_answered as u64;
                    session.send("terminal", &json!({
                        "protocol": "rpc", "type": "request", "id": format!("terminal-cursor-response-{client_seq}"),
                        "method": "terminal.write",
                        "message": { "clientSeq": client_seq, "generation": generation, "terminalId": terminal_id, "version": version, "data": BASE64.encode(b"\x1b[1;1R") }
                    }));
                    cursor_queries_answered += 1;
                }
            }
        }
    }
    assert!(write_accepted, "terminal.write response was not forwarded");
    assert!(
        output.contains("forward-notification-ready"),
        "terminal output was not forwarded: {output:?}"
    );
    session.close();
    env.stop(instance);
}

#[test]
fn tool_call_cancel_terminates_a_running_bash_process_group() {
    let env = TestEnv::new();
    let instance = "aromatic-cancel-rpc";
    let started_marker = env.workspace().join("cancelled-command-started");
    let marker = env.workspace().join("cancelled-command-finished");
    env.start(instance);
    let mut session = TransportSession::connect(&env, instance);

    #[cfg(unix)]
    let cancel_command = format!(
        "printf started > {}; sleep 5; printf done > {}",
        started_marker.display(),
        marker.display()
    );
    #[cfg(windows)]
    let cancel_command = format!(
        "[System.IO.File]::WriteAllText('{}', 'started'); Start-Sleep -Seconds 5; [System.IO.File]::WriteAllText('{}', 'done')",
        started_marker.display().to_string().replace('\'', "''"),
        marker.display().to_string().replace('\'', "''")
    );

    session.send("tool", &json!({
        "protocol": "rpc", "type": "request", "id": "cancel-me", "method": "bash_run",
        "message": {
            "input": { "command": cancel_command, "waitMs": 10000 },
            "context": { "ctxId": "ctx-cancel", "requestId": "mcp-cancel-me", "source": "mcp", "workspace": env.workspace() }
        }
    }));
    wait_until_path_exists(&started_marker);
    session.send("tool", &json!({
        "protocol": "rpc", "type": "request", "id": "cancel-control", "method": "tool.call.cancel",
        "message": { "rpcRequestId": "cancel-me", "ctxId": "ctx-cancel", "reason": "client timeout" }
    }));

    let replies = session.recv_replies(2, Duration::from_secs(10), "cancel responses");
    let cancel_resp = replies
        .iter()
        .find(|r| r["id"] == "cancel-control")
        .unwrap();
    assert_eq!(
        (&cancel_resp["type"], &cancel_resp["message"]["cancelled"]),
        (&json!("reply"), &json!(true))
    );
    let call_resp = replies.iter().find(|r| r["id"] == "cancel-me").unwrap();
    assert_eq!(
        (&call_resp["type"], &call_resp["error"]["code"]),
        (&json!("error"), &json!("tool.cancelled"))
    );

    std::thread::sleep(Duration::from_millis(200));
    assert!(!marker.exists());
    let listed = ws_tool_ok(
        &env,
        instance,
        "list-after-cancel",
        "task_manage",
        json!({ "command": "list" }),
    );
    assert!(
        listed["tasks"]
            .as_array()
            .unwrap()
            .iter()
            .all(|t| t["state"] != "running"),
        "cancelled bash_run left a running process: {listed}"
    );
    session.close();
    env.stop(instance);
}

#[test]
fn internal_artifact_rpc_is_not_listed_as_a_tool() {
    let env = TestEnv::new();
    let instance = "artifact-payload";
    env.write("payload.txt", b"rpc payload");
    env.start(instance);

    let names = tool_names(&env, instance, "payload-tools");
    for internal in [
        "artifact.payload.open",
        "artifact.payload.read",
        "artifact.payload.close",
        "artifact.receive.begin",
        "artifact.receive.write",
        "artifact.receive.finish",
        "artifact.receive.abort",
        "artifact.receive.direct.open",
        "artifact.receive.direct.close",
        "artifact.payload.direct.push",
    ] {
        assert!(
            !names.iter().any(|n| n == internal),
            "unexpected internal tool {internal}"
        );
    }

    let expires_at_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis()
        + 60_000;
    let opened = rpc_ok(
        &env,
        instance,
        "artifact",
        "payload-open",
        "artifact.payload.open",
        json!({
            "path": "./payload.txt", "expiresAtMs": expires_at_ms, "workspace": env.workspace()
        }),
    );
    assert_eq!(opened["descriptor"]["type"], "file");
    let payload_id = opened["payloadId"].as_str().unwrap();

    let begun = rpc_ok(
        &env,
        instance,
        "artifact",
        "direct-receive-begin",
        "artifact.receive.begin",
        json!({
            "descriptor": opened["descriptor"].clone(), "overwrite": false, "targetPath": "./direct-received.txt", "workspace": env.workspace()
        }),
    );
    let receive_id = begun["receiveId"].as_str().unwrap();
    let direct_open = rpc_ok(
        &env,
        instance,
        "artifact",
        "direct-open",
        "artifact.receive.direct.open",
        json!({ "receiveId": receive_id, "expiresAtMs": expires_at_ms }),
    );
    let direct_push = rpc_ok(
        &env,
        instance,
        "artifact",
        "direct-push",
        "artifact.payload.direct.push",
        json!({
            "payloadId": payload_id, "offsetBytes": 0, "maxBytes": 1024, "urls": direct_open["urls"].clone()
        }),
    );
    assert_eq!(direct_push["nextOffsetBytes"], 11);
    rpc_ok(
        &env,
        instance,
        "artifact",
        "direct-close",
        "artifact.receive.direct.close",
        json!({ "receiverId": direct_open["receiverId"].clone() }),
    );
    rpc_ok(
        &env,
        instance,
        "artifact",
        "direct-finish",
        "artifact.receive.finish",
        json!({ "receiveId": receive_id }),
    );
    assert_eq!(
        fs::read(env.workspace().join("direct-received.txt")).unwrap(),
        b"rpc payload"
    );
    assert_eq!(
        rpc_ok(
            &env,
            instance,
            "artifact",
            "payload-close",
            "artifact.payload.close",
            json!({ "payloadId": payload_id })
        )["closed"],
        true
    );
    env.stop(instance);
}

#[test]
fn extension_resource_prepare_creates_a_private_instance_scoped_collection() {
    let env = TestEnv::new();
    let instance = "extension-resource";
    env.start(instance);
    assert!(
        !tool_names(&env, instance, "resource-tools")
            .iter()
            .any(|n| n == "extension.resource.prepare")
    );

    let prepared = rpc_ok(
        &env,
        instance,
        "core",
        "resource-prepare",
        "extension.resource.prepare",
        json!({ "extensionId": "skill", "collection": "managed" }),
    );
    let expected = env
        .instance_root(instance)
        .join("extensions/skill/resources/managed");
    assert!(expected.is_dir());
    assert_eq!(
        prepared["directory"],
        expected.to_string_lossy().into_owned()
    );

    rpc_err(
        &env,
        instance,
        "core",
        "resource-escape",
        "extension.resource.prepare",
        json!({ "extensionId": "../escape", "collection": "managed" }),
        "extension.resourceInvalid",
    );
    env.stop(instance);
}

#[cfg(unix)]
#[test]
fn sigterm_triggers_graceful_daemon_shutdown_with_signal_log() {
    use nix::sys::signal::{Signal, kill};
    use nix::unistd::Pid;

    let env = TestEnv::new();
    let instance = "sigterm-graceful";
    env.start(instance);
    let pid_file = env.instance_root(instance).join("state/worker.pid");
    let pid = read_pid(&env, instance);
    kill(Pid::from_raw(pid), Signal::SIGTERM).unwrap();

    let deadline = Instant::now() + Duration::from_secs(5);
    while kill(Pid::from_raw(pid), None).is_ok() || pid_file.exists() {
        assert!(
            Instant::now() < deadline,
            "worker pid {pid} did not exit cleanly after SIGTERM"
        );
        std::thread::sleep(Duration::from_millis(25));
    }
    let log = fs::read_to_string(env.instance_root(instance).join("logs/worker.log")).unwrap();
    assert!(
        log.contains("daemon stopping (signal: SIGTERM)"),
        "expected SIGTERM shutdown log entry, got:\n{log}"
    );
}

#[cfg(unix)]
fn process_is_running(pid: i32) -> bool {
    use nix::errno::Errno;
    use nix::sys::signal::kill;
    use nix::unistd::Pid;
    matches!(kill(Pid::from_raw(pid), None), Ok(()) | Err(Errno::EPERM))
}

#[cfg(windows)]
fn process_is_running(pid: i32) -> bool {
    let output = Command::new("tasklist")
        .args(["/FI", &format!("PID eq {pid}"), "/NH"])
        .output()
        .unwrap();
    String::from_utf8_lossy(&output.stdout).contains(&pid.to_string())
}

fn wait_until_process_exits(pid: i32) {
    assert!(
        process_exits_within(pid, Duration::from_secs(10)),
        "worker daemon process {pid} did not exit"
    );
}

fn process_exits_within(pid: i32, timeout: Duration) -> bool {
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        if !process_is_running(pid) {
            return true;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    !process_is_running(pid)
}

#[cfg(unix)]
fn force_terminate_process(pid: i32) {
    use nix::sys::signal::{Signal, kill};
    use nix::unistd::Pid;
    let _ = kill(Pid::from_raw(pid), Signal::SIGKILL);
}

#[cfg(windows)]
fn force_terminate_process(pid: i32) {
    let _ = Command::new("taskkill")
        .args(["/PID", &pid.to_string(), "/T", "/F"])
        .status();
}

fn wait_until_path_exists(path: &Path) {
    let deadline = Instant::now() + Duration::from_secs(10);
    while !path.exists() {
        assert!(
            Instant::now() < deadline,
            "path did not appear: {}",
            path.display()
        );
        std::thread::sleep(Duration::from_millis(10));
    }
}

fn worker_binary_sha256() -> &'static str {
    use ring::digest;
    static SHA: std::sync::OnceLock<String> = std::sync::OnceLock::new();
    SHA.get_or_init(|| {
        let bytes = fs::read(assert_cmd::cargo::cargo_bin("devshell-worker")).unwrap();
        digest::digest(&digest::SHA256, &bytes)
            .as_ref()
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect()
    })
}
