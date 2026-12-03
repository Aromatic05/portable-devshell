#[cfg(target_os = "linux")]
use super::ResolvedSandboxPolicy;

#[cfg(target_os = "linux")]
#[derive(Clone, Debug)]
struct PreparedPathRule {
    c_path: std::ffi::CString,
    allowed_access: u64,
}

/// Pre-compiled Linux Landlock ruleset ready to be enforced inside `CommandExt::pre_exec`
/// using only async-signal-safe syscalls (zero heap allocation after `fork`).
#[cfg(target_os = "linux")]
#[derive(Clone, Debug)]
pub struct PreparedLandlock {
    handled_fs: u64,
    handled_net: u64,
    path_rules: Vec<PreparedPathRule>,
    allow_tcp_connect: Vec<u16>,
}

#[cfg(target_os = "linux")]
const LANDLOCK_CREATE_RULESET_VERSION: u32 = 1 << 0;
#[cfg(target_os = "linux")]
const LANDLOCK_RULE_PATH_BENEATH: u32 = 1;
#[cfg(target_os = "linux")]
const LANDLOCK_RULE_NET_PORT: u32 = 2;

#[cfg(target_os = "linux")]
#[repr(C)]
struct RulesetAttr {
    handled_access_fs: u64,
    handled_access_net: u64,
}

#[cfg(target_os = "linux")]
#[repr(C, packed)]
struct PathBeneathAttr {
    allowed_access: u64,
    parent_fd: i32,
}

#[cfg(target_os = "linux")]
#[repr(C)]
struct NetPortAttr {
    allowed_access: u64,
    port: u64,
}

#[cfg(target_os = "linux")]
pub fn probe_landlock_abi() -> Result<i32, String> {
    use nix::libc;
    let abi = unsafe {
        libc::syscall(
            libc::SYS_landlock_create_ruleset,
            std::ptr::null::<libc::c_void>(),
            0usize,
            LANDLOCK_CREATE_RULESET_VERSION,
        )
    };
    if abi < 0 {
        let err = std::io::Error::last_os_error();
        return Err(format!("Linux Landlock is unavailable on this kernel: {err}"));
    }
    Ok(abi as i32)
}

