use super::{LANDLOCK_WRAPPER_ARG, ResolvedSandboxPolicy};

pub fn try_run_sandbox_wrapper() -> Option<Result<i32, String>> {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) != Some(LANDLOCK_WRAPPER_ARG) {
        return None;
    }
    Some(run_wrapper(&args[2..]))
}

#[cfg(not(target_os = "linux"))]
fn run_wrapper(_args: &[String]) -> Result<i32, String> {
    Err("landlock sandbox wrapper is only supported on Linux".into())
}

#[cfg(target_os = "linux")]
fn run_wrapper(args: &[String]) -> Result<i32, String> {
    use std::os::unix::process::CommandExt;
    use std::process::Command;

    let policy_json = args
        .first()
        .ok_or("missing serialized landlock policy argument")?;
    let sep = args
        .iter()
        .position(|a| a == "--")
        .ok_or("missing '--' separator before sandboxed command")?;
    let cmd_args = &args[sep + 1..];
    let (program, rest) = cmd_args
        .split_first()
        .ok_or("missing command after '--' in landlock wrapper")?;

    let policy: ResolvedSandboxPolicy = serde_json::from_str(policy_json)
        .map_err(|e| format!("invalid landlock policy JSON: {e}"))?;

    apply_landlock(&policy)?;

    let err = Command::new(program).args(rest).exec();
    Err(format!("failed to exec sandboxed command `{program}`: {err}"))
}

