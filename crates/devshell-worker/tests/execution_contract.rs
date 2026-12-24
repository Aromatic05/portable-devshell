mod support;

#[cfg(unix)]
mod unix {
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::process::Command;

    use serde_json::{Value, json};

    use super::support::TestEnv;

    fn start_with_config(
        env: &TestEnv,
        instance: &str,
        config: Value,
        extra_env: &[(&str, Option<&str>)],
    ) {
        let mut cmd = env.command_with_env("DEVSHELL_WORKER_EXECUTION_CONFIG", &config.to_string());
        for (k, v) in extra_env {
            match v {
                Some(val) => {
                    cmd.env(k, val);
                }
                None => {
                    cmd.env_remove(k);
                }
            }
        }
        cmd.args(["start", "--instance", instance])
            .assert()
            .success();
    }

    fn bash_raw(env: &TestEnv, instance: &str, input: Value) -> Value {
        env.rpc_req(
            instance,
            "tool",
            "environment-check",
            "bash_run",
            json!({
                "input": input, "context": { "workspace": env.workspace() }
            }),
        )
    }

    fn bash_ok(env: &TestEnv, instance: &str, input: Value) -> Value {
        let res = bash_raw(env, instance, input);
        assert_eq!(res["type"], "reply", "{res}");
        res["message"].clone()
    }

    fn pty_ok(env: &TestEnv, instance: &str, ctx: &str, command: &str) -> Value {
        let run = env.rpc_req(instance, "tool", ctx, "bash_run", json!({
            "input": { "command": command, "waitMs": 3000, "pty": true },
            "context": { "workspace": env.workspace(), "source": "mcp", "ctxId": ctx, "requestId": ctx }
        }));
        assert_eq!(run["type"], "reply", "{run}");
        assert_eq!(run["message"]["task"]["status"], "0", "{run}");
        run["message"].clone()
    }

    #[test]
    fn daemon_and_process_environment_hooks_are_inherited_by_bash() {
        let env = TestEnv::new();
        let instance = "execution-hooks";
        start_with_config(
            &env,
            instance,
            json!({
                "environment": [
                    { "order": 100, "name": "variables", "phase": "daemon", "content": { "set": { "DAEMON_STAGE": "daemon-ready" } } },
                    { "order": 200, "name": "variables", "content": { "set": { "PROCESS_STAGE": "process-ready", "OVERWRITE": "hook-value" }, "unset": ["REMOVE_ME"] } }
                ]
            }),
            &[("REMOVE_ME", Some("inherited"))],
        );

        let msg = bash_ok(
            &env,
            instance,
            json!({
                "command": "printf '%s|%s|%s|%s|%s' \"$DAEMON_STAGE\" \"$PROCESS_STAGE\" \"$OVERWRITE\" \"${REMOVE_ME-absent}\" \"${DEVSHELL_WORKER_EXECUTION_CONFIG-absent}\"",
                "waitMs": 10000, "env": { "OVERWRITE": "explicit-value" }
            }),
        );
        assert_eq!(
            (&msg["exitCode"], &msg["stdout"]),
            (
                &json!(0),
                &json!("daemon-ready|process-ready|explicit-value|absent|absent")
            )
        );
        env.stop(instance);
    }

    #[test]
    fn direnv_provider_applies_authorized_envrc_in_target_workspace() {
        if !Command::new("direnv")
            .arg("version")
            .output()
            .is_ok_and(|o| o.status.success())
        {
            return;
        }
        let env = TestEnv::new();
        let instance = "execution-direnv";
        let rc = env.write(".envrc", "export EXECUTION_DIRENV_PROBE=from-envrc\n");
        let auth = Command::new("direnv")
            .args(["allow", rc.to_str().unwrap()])
            .env("HOME", env.home())
            .output()
            .unwrap();
        assert!(auth.status.success(), "{auth:?}");

        start_with_config(
            &env,
            instance,
            json!({
                "environment": [{
                    "order": 100, "name": "direnv", "content": { "required": true },
                    "driver": { "name": "direnv", "version": 1, "executable": "direnv", "args": ["export", "json"] }
                }]
            }),
            &[],
        );
        let msg = bash_ok(
            &env,
            instance,
            json!({ "command": "printf '%s' \"$EXECUTION_DIRENV_PROBE\"", "waitMs": 10000 }),
        );
        assert_eq!(msg["stdout"], "from-envrc", "{msg}");
        env.stop(instance);
    }