#[cfg(target_os = "linux")]
impl PreparedLandlock {
    /// Probes kernel Landlock support and pre-compiles all path/network rules in the
    /// parent process so `apply_in_pre_exec` performs only async-signal-safe syscalls.
    /// Returns `Ok(None)` only when Landlock is unavailable and `policy.fail_closed == false`.
    pub fn prepare(policy: &ResolvedSandboxPolicy) -> Result<Option<Self>, String> {
        use std::ffi::CString;
        use std::os::unix::ffi::OsStrExt;
        use std::path::Path;

        let abi = match probe_landlock_abi() {
            Ok(v) => v,
            Err(err) if policy.fail_closed => return Err(err),
            Err(_) => return Ok(None),
        };

        // Filesystem access rights per Landlock ABI v1..=v5.
        const FS_EXECUTE: u64 = 1 << 0;
        const FS_WRITE_FILE: u64 = 1 << 1;
        const FS_READ_FILE: u64 = 1 << 2;
        const FS_READ_DIR: u64 = 1 << 3;
        const FS_REMOVE_DIR: u64 = 1 << 4;
        const FS_REMOVE_FILE: u64 = 1 << 5;
        const FS_MAKE_CHAR: u64 = 1 << 6;
        const FS_MAKE_DIR: u64 = 1 << 7;
        const FS_MAKE_REG: u64 = 1 << 8;
        const FS_MAKE_SOCK: u64 = 1 << 9;
        const FS_MAKE_FIFO: u64 = 1 << 10;
        const FS_MAKE_BLOCK: u64 = 1 << 11;
        const FS_MAKE_SYM: u64 = 1 << 12;
        const FS_REFER: u64 = 1 << 13; // ABI v2
        const FS_TRUNCATE: u64 = 1 << 14; // ABI v3
        const FS_IOCTL_DEV: u64 = 1 << 15; // ABI v5

        const NET_BIND_TCP: u64 = 1 << 0; // ABI v4
        const NET_CONNECT_TCP: u64 = 1 << 1; // ABI v4

        let mut handled_fs = FS_EXECUTE
            | FS_WRITE_FILE
            | FS_READ_FILE
            | FS_READ_DIR
            | FS_REMOVE_DIR
            | FS_REMOVE_FILE
            | FS_MAKE_CHAR
            | FS_MAKE_DIR
            | FS_MAKE_REG
            | FS_MAKE_SOCK
            | FS_MAKE_FIFO
            | FS_MAKE_BLOCK
            | FS_MAKE_SYM;
        if abi >= 2 {
            handled_fs |= FS_REFER;
        }
        if abi >= 3 {
            handled_fs |= FS_TRUNCATE;
        }
        if abi >= 5 {
            handled_fs |= FS_IOCTL_DEV;
        }

        let handled_net = if policy.restrict_network {
            if abi >= 4 {
                NET_BIND_TCP | NET_CONNECT_TCP
            } else if policy.fail_closed {
                return Err(format!(
                    "restrictNetwork requires Linux Landlock ABI v4+ (kernel 6.7+), found ABI v{abi}"
                ));
            } else {
                0
            }
        } else {
            0
        };

        let read_access_dir = (FS_EXECUTE | FS_READ_FILE | FS_READ_DIR) & handled_fs;
        let read_access_file = (FS_EXECUTE | FS_READ_FILE) & handled_fs;
        let write_access_dir = handled_fs;
        let write_access_file = (FS_EXECUTE | FS_WRITE_FILE | FS_READ_FILE | FS_TRUNCATE | FS_IOCTL_DEV) & handled_fs;

        let mut path_rules = Vec::new();
        let mut push_rule = |path_str: &str, writable: bool| -> Result<(), String> {
            let path = Path::new(path_str);
            if !path.exists() {
                return Ok(());
            }
            let is_dir = path.is_dir();
            let c_path = CString::new(path.as_os_str().as_bytes())
                .map_err(|_| format!("invalid path for landlock: {path_str}"))?;
            let allowed_access = match (writable, is_dir) {
                (true, true) => write_access_dir,
                (true, false) => write_access_file,
                (false, true) => read_access_dir,
                (false, false) => read_access_file,
            };
            path_rules.push(PreparedPathRule {
                c_path,
                allowed_access,
            });
            Ok(())
        };

        for path in &policy.read_paths {
            push_rule(path, false)?;
        }
        for path in &policy.write_paths {
            push_rule(path, true)?;
        }

        Ok(Some(Self {
            handled_fs,
            handled_net,
            path_rules,
            allow_tcp_connect: policy.allow_tcp_connect.clone(),
        }))
    }

    /// Enforces this ruleset on the current process. Uses only async-signal-safe
    /// syscalls so it is safe to call inside `std::os::unix::process::CommandExt::pre_exec`.
    pub fn apply_in_pre_exec(&self) -> std::io::Result<()> {
        use nix::libc;
        const NET_CONNECT_TCP: u64 = 1 << 1;

        if unsafe { libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) } != 0 {
            return Err(std::io::Error::last_os_error());
        }

        let attr = RulesetAttr {
            handled_access_fs: self.handled_fs,
            handled_access_net: self.handled_net,
        };
        let ruleset_fd = unsafe {
            libc::syscall(
                libc::SYS_landlock_create_ruleset,
                &attr as *const RulesetAttr,
                std::mem::size_of::<RulesetAttr>(),
                0u32,
            )
        };
        if ruleset_fd < 0 {
            return Err(std::io::Error::last_os_error());
        }
        let ruleset_fd = ruleset_fd as i32;

