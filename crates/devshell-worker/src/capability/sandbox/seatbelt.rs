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

    let mut seen_read = std::collections::HashSet::new();
    for path in &policy.read_paths {
        let resolved = canonicalize_seatbelt_path(path);
        if seen_read.insert(resolved.clone()) {
            lines.push(format!(
                "(allow file-read* (subpath \"{}\"))",
                escape_sbpl(&resolved)?
            ));
        }
    }
    let mut seen_write = std::collections::HashSet::new();
    for path in &policy.write_paths {
        let resolved = canonicalize_seatbelt_path(path);
        if seen_write.insert(resolved.clone()) {
            lines.push(format!(
                "(allow file-write* (subpath \"{}\"))",
                escape_sbpl(&resolved)?
            ));
        }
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
        let mut seen_sock = std::collections::HashSet::new();
        for sock in &policy.unix_socket_paths {
            let resolved = canonicalize_seatbelt_path(sock);
            if seen_sock.insert(resolved.clone()) {
                lines.push(format!(
                    "(allow network-outbound (local unix-socket (literal \"{}\")))",
                    escape_sbpl(&resolved)?
                ));
            }
        }
        for port in &policy.allow_tcp_connect {
            lines.push(format!(
                "(allow network-outbound (remote tcp \"*:{port}\"))"
            ));
        }
    }

    Ok(lines.join("\n"))
}

fn canonicalize_seatbelt_path(path: &str) -> String {
    match std::fs::canonicalize(path) {
        Ok(canonical) => canonical.to_string_lossy().into_owned(),
        Err(_) => path.to_string(),
    }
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
#[path = "seatbelt_tests.rs"]
mod tests;