    #[test]
    fn custom_environment_driver_receives_prior_hook_environment() {
        let env = TestEnv::new();
        let instance = "execution-custom-driver";
        let driver = env.write(
            "execution-driver.sh",
            "#!/bin/sh\nprintf '{\"GENERIC_DRIVER_PROBE\":\"%s\"}' \"$DRIVER_INPUT\"\n",
        );
        fs::set_permissions(&driver, fs::Permissions::from_mode(0o700)).unwrap();
        start_with_config(
            &env,
            instance,
            json!({ "environment": [
            { "order": 100, "name": "variables", "content": { "set": { "DRIVER_INPUT": "from-previous-hook" } } },
            { "order": 200, "name": "custom-driver", "content": { "required": true }, "driver": { "name": "custom-driver", "version": 1, "executable": driver } }
        ] }),
            &[],
        );
        assert_eq!(
            bash_ok(
                &env,
                instance,
                json!({ "command": "printf '%s' \"$GENERIC_DRIVER_PROBE\"", "waitMs": 10000 })
            )["stdout"],
            "from-previous-hook"
        );
        env.stop(instance);
    }

    #[test]
    fn optional_driver_partial_patch_is_rolled_back_before_later_hooks() {
        let env = TestEnv::new();
        let instance = "execution-hook-rollback";
        start_with_config(
            &env,
            instance,
            json!({ "environment": [
            { "order": 100, "name": "variables", "content": { "set": { "EXECUTION_LAYER": "original" }, "unset": ["EXECUTION_REMOVED"] } },
            { "order": 200, "name": "broken-driver", "driver": { "name": "broken-driver", "version": 1, "executable": "/bin/sh", "args": ["-c", "printf '%s' '{\"EXECUTION_LAYER\":\"poisoned\",\"ZZ_INVALID\":42}'"] } },
            { "order": 300, "name": "observer", "content": { "required": true }, "driver": { "name": "observer", "version": 1, "executable": "/bin/sh", "args": ["-c", "printf '{\"EXECUTION_OBSERVED\":\"%s|%s\"}' \"$EXECUTION_LAYER\" \"${EXECUTION_REMOVED-absent}\""] } },
            { "order": 400, "name": "variables", "content": { "set": { "EXECUTION_LAYER": "final" } } }
        ] }),
            &[("EXECUTION_REMOVED", Some("inherited"))],
        );
        let msg = bash_ok(
            &env,
            instance,
            json!({ "command": "printf '%s|%s' \"$EXECUTION_LAYER\" \"$EXECUTION_OBSERVED\"", "waitMs": 10000 }),
        );
        assert_eq!(
            (&msg["exitCode"], &msg["stdout"]),
            (&json!(0), &json!("final|original|absent"))
        );
        env.stop(instance);
    }

