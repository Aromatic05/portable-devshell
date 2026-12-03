use super::ResolvedSandboxPolicy;

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn compile_seatbelt_profile(policy: &ResolvedSandboxPolicy) -> Result<String, String> {
    let mut lines = vec![
        "(version 1)".to_string(),
        "(deny default)".to_string(),
        "(allow process-exec)".to_string(),
        "(allow process-fork)".to_string(),
        "(allow signal (target self))".to_string(),
        "(allow sysctl-read)".to_string(),
        "(allow mach-lookup)".to_string(),
        "(allow ipc-posix-shm-read-data)".to_string(),
        "(allow file-read-metadata)".to_string(),
    ];

    for path in &policy.read_paths {
        lines.push(format!("(allow file-read* (subpath \"{}\"))", escape_sbpl(path)?));
    }
    for path in &policy.write_paths {
        lines.push(format!("(allow file-write* (subpath \"{}\"))", escape_sbpl(path)?));
    }

    if !policy.restrict_network {
        lines.push("(allow network*)".to_string());
    } else {
        lines.push("(allow network-outbound (local ip \"localhost:*\"))".to_string());
        lines.push("(allow network-inbound (local ip \"localhost:*\"))".to_string());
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
            restrict_network: true,
            allow_tcp_connect: vec![443],
            fail_closed: true,
        };
        let sbpl = compile_seatbelt_profile(&policy).unwrap();
        assert!(sbpl.contains("(deny default)"));
        assert!(sbpl.contains("(allow file-read* (subpath \"/tmp/my \\\"ws\\\"\"))"));
        assert!(sbpl.contains("(allow file-write* (subpath \"/tmp/my \\\"ws\\\"\"))"));
        assert!(!sbpl.contains("(allow network*)"));
        assert!(sbpl.contains("(allow network-outbound (remote tcp \"*:443\"))"));
    }
}
