use super::ResolvedSandboxPolicy;

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn compile_seatbelt_profile(policy: &ResolvedSandboxPolicy) -> Result<String, String> {
    let mut lines = vec![
        "(version 1)".to_string(),
        "(deny default)".to_string(),
        "(allow process-exec)".to_string(),
        "(allow process-fork)".to_string(),
        "(allow process-info* (target same-sandbox))".to_string(),
        "(allow signal (target self))".to_string(),
        "(allow signal (target same-sandbox))".to_string(),
        "(allow sysctl-read)".to_string(),
        "(allow mach-lookup)".to_string(),
        "(allow ipc-posix-shm*)".to_string(),
        "(allow ipc-posix-sem)".to_string(),
        "(allow ipc-sysv-sem)".to_string(),
        "(allow dynamic-code-generation)".to_string(),
        "(allow user-preference-read)".to_string(),
        "(allow pseudo-tty)".to_string(),
        "(allow file-ioctl)".to_string(),
        "(allow file-map-executable)".to_string(),
        "(allow file-read-metadata)".to_string(),
        "(allow file-read-data (literal \"/\"))".to_string(),
        "(allow file-write* (regex #\"^/dev/ttys[0-9]+$\"))".to_string(),
    ];

    for path in &policy.read_paths {
        lines.push(format!(
            "(allow file-read* (subpath \"{}\"))",
            escape_sbpl(path)?
        ));
    }
    for path in &policy.write_paths {
        lines.push(format!(
            "(allow file-write* (subpath \"{}\"))",
            escape_sbpl(path)?
        ));
    }

    if !policy.restrict_network {
        lines.push("(allow network*)".to_string());
        lines.push("(allow system-socket)".to_string());
    } else {
        lines.push(
            "(allow system-socket (require-all (socket-domain AF_SYSTEM) (socket-protocol 2)))"
                .to_string(),
        );
        lines.push("(allow network-outbound (local ip \"localhost:*\"))".to_string());
        lines.push("(allow network-inbound (local ip \"localhost:*\"))".to_string());
        for sock in &policy.unix_socket_paths {
            lines.push(format!(
                "(allow network-outbound (local unix-socket (literal \"{}\")))",
                escape_sbpl(sock)?
            ));
        }
        for port in &policy.allow_tcp_connect {
            lines.push(format!(
                "(allow network-outbound (remote tcp \"*:{port}\"))"
            ));
        }
    }

    Ok(lines.join("\n"))
}

fn escape_sbpl(value: &str) -> Result<String, String> {
    if value.contains('\0') || value.contains('\n') || value.contains('\r') {
        return Err("seatbelt path cannot contain NUL or newline characters".into());
    }
    let mut escaped = String::with_capacity(value.len());
    for ch in value.chars() {
        match ch {
            '\\' => escaped.push_str("\\\\"),
            '"' => escaped.push_str("\\\""),
            other => escaped.push(other),
        }
    }
    Ok(escaped)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::capability::sandbox::SandboxProfile;

    #[test]
    fn compiles_workspace_write_and_network_restricted_seatbelt_profiles() {
        let policy = ResolvedSandboxPolicy {
            profile: SandboxProfile::Strict,
            read_paths: vec!["/usr".into(), "/tmp/my \"ws\"".into()],
            write_paths: vec!["/tmp/my \"ws\"".into()],
            unix_socket_paths: vec!["/tmp/devshell/model-cli.sock".into()],
            restrict_network: true,
            allow_tcp_connect: vec![443],
            fail_closed: true,
        };
        let sbpl = compile_seatbelt_profile(&policy).unwrap();
        assert!(sbpl.contains("(deny default)"));
        assert!(sbpl.contains("(allow pseudo-tty)"));
        assert!(sbpl.contains("(allow file-read* (subpath \"/tmp/my \\\"ws\\\"\"))"));
        assert!(sbpl.contains("(allow file-write* (subpath \"/tmp/my \\\"ws\\\"\"))"));
        assert!(sbpl.contains("(allow network-outbound (local unix-socket (literal \"/tmp/devshell/model-cli.sock\")))"));
        assert!(!sbpl.contains("(allow network*)"));
        assert!(sbpl.contains("(allow network-outbound (remote tcp \"*:443\"))"));
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn enforces_seatbelt_workspace_write_on_macos() {
        use std::process::Command;

        let base =
            std::env::temp_dir().join(format!("devshell-seatbelt-test-{}", std::process::id()));
        let ws = base.join("ws");
        let outside = base.join("outside");
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("secret.txt"), "top-secret").unwrap();

        let ws_canon = std::fs::canonicalize(&ws).unwrap();
        let out_canon = std::fs::canonicalize(&outside).unwrap();

        let policy = ResolvedSandboxPolicy::from_config(
            &crate::capability::sandbox::DeclarativeSandboxConfig::default(),
            crate::capability::sandbox::SandboxContext {
                workspace_root: Some(&ws_canon),
                cwd: Some(&ws_canon),
                private_tmp_parent: None,
                env: None,
            },
            Some(&ws_canon),
        )
        .unwrap();
        let sbpl = compile_seatbelt_profile(&policy).unwrap();
        let script = format!(
            "echo ok > '{}/ok.txt' && (! echo bad > '{}/bad.txt' 2>/dev/null) && (! cat '{}/secret.txt' 2>/dev/null)",
            ws_canon.display(),
            out_canon.display(),
            out_canon.display()
        );
        let output = Command::new("/usr/bin/sandbox-exec")
            .args(["-p", &sbpl, "--", "/bin/sh", "-c", &script])
            .output()
            .expect("run sandbox-exec");
        let _ = std::fs::remove_dir_all(&base);
        assert!(
            output.status.success(),
            "seatbelt enforcement check failed: {}\nstdout: {}\nstderr: {}",
            output.status,
            String::from_utf8_lossy(&output.stdout),
            String::from_utf8_lossy(&output.stderr),
        );
    }
}