    #[test]
    fn required_driver_failure_recovers_without_leaking_call_environment() {
        let env = TestEnv::new();
        let instance = "execution-driver-recovery";
        start_with_config(
            &env,
            instance,
            json!({ "environment": [{
            "order": 100, "name": "recoverable", "content": { "required": true },
            "driver": { "name": "recoverable", "version": 1, "executable": "/bin/sh", "args": ["-c", "test -f driver-patch.json || { printf 'patch unavailable' >&2; exit 23; }; cat driver-patch.json"] }
        }] }),
            &[("EXECUTION_TRANSIENT", None)],
        );

        let failed = bash_raw(
            &env,
            instance,
            json!({ "command": "printf ran > command-ran", "waitMs": 10000 }),
        );
        assert_eq!(
            (&failed["type"], &failed["error"]["code"]),
            (&json!("error"), &json!("execution.providerFailed"))
        );
        assert_eq!(
            failed["error"]["message"],
            "required execution provider recoverable failed: patch unavailable"
        );
        assert!(!env.workspace().join("command-ran").exists());

        env.write(
            "driver-patch.json",
            r#"{"EXECUTION_SESSION":"recovered","EXECUTION_TRANSIENT":"hook-value"}"#,
        );
        let recovered = bash_ok(
            &env,
            instance,
            json!({
                "command": "printf '%s|%s' \"$EXECUTION_SESSION\" \"$EXECUTION_TRANSIENT\"",
                "waitMs": 10000, "env": { "EXECUTION_TRANSIENT": "request-value" }
            }),
        );
        assert_eq!(
            (&recovered["exitCode"], &recovered["stdout"]),
            (&json!(0), &json!("recovered|request-value"))
        );

        env.write("driver-patch.json", r#"{"EXECUTION_SESSION":"next-call"}"#);
        let isolated = bash_ok(
            &env,
            instance,
            json!({
                "command": "printf '%s|%s' \"$EXECUTION_SESSION\" \"${EXECUTION_TRANSIENT-absent}\"", "waitMs": 10000
            }),
        );
        assert_eq!(
            (&isolated["exitCode"], &isolated["stdout"]),
            (&json!(0), &json!("next-call|absent"))
        );
        env.stop(instance);
    }

    #[test]
    fn ordered_environment_hooks_reach_a_managed_task() {
        let env = TestEnv::new();
        let instance = "execution-tmux-environment";
        start_with_config(
            &env,
            instance,
            json!({ "environment": [
            { "order": 100, "name": "variables", "content": { "set": { "LAYER": "first" } } },
            { "order": 200, "name": "variables", "content": { "set": { "LAYER": "second" }, "unset": ["REMOVE_ME"] } }
        ] }),
            &[("REMOVE_ME", Some("inherited"))],
        );
        let msg = pty_ok(
            &env,
            instance,
            "ctx-execution",
            "printf '%s|%s\\n' \"$LAYER\" \"${REMOVE_ME-missing}\"",
        );
        assert!(
            msg["stdout"]
                .as_str()
                .is_some_and(|o| o.lines().any(|l| l == "second|missing")),
            "{msg}"
        );
        env.stop(instance);
    }

    #[test]
    fn exclusive_process_sandbox_wraps_bash_and_managed_pty_tasks() {
        if !Command::new("bwrap")
            .args([
                "--ro-bind",
                "/",
                "/",
                "--dev-bind",
                "/dev",
                "/dev",
                "--proc",
                "/proc",
                "--",
                "/bin/true",
            ])
            .output()
            .is_ok_and(|o| o.status.success())
        {
            return;
        }
        let env = TestEnv::new();
        let instance = "execution-process-sandbox";
        start_with_config(
            &env,
            instance,
            json!({ "sandbox": {
            "name": "bubblewrap",
            "content": { "args": ["--ro-bind", "/", "/", "--dev-bind", "/dev", "/dev", "--proc", "/proc"] }
        } }),
            &[],
        );
        assert_eq!(
            bash_ok(
                &env,
                instance,
                json!({ "command": "printf sandbox-bash", "waitMs": 10000 })
            )["stdout"],
            "sandbox-bash"
        );
        let msg = pty_ok(&env, instance, "ctx-sandbox", "printf 'sandbox-task\\n'");
        assert!(
            msg["stdout"]
                .as_str()
                .is_some_and(|o| o.lines().any(|l| l == "sandbox-task")),
            "{msg}"
        );
        env.stop(instance);
    }
}