#[cfg(target_os = "linux")]
pub fn probe_landlock_abi() -> Result<i32, String> {
    use nix::libc;
    const LANDLOCK_CREATE_RULESET_VERSION: u32 = 1 << 0;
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
pub fn apply_landlock(policy: &ResolvedSandboxPolicy) -> Result<(), String> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    use std::path::Path;

    use nix::libc;

    // Landlock FS access rights (Linux uapi/linux/landlock.h).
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

    const LANDLOCK_RULE_PATH_BENEATH: u32 = 1;
    const LANDLOCK_RULE_NET_PORT: u32 = 2;

    #[repr(C)]
    struct RulesetAttr {
        handled_access_fs: u64,
        handled_access_net: u64,
    }

    #[repr(C, packed)]
    struct PathBeneathAttr {
        allowed_access: u64,
        parent_fd: i32,
    }

    #[repr(C)]
    struct NetPortAttr {
        allowed_access: u64,
        port: u64,
    }

    let abi = match probe_landlock_abi() {
        Ok(abi) => abi,
        Err(err) => {
            if policy.fail_closed {
                return Err(format!("execution.sandboxUnsupported: {err}"));
            }
            return Ok(());
        }
    };

    if policy.restrict_network && abi < 4 {
        if policy.fail_closed {
            return Err(format!(
                "execution.sandboxUnsupported: restrictNetwork requires Landlock ABI v4+ (Linux 6.7+), kernel supports v{abi}"
            ));
        }
    }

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

    let handled_net = if policy.restrict_network && abi >= 4 {
        NET_BIND_TCP | NET_CONNECT_TCP
    } else {
        0
    };

    let attr = RulesetAttr {
        handled_access_fs: handled_fs,
        handled_access_net: handled_net,
    };
    let attr_size = if abi >= 4 {
        std::mem::size_of::<RulesetAttr>()
    } else {
        std::mem::size_of::<u64>()
    };

    let ruleset_fd = unsafe {
        libc::syscall(
            libc::SYS_landlock_create_ruleset,
            &attr as *const RulesetAttr,
            attr_size,
            0u32,
        )
    };
    if ruleset_fd < 0 {
        let err = std::io::Error::last_os_error();
        return Err(format!("landlock_create_ruleset failed: {err}"));
    }
    let ruleset_fd = ruleset_fd as i32;

    let read_access_dir = (FS_EXECUTE | FS_READ_FILE | FS_READ_DIR) & handled_fs;
    let read_access_file = (FS_EXECUTE | FS_READ_FILE) & handled_fs;
    let write_access_dir = handled_fs;
    let write_access_file = (FS_EXECUTE | FS_READ_FILE | FS_WRITE_FILE | FS_TRUNCATE | FS_IOCTL_DEV) & handled_fs;

    let add_path_rule = |path_str: &str, writable: bool| -> Result<(), String> {
        let path = Path::new(path_str);
        if !path.exists() {
            return Ok(());
        }
        let is_dir = path.is_dir();
        let c_path = CString::new(path.as_os_str().as_bytes())
            .map_err(|_| format!("invalid path for landlock: {path_str}"))?;
        let fd = unsafe { libc::open(c_path.as_ptr(), libc::O_PATH | libc::O_CLOEXEC) };
        if fd < 0 {
            return Ok(());
        }
        let allowed_access = match (writable, is_dir) {
            (true, true) => write_access_dir,
            (true, false) => write_access_file,
            (false, true) => read_access_dir,
            (false, false) => read_access_file,
        };
        let rule = PathBeneathAttr {
            allowed_access,
            parent_fd: fd,
        };
        let rc = unsafe {
            libc::syscall(
                libc::SYS_landlock_add_rule,
                ruleset_fd,
                LANDLOCK_RULE_PATH_BENEATH,
                &rule as *const PathBeneathAttr,
                0u32,
            )
        };
        unsafe {
            libc::close(fd);
        }
        if rc < 0 {
            let err = std::io::Error::last_os_error();
            return Err(format!("landlock_add_rule({path_str}) failed: {err}"));
        }
        Ok(())
    };

    let result = (|| -> Result<(), String> {
        for path in &policy.read_paths {
            add_path_rule(path, false)?;
        }
        for path in &policy.write_paths {
            add_path_rule(path, true)?;
        }
        if handled_net != 0 {
            for port in &policy.allow_tcp_connect {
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
                    let err = std::io::Error::last_os_error();
                    return Err(format!("landlock_add_rule(port {port}) failed: {err}"));
                }
            }
        }

        let no_new_privs = unsafe { libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) };
        if no_new_privs < 0 {
            let err = std::io::Error::last_os_error();
            return Err(format!("prctl(PR_SET_NO_NEW_PRIVS) failed: {err}"));
        }
        let restrict = unsafe { libc::syscall(libc::SYS_landlock_restrict_self, ruleset_fd, 0u32) };
        if restrict < 0 {
            let err = std::io::Error::last_os_error();
            return Err(format!("landlock_restrict_self failed: {err}"));
        }
        Ok(())
    })();

    unsafe {
        libc::close(ruleset_fd);
    }
    result
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;
    use crate::capability::sandbox::SandboxProfile;
    use std::fs;
    use std::process::Command;

    #[test]
    fn enforces_landlock_workspace_write_and_blocks_outside_access_when_supported() {
        if probe_landlock_abi().is_err() {
            return;
        }
        let ws = tempfile::tempdir().unwrap();
        let outside = tempfile::tempdir().unwrap();
        let secret_file = outside.path().join("id_ed25519");
        fs::write(&secret_file, "top-secret-key").unwrap();

        let policy = ResolvedSandboxPolicy {
            profile: SandboxProfile::Strict,
            read_paths: vec![
                "/usr".into(),
                "/lib".into(),
                "/lib64".into(),
                "/bin".into(),
                "/etc".into(),
                "/dev/null".into(),
                ws.path().to_string_lossy().into_owned(),
            ],
            write_paths: vec![
                "/dev/null".into(),
                ws.path().to_string_lossy().into_owned(),
            ],
            restrict_network: false,
            allow_tcp_connect: vec![],
            fail_closed: true,
        };
        let policy_json = serde_json::to_string(&policy).unwrap();
        let exe = std::env::current_exe().unwrap();

        // Notice: `current_exe()` in `cargo test` is the test harness binary, which
        // doesn't call `try_run_sandbox_wrapper()`. Instead test `apply_landlock`
        // directly in a forked child process so it runs reliably in `cargo test`!
        let _ = (policy_json, exe);

        let inside_file = ws.path().join("ok.txt");
        let outside_write = outside.path().join("nope.txt");

        let pid = unsafe { nix::libc::fork() };
        assert!(pid >= 0, "fork failed");
        if pid == 0 {
            if apply_landlock(&policy).is_err() {
                std::process::exit(10);
            }
            // Write inside workspace must succeed.
            if fs::write(&inside_file, "hello").is_err() {
                std::process::exit(11);
            }
            // Write outside workspace must fail with EACCES.
            if fs::write(&outside_write, "escape").is_ok() {
                std::process::exit(12);
            }
            // Read secret outside allowed paths must fail with EACCES.
            if fs::read_to_string(&secret_file).is_ok() {
                std::process::exit(13);
            }
            std::process::exit(0);
        } else {
            let mut status: nix::libc::c_int = 0;
            let waited = unsafe { nix::libc::waitpid(pid, &mut status, 0) };
            assert_eq!(waited, pid);
            assert!(
                nix::libc::WIFEXITED(status) && nix::libc::WEXITSTATUS(status) == 0,
                "landlock child check failed with exit status {:?}",
                nix::libc::WEXITSTATUS(status)
            );
            assert_eq!(fs::read_to_string(&inside_file).unwrap(), "hello");
            assert!(!outside_write.exists());
        }
        let _ = Command::new("true");
    }
}