        let apply_result = (|| -> std::io::Result<()> {
            for rule_spec in &self.path_rules {
                let fd = unsafe {
                    libc::open(
                        rule_spec.c_path.as_ptr(),
                        libc::O_PATH | libc::O_CLOEXEC,
                    )
                };
                if fd < 0 {
                    // Path disappeared between prepare() and fork(); skip cleanly.
                    continue;
                }
                let attr = PathBeneathAttr {
                    allowed_access: rule_spec.allowed_access,
                    parent_fd: fd,
                };
                let rc = unsafe {
                    libc::syscall(
                        libc::SYS_landlock_add_rule,
                        ruleset_fd,
                        LANDLOCK_RULE_PATH_BENEATH,
                        &attr as *const PathBeneathAttr,
                        0u32,
                    )
                };
                let saved_err = if rc < 0 {
                    Some(std::io::Error::last_os_error())
                } else {
                    None
                };
                unsafe {
                    libc::close(fd);
                }
                if let Some(err) = saved_err {
                    return Err(err);
                }
            }

            if self.handled_net != 0 {
                for port in &self.allow_tcp_connect {
                    let net_rule = NetPortAttr {
                        allowed_access: NET_CONNECT_TCP,
                        port: u64::from(*port),
                    };
                    let rc = unsafe {
                        libc::syscall(
                            libc::SYS_landlock_add_rule,
                            ruleset_fd,
                            LANDLOCK_RULE_NET_PORT,
                            &net_rule as *const NetPortAttr,
                            0u32,
                        )
                    };
                    if rc < 0 {
                        return Err(std::io::Error::last_os_error());
                    }
                }
            }

            let rc = unsafe { libc::syscall(libc::SYS_landlock_restrict_self, ruleset_fd, 0u32) };
            if rc < 0 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        })();

        unsafe {
            libc::close(ruleset_fd);
        }
        apply_result
    }
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    use crate::capability::sandbox::SandboxProfile;
    use nix::libc;

    #[test]
    fn enforces_landlock_workspace_write_in_pre_exec_when_supported() {
        if probe_landlock_abi().is_err() {
            return;
        }
        let base = std::env::temp_dir().join(format!(
            "devshell-landlock-test-{}",
            std::process::id()
        ));
        let ws = base.join("ws");
        let outside = base.join("outside");
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::create_dir_all(&outside).unwrap();
        std::fs::write(outside.join("secret.txt"), "top-secret").unwrap();

        let policy = ResolvedSandboxPolicy {
            profile: SandboxProfile::WorkspaceWrite,
            read_paths: vec![ws.to_string_lossy().into_owned()],
            write_paths: vec![ws.to_string_lossy().into_owned()],
            unix_socket_paths: vec![],
            restrict_network: false,
            allow_tcp_connect: vec![],
            fail_closed: true,
        };
        let prepared = PreparedLandlock::prepare(&policy)
            .unwrap()
            .expect("landlock rules prepared");

        let pid = unsafe { libc::fork() };
        assert!(pid >= 0, "fork failed");
        if pid == 0 {
            if prepared.apply_in_pre_exec().is_err() {
                unsafe { libc::_exit(10) };
            }
            if std::fs::write(ws.join("ok.txt"), "hello").is_err() {
                unsafe { libc::_exit(11) };
            }
            if std::fs::write(outside.join("escape.txt"), "nope").is_ok() {
                unsafe { libc::_exit(12) };
            }
            if std::fs::read_to_string(outside.join("secret.txt")).is_ok() {
                unsafe { libc::_exit(13) };
            }
            unsafe { libc::_exit(0) };
        }
        let mut status: i32 = 0;
        let waited = unsafe { libc::waitpid(pid, &mut status, 0) };
        assert_eq!(waited, pid);
        let _ = std::fs::remove_dir_all(&base);
        assert!(
            libc::WIFEXITED(status) && libc::WEXITSTATUS(status) == 0,
            "child failed landlock check with raw status {status} (exit {})",
            libc::WEXITSTATUS(status)
        );
    }
}
