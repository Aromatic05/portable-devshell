use std::path::PathBuf;

use serde::{Deserialize, Serialize};

#[cfg_attr(not(any(target_os = "linux", target_os = "android")), allow(dead_code))]
#[derive(Clone, Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContainerState {
    pub pid: u32,
    pub rootfs: String,
    pub hostname: String,
    pub started_at_ms: u64,
    #[serde(default)]
    pub start_time_ticks: Option<u64>,
    pub uts_isolated: bool,
    pub ipc_isolated: bool,
    pub mnt_ns: String,
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContainerStatus {
    pub running: bool,
    pub pid: Option<u32>,
    pub rootfs: Option<String>,
    pub hostname: Option<String>,
    pub mnt_ns: Option<String>,
}

#[cfg_attr(not(any(target_os = "linux", target_os = "android")), allow(dead_code))]
pub struct StartOptions {
    pub rootfs: PathBuf,
    pub state_dir: PathBuf,
    pub hostname: String,
    pub bind_storage: bool,
    pub mirror_url: Option<String>,
    pub username: Option<String>,
    pub arch_hint: Option<String>,
    pub optimize_android: bool,
}

#[cfg_attr(not(any(target_os = "linux", target_os = "android")), allow(dead_code))]
pub struct EnterOptions {
    pub state_dir: PathBuf,
    pub user: String,
    pub cwd: Option<String>,
    pub envs: Vec<(String, String)>,
    pub command: Vec<String>,
}

#[cfg(any(target_os = "linux", target_os = "android"))]
pub use linux_impl::{enter, start, status, stop};

#[cfg(not(any(target_os = "linux", target_os = "android")))]
pub fn status(_state_dir: &std::path::Path) -> Result<ContainerStatus, String> {
    Err("devshell-android-container is only supported on Linux and Android".to_string())
}

#[cfg(not(any(target_os = "linux", target_os = "android")))]
pub fn start(_options: StartOptions) -> Result<ContainerStatus, String> {
    Err("devshell-android-container is only supported on Linux and Android".to_string())
}

#[cfg(not(any(target_os = "linux", target_os = "android")))]
pub fn stop(_state_dir: &std::path::Path) -> Result<bool, String> {
    Err("devshell-android-container is only supported on Linux and Android".to_string())
}

#[cfg(not(any(target_os = "linux", target_os = "android")))]
pub fn enter(_options: EnterOptions) -> Result<(), String> {
    Err("devshell-android-container is only supported on Linux and Android".to_string())
}

#[cfg(any(target_os = "linux", target_os = "android"))]
mod linux_impl {
    use std::ffi::CString;
    use std::fs;
    use std::io::{Read, Write};
    use std::os::fd::FromRawFd;
    use std::os::unix::ffi::OsStrExt;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

    use super::{ContainerState, ContainerStatus, EnterOptions, StartOptions};
    use crate::bootstrap::{AID_INET_GID, AID_NET_RAW_GID, prepare_arch_rootfs};

    static STOP_REQUESTED: AtomicBool = AtomicBool::new(false);

    extern "C" fn handle_stop_signal(_sig: libc::c_int) {
        STOP_REQUESTED.store(true, Ordering::SeqCst);
    }

    pub fn status(state_dir: &Path) -> Result<ContainerStatus, String> {
        let Some(state) = read_state(state_dir)? else {
            return Ok(ContainerStatus {
                running: false,
                pid: None,
                rootfs: None,
                hostname: None,
                mnt_ns: None,
            });
        };
        if is_container_alive(&state) {
            Ok(ContainerStatus {
                running: true,
                pid: Some(state.pid),
                rootfs: Some(state.rootfs),
                hostname: Some(state.hostname),
                mnt_ns: Some(state.mnt_ns),
            })
        } else {
            Ok(ContainerStatus {
                running: false,
                pid: None,
                rootfs: Some(state.rootfs),
                hostname: Some(state.hostname),
                mnt_ns: None,
            })
        }
    }

    pub fn start(options: StartOptions) -> Result<ContainerStatus, String> {
        if unsafe { libc::geteuid() } != 0 {
            return Err("devshell-android-container start requires root privileges".to_string());
        }
        let rootfs = fs::canonicalize(&options.rootfs)
            .map_err(|err| format!("invalid rootfs {}: {err}", options.rootfs.display()))?;
        fs::create_dir_all(&options.state_dir)
            .map_err(|err| format!("failed to create {}: {err}", options.state_dir.display()))?;

        if let Some(existing) = read_state(&options.state_dir)? {
            if is_container_alive(&existing) {
                return Ok(ContainerStatus {
                    running: true,
                    pid: Some(existing.pid),
                    rootfs: Some(existing.rootfs),
                    hostname: Some(existing.hostname),
                    mnt_ns: Some(existing.mnt_ns),
                });
            }
            let _ = fs::remove_file(state_file(&options.state_dir));
        }

        prepare_arch_rootfs(
            &rootfs,
            options.mirror_url.as_deref(),
            options.username.as_deref(),
            options.arch_hint.as_deref(),
        )?;

        if options.optimize_android {
            best_effort_android_optimizations();
        }

        let mut pipe_fds = [0i32; 2];
        if unsafe { libc::pipe2(pipe_fds.as_mut_ptr(), libc::O_CLOEXEC) } != 0 {
            return Err(format!(
                "failed to create readiness pipe: {}",
                std::io::Error::last_os_error()
            ));
        }
        let read_fd = pipe_fds[0];
        let write_fd = pipe_fds[1];

        let pid = unsafe { libc::fork() };
        if pid < 0 {
            unsafe {
                libc::close(read_fd);
                libc::close(write_fd);
            }
            return Err(format!(
                "failed to fork container supervisor: {}",
                std::io::Error::last_os_error()
            ));
        }

        if pid == 0 {
            unsafe {
                libc::close(read_fd);
            }
            let mut status_pipe = unsafe { fs::File::from_raw_fd(write_fd) };
            match run_supervisor(
                &rootfs,
                &options.state_dir,
                &options.hostname,
                options.bind_storage,
            ) {
                Ok(state) => {
                    let payload = serde_json::to_string(&state).unwrap_or_default();
                    let _ = writeln!(status_pipe, "OK:{payload}");
                    drop(status_pipe);
                    supervisor_loop();
                    unsafe { libc::_exit(0) };
                }
                Err(err) => {
                    let _ = writeln!(status_pipe, "ERR:{err}");
                    drop(status_pipe);
                    unsafe { libc::_exit(1) };
                }
            }
        }

        // Parent: wait for supervisor readiness report.
        unsafe {
            libc::close(write_fd);
        }
        let mut reader = unsafe { fs::File::from_raw_fd(read_fd) };
        let mut message = String::new();
        let _ = reader.read_to_string(&mut message);
        let trimmed = message.trim();
        if let Some(json_payload) = trimmed.strip_prefix("OK:") {
            let state: ContainerState = serde_json::from_str(json_payload)
                .map_err(|err| format!("invalid supervisor state payload: {err}"))?;
            Ok(ContainerStatus {
                running: true,
                pid: Some(state.pid),
                rootfs: Some(state.rootfs),
                hostname: Some(state.hostname),
                mnt_ns: Some(state.mnt_ns),
            })
        } else if let Some(err) = trimmed.strip_prefix("ERR:") {
            let mut child_status = 0i32;
            unsafe {
                libc::waitpid(pid, &mut child_status, 0);
            }
            Err(err.to_string())
        } else {
            let mut child_status = 0i32;
            unsafe {
                libc::waitpid(pid, &mut child_status, 0);
            }
            Err("container supervisor exited before signaling readiness".to_string())
        }
    }

    pub fn stop(state_dir: &Path) -> Result<bool, String> {
        if unsafe { libc::geteuid() } != 0 {
            return Err("devshell-android-container stop requires root privileges".to_string());
        }
        let Some(state) = read_state(state_dir)? else {
            return Ok(false);
        };
        let my_pid = std::process::id();
        let mut pids = find_pids_in_mnt_ns(&state.mnt_ns, my_pid);
        if !pids.contains(&state.pid) && is_container_alive(&state) {
            pids.push(state.pid);
        }

        for pid in &pids {
            let expected_start = if *pid == state.pid {
                state.start_time_ticks
            } else {
                None
            };
            signal_verified_pid(*pid, &state.mnt_ns, expected_start, libc::SIGTERM);
        }

        let deadline = Instant::now() + Duration::from_secs(4);
        while Instant::now() < deadline {
            let alive = find_pids_in_mnt_ns(&state.mnt_ns, my_pid);
            if alive.is_empty() && !is_container_alive(&state) {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }

        let remaining = find_pids_in_mnt_ns(&state.mnt_ns, my_pid);
        for pid in remaining {
            let expected_start = if pid == state.pid {
                state.start_time_ticks
            } else {
                None
            };
            signal_verified_pid(pid, &state.mnt_ns, expected_start, libc::SIGKILL);
        }
        if is_container_alive(&state) {
            signal_verified_pid(
                state.pid,
                &state.mnt_ns,
                state.start_time_ticks,
                libc::SIGKILL,
            );
        }

        let _ = fs::remove_file(state_file(state_dir));
        Ok(true)
    }

    pub fn enter(options: EnterOptions) -> Result<(), String> {
        if unsafe { libc::geteuid() } != 0 {
            return Err("devshell-android-container enter requires root privileges".to_string());
        }
        let state = read_state(&options.state_dir)?
            .ok_or_else(|| "container is not running (missing state)".to_string())?;
        if !is_container_alive(&state) {
            return Err(format!(
                "container supervisor pid {} is no longer running",
                state.pid
            ));
        }

        enter_namespace(state.pid, "mnt", libc::CLONE_NEWNS)?;
        if state.uts_isolated {
            let _ = enter_namespace(state.pid, "uts", libc::CLONE_NEWUTS);
        }
        if state.ipc_isolated {
            let _ = enter_namespace(state.pid, "ipc", libc::CLONE_NEWIPC);
        }

        let root_cstr = c_path(Path::new(&state.rootfs))?;
        if unsafe { libc::chroot(root_cstr.as_ptr()) } != 0 {
            return Err(format!(
                "chroot({}) failed: {}",
                state.rootfs,
                std::io::Error::last_os_error()
            ));
        }
        if unsafe { libc::chdir(c"/".as_ptr()) } != 0 {
            return Err(format!(
                "chdir(/) failed: {}",
                std::io::Error::last_os_error()
            ));
        }

        let (uid, gid, home_dir, login_shell) = resolve_passwd_user(&options.user)?;

        // Always include Android AID_INET (3003) and AID_NET_RAW (3004) so sockets work
        // on Android kernels compiled with CONFIG_ANDROID_PARANOID_NETWORK=y.
        let mut groups: Vec<libc::gid_t> = vec![gid, AID_INET_GID, AID_NET_RAW_GID];
        groups.sort_unstable();
        groups.dedup();
        if unsafe { libc::setgroups(groups.len() as _, groups.as_ptr()) } != 0 {
            return Err(format!(
                "setgroups failed: {}",
                std::io::Error::last_os_error()
            ));
        }
        if uid != 0 || gid != 0 {
            if unsafe { libc::setresgid(gid, gid, gid) } != 0 {
                return Err(format!(
                    "setresgid({gid}) failed: {}",
                    std::io::Error::last_os_error()
                ));
            }
            if unsafe { libc::setresuid(uid, uid, uid) } != 0 {
                return Err(format!(
                    "setresuid({uid}) failed: {}",
                    std::io::Error::last_os_error()
                ));
            }
        }

        let target_cwd = options.cwd.unwrap_or_else(|| home_dir.clone());
        if let Ok(cwd_cstr) = CString::new(target_cwd.as_str())
            && unsafe { libc::chdir(cwd_cstr.as_ptr()) } != 0
        {
            let _ = unsafe { libc::chdir(c"/".as_ptr()) };
        }

        // Build clean Linux container environment.
        let mut env_pairs: Vec<(String, String)> = vec![
            (
                "PATH".into(),
                "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin".into(),
            ),
            ("HOME".into(), home_dir),
            ("USER".into(), options.user.clone()),
            ("LOGNAME".into(), options.user.clone()),
            (
                "TERM".into(),
                std::env::var("TERM")
                    .ok()
                    .filter(|v| !v.is_empty())
                    .unwrap_or_else(|| "xterm-256color".into()),
            ),
            ("COLORTERM".into(), "truecolor".into()),
            ("LANG".into(), "C.UTF-8".into()),
            ("DEVSHELL_ANDROID_CONTAINER".into(), "1".into()),
            ("PORTABLE_DEVSHELL_DISABLE_SELF_UPDATE".into(), "1".into()),
        ];
        for (k, v) in options.envs {
            env_pairs.retain(|(existing, _)| existing != &k);
            env_pairs.push((k, v));
        }

        let argv_strings = if options.command.is_empty() {
            let shell = if Path::new(&login_shell).is_file() {
                login_shell
            } else if Path::new("/bin/bash").is_file() {
                "/bin/bash".to_string()
            } else {
                "/bin/sh".to_string()
            };
            if shell.ends_with("bash") || shell.ends_with("zsh") {
                vec![shell, "-l".to_string()]
            } else {
                vec![shell]
            }
        } else {
            options.command
        };

        let c_argv: Vec<CString> = argv_strings
            .iter()
            .map(|arg| {
                CString::new(arg.as_str()).map_err(|_| "NUL in command argument".to_string())
            })
            .collect::<Result<_, _>>()?;
        let mut argv_ptrs: Vec<*const libc::c_char> = c_argv.iter().map(|s| s.as_ptr()).collect();
        argv_ptrs.push(std::ptr::null());

        // Set environment in-process so execvp resolves PATH cleanly.
        unsafe {
            libc::clearenv();
            for (k, v) in &env_pairs {
                if let (Ok(ck), Ok(cv)) = (CString::new(k.as_str()), CString::new(v.as_str())) {
                    libc::setenv(ck.as_ptr(), cv.as_ptr(), 1);
                }
            }
            libc::execvp(argv_ptrs[0], argv_ptrs.as_ptr());
        }
        Err(format!(
            "execvp({}) failed: {}",
            argv_strings[0],
            std::io::Error::last_os_error()
        ))
    }

    fn run_supervisor(
        rootfs: &Path,
        state_dir: &Path,
        hostname: &str,
        bind_storage: bool,
    ) -> Result<ContainerState, String> {
        if unsafe { libc::setsid() } < 0 {
            return Err(format!(
                "setsid failed: {}",
                std::io::Error::last_os_error()
            ));
        }

        // Redirect stdio to /dev/null so parent SSH/su pipes do not hang.
        if let Ok(devnull) = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open("/dev/null")
        {
            use std::os::fd::AsRawFd;
            let fd = devnull.as_raw_fd();
            unsafe {
                libc::dup2(fd, libc::STDIN_FILENO);
                libc::dup2(fd, libc::STDOUT_FILENO);
                libc::dup2(fd, libc::STDERR_FILENO);
            }
        }

        // Isolate mount namespace (always supported on Android kernels).
        if unsafe { libc::unshare(libc::CLONE_NEWNS) } != 0 {
            return Err(format!(
                "unshare(CLONE_NEWNS) failed: {}",
                std::io::Error::last_os_error()
            ));
        }

        // Best-effort UTS and IPC namespaces (stock Android kernels sometimes omit IPC_NS).
        let uts_isolated = unsafe { libc::unshare(libc::CLONE_NEWUTS) } == 0;
        if uts_isolated {
            let host_bytes = hostname.as_bytes();
            let _ = unsafe { libc::sethostname(host_bytes.as_ptr().cast(), host_bytes.len()) };
        }
        let ipc_isolated = unsafe { libc::unshare(libc::CLONE_NEWIPC) } == 0;

        // Prevent mount propagation to Android host.
        raw_mount(
            None,
            Path::new("/"),
            None,
            libc::MS_REC | libc::MS_PRIVATE,
            None,
        )?;

        // Ensure rootfs is itself a mount point.
        raw_mount(
            Some(rootfs),
            rootfs,
            None,
            libc::MS_BIND | libc::MS_REC,
            None,
        )?;

        // Validate all mount target directories via O_NOFOLLOW before mounting so a
        // symlink inside rootfs can never redirect a mount onto the Android host.
        {
            let root_dir = crate::rootfs_fs::RootfsDir::open(rootfs)?;
            for rel in ["proc", "sys", "dev", "tmp", "run"] {
                root_dir.ensure_dir(rel, 0o755)?;
            }
            if bind_storage {
                root_dir.ensure_dir("storage/emulated/0", 0o755)?;
            }
        }

        // Mount virtual filesystems inside rootfs.
        raw_mount(
            Some(Path::new("proc")),
            &rootfs.join("proc"),
            Some("proc"),
            libc::MS_NOSUID | libc::MS_NODEV | libc::MS_NOEXEC,
            None,
        )?;
        let _ = raw_mount(
            Some(Path::new("sysfs")),
            &rootfs.join("sys"),
            Some("sysfs"),
            libc::MS_RDONLY | libc::MS_NOSUID | libc::MS_NODEV | libc::MS_NOEXEC,
            None,
        );
        // Mount an isolated tmpfs for /dev so we never mutate Android's host /dev
        // and can cleanly host /dev/pts, /dev/ptmx, and /dev/shm (missing on Android).
        let dev_dir = rootfs.join("dev");
        let _ = fs::create_dir_all(&dev_dir);
        raw_mount(
            Some(Path::new("tmpfs")),
            &dev_dir,
            Some("tmpfs"),
            libc::MS_NOSUID,
            Some("mode=0755,size=65536k"),
        )?;
        for node in ["null", "zero", "full", "random", "urandom", "tty"] {
            let host_node = Path::new("/dev").join(node);
            let dst_node = dev_dir.join(node);
            if host_node.exists() {
                let _ = fs::File::create(&dst_node);
                let _ = raw_mount(Some(&host_node), &dst_node, None, libc::MS_BIND, None);
            }
        }
        for (link_name, target) in [
            ("fd", "/proc/self/fd"),
            ("stdin", "/proc/self/fd/0"),
            ("stdout", "/proc/self/fd/1"),
            ("stderr", "/proc/self/fd/2"),
        ] {
            let _ = std::os::unix::fs::symlink(target, dev_dir.join(link_name));
        }

        let pts_target = dev_dir.join("pts");
        fs::create_dir_all(&pts_target)
            .map_err(|err| format!("failed to create {}: {err}", pts_target.display()))?;
        let mut newinstance_pts = false;
        if raw_mount(
            Some(Path::new("devpts")),
            &pts_target,
            Some("devpts"),
            libc::MS_NOSUID | libc::MS_NOEXEC,
            Some("newinstance,ptmxmode=0666,mode=0620,gid=5"),
        )
        .is_ok()
            || raw_mount(
                Some(Path::new("devpts")),
                &pts_target,
                Some("devpts"),
                libc::MS_NOSUID | libc::MS_NOEXEC,
                Some("newinstance,ptmxmode=0666,mode=0620"),
            )
            .is_ok()
        {
            newinstance_pts = true;
        } else {
            let _ = raw_mount(
                Some(Path::new("/dev/pts")),
                &pts_target,
                None,
                libc::MS_BIND,
                None,
            );
        }

        if newinstance_pts {
            let _ = std::os::unix::fs::symlink("pts/ptmx", dev_dir.join("ptmx"));
        } else if Path::new("/dev/ptmx").exists() {
            let dst_ptmx = dev_dir.join("ptmx");
            let _ = fs::File::create(&dst_ptmx);
            let _ = raw_mount(
                Some(Path::new("/dev/ptmx")),
                &dst_ptmx,
                None,
                libc::MS_BIND,
                None,
            );
        }

        let shm_dir = dev_dir.join("shm");
        fs::create_dir_all(&shm_dir)
            .map_err(|err| format!("failed to create {}: {err}", shm_dir.display()))?;
        raw_mount(
            Some(Path::new("tmpfs")),
            &shm_dir,
            Some("tmpfs"),
            libc::MS_NOSUID | libc::MS_NODEV,
            Some("mode=1777"),
        )?;

        raw_mount(
            Some(Path::new("tmpfs")),
            &rootfs.join("tmp"),
            Some("tmpfs"),
            libc::MS_NOSUID | libc::MS_NODEV,
            Some("mode=1777"),
        )?;
        raw_mount(
            Some(Path::new("tmpfs")),
            &rootfs.join("run"),
            Some("tmpfs"),
            libc::MS_NOSUID | libc::MS_NODEV,
            Some("mode=0755"),
        )?;

        if bind_storage {
            let storage_src = Path::new("/storage/emulated/0");
            if storage_src.is_dir() {
                let storage_dst = rootfs.join("storage/emulated/0");
                let _ = fs::create_dir_all(&storage_dst);
                let _ = raw_mount(
                    Some(storage_src),
                    &storage_dst,
                    None,
                    libc::MS_BIND | libc::MS_REC,
                    None,
                );
            }
        }

        let pid = std::process::id();
        let mnt_ns = fs::read_link("/proc/self/ns/mnt")
            .map(|p| p.to_string_lossy().into_owned())
            .map_err(|err| format!("failed to read container mount namespace identity: {err}"))?;
        let started_at_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap_or_default()
            .as_millis() as u64;

        let state = ContainerState {
            pid,
            rootfs: rootfs.to_string_lossy().into_owned(),
            hostname: hostname.to_string(),
            started_at_ms,
            start_time_ticks: read_proc_start_time(pid),
            uts_isolated,
            ipc_isolated,
            mnt_ns,
        };

        // Persist state on host filesystem before chrooting.
        let serialized = serde_json::to_string_pretty(&state)
            .map_err(|err| format!("failed to serialize container state: {err}"))?;
        fs::write(state_file(state_dir), serialized)
            .map_err(|err| format!("failed to write container state: {err}"))?;

        let root_cstr = c_path(rootfs)?;
        if unsafe { libc::chroot(root_cstr.as_ptr()) } != 0 {
            return Err(format!(
                "chroot({}) failed: {}",
                rootfs.display(),
                std::io::Error::last_os_error()
            ));
        }
        if unsafe { libc::chdir(c"/".as_ptr()) } != 0 {
            return Err(format!(
                "chdir(/) failed: {}",
                std::io::Error::last_os_error()
            ));
        }

        unsafe {
            libc::signal(
                libc::SIGTERM,
                handle_stop_signal as *const () as libc::sighandler_t,
            );
            libc::signal(
                libc::SIGINT,
                handle_stop_signal as *const () as libc::sighandler_t,
            );
        }

        Ok(state)
    }

    fn supervisor_loop() {
        while !STOP_REQUESTED.load(Ordering::SeqCst) {
            let mut status = 0i32;
            while unsafe { libc::waitpid(-1, &mut status, libc::WNOHANG) } > 0 {}
            std::thread::sleep(Duration::from_millis(250));
        }
    }

    fn raw_mount(
        source: Option<&Path>,
        target: &Path,
        fstype: Option<&str>,
        flags: libc::c_ulong,
        data: Option<&str>,
    ) -> Result<(), String> {
        let c_src = source.map(c_path).transpose()?;
        let c_tgt = c_path(target)?;
        let c_fs = fstype
            .map(|s| CString::new(s).map_err(|_| "NUL in fstype".to_string()))
            .transpose()?;
        let c_data = data
            .map(|s| CString::new(s).map_err(|_| "NUL in mount data".to_string()))
            .transpose()?;

        let rc = unsafe {
            libc::mount(
                c_src.as_ref().map_or(std::ptr::null(), |s| s.as_ptr()),
                c_tgt.as_ptr(),
                c_fs.as_ref().map_or(std::ptr::null(), |s| s.as_ptr()),
                flags,
                c_data
                    .as_ref()
                    .map_or(std::ptr::null(), |s| s.as_ptr().cast()),
            )
        };
        if rc == 0 {
            return Ok(());
        }
        let err = std::io::Error::last_os_error();
        if err.raw_os_error() == Some(libc::EBUSY) {
            return Ok(());
        }
        Err(format!(
            "mount({:?} -> {}, {:?}) failed: {err}",
            source,
            target.display(),
            fstype
        ))
    }

    fn enter_namespace(pid: u32, ns_name: &str, nstype: libc::c_int) -> Result<(), String> {
        let path = format!("/proc/{pid}/ns/{ns_name}");
        let c_ns = CString::new(path.as_str()).map_err(|_| "invalid ns path".to_string())?;
        let fd = unsafe { libc::open(c_ns.as_ptr(), libc::O_RDONLY | libc::O_CLOEXEC) };
        if fd < 0 {
            return Err(format!(
                "failed to open {path}: {}",
                std::io::Error::last_os_error()
            ));
        }
        let rc = unsafe { libc::setns(fd, nstype) };
        let err = std::io::Error::last_os_error();
        unsafe {
            libc::close(fd);
        }
        if rc != 0 {
            return Err(format!("setns({path}) failed: {err}"));
        }
        Ok(())
    }

    fn best_effort_android_optimizations() {
        if !Path::new("/system/bin/cmd").is_file() {
            return;
        }
        let _ = std::process::Command::new("/system/bin/mount")
            .args(["-o", "remount,suid", "/data"])
            .status();
        let _ = std::process::Command::new("/system/bin/cmd")
            .args([
                "device_config",
                "put",
                "activity_manager",
                "max_phantom_processes",
                "2147483647",
            ])
            .status();
    }

    fn resolve_passwd_user(username: &str) -> Result<(u32, u32, String, String), String> {
        if username == "root" {
            return Ok((0, 0, "/root".to_string(), "/bin/bash".to_string()));
        }
        let passwd = fs::read_to_string("/etc/passwd")
            .map_err(|err| format!("failed to read /etc/passwd: {err}"))?;
        for line in passwd.lines() {
            let parts: Vec<&str> = line.split(':').collect();
            if parts.len() >= 7 && parts[0] == username {
                let uid = parts[2]
                    .parse::<u32>()
                    .map_err(|_| format!("invalid uid for user {username}"))?;
                let gid = parts[3]
                    .parse::<u32>()
                    .map_err(|_| format!("invalid gid for user {username}"))?;
                let home = if parts[5].is_empty() {
                    "/".to_string()
                } else {
                    parts[5].to_string()
                };
                let shell = if parts[6].is_empty() {
                    "/bin/bash".to_string()
                } else {
                    parts[6].to_string()
                };
                return Ok((uid, gid, home, shell));
            }
        }
        Err(format!(
            "user '{username}' not found in container /etc/passwd"
        ))
    }

    fn state_file(state_dir: &Path) -> PathBuf {
        state_dir.join("state.json")
    }

    fn read_state(state_dir: &Path) -> Result<Option<ContainerState>, String> {
        let path = state_file(state_dir);
        match fs::read_to_string(&path) {
            Ok(raw) => serde_json::from_str(&raw)
                .map(Some)
                .map_err(|err| format!("invalid {}: {err}", path.display())),
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(err) => Err(format!("failed to read {}: {err}", path.display())),
        }
    }

    fn pid_exists(pid: u32) -> bool {
        unsafe { libc::kill(pid as libc::pid_t, 0) == 0 }
    }

    fn parse_proc_stat_start_time(stat_content: &str) -> Option<u64> {
        // /proc/<pid>/stat format: "<pid> (<comm>) <state> <ppid> ... <starttime>"
        // Field 22 (1-indexed) is starttime; after the last ')', <state> is index 0, so starttime is index 19.
        let rparen = stat_content.rfind(')')?;
        let after = stat_content.get(rparen + 1..)?.trim_start();
        after.split_whitespace().nth(19)?.parse::<u64>().ok()
    }

    fn read_proc_start_time(pid: u32) -> Option<u64> {
        let content = fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
        parse_proc_stat_start_time(&content)
    }

    fn verify_pid_identity(
        pid: u32,
        expected_mnt_ns: &str,
        expected_start_time: Option<u64>,
    ) -> bool {
        if expected_mnt_ns.is_empty() || !pid_exists(pid) {
            return false;
        }
        let ns_matches = fs::read_link(format!("/proc/{pid}/ns/mnt"))
            .map(|link| link.to_string_lossy() == expected_mnt_ns)
            .unwrap_or(false);
        if !ns_matches {
            return false;
        }
        if let Some(expected_ticks) = expected_start_time {
            return read_proc_start_time(pid) == Some(expected_ticks);
        }
        true
    }

    fn signal_verified_pid(
        pid: u32,
        expected_mnt_ns: &str,
        expected_start_time: Option<u64>,
        sig: libc::c_int,
    ) {
        if !verify_pid_identity(pid, expected_mnt_ns, expected_start_time) {
            return;
        }
        // Open a pidfd when supported by the kernel, re-verify identity while holding the pidfd
        // so a recycled PID cannot be signaled, then deliver via pidfd_send_signal.
        let pidfd =
            unsafe { libc::syscall(libc::SYS_pidfd_open, pid as libc::pid_t, 0 as libc::c_uint) };
        if pidfd >= 0 {
            if verify_pid_identity(pid, expected_mnt_ns, expected_start_time) {
                unsafe {
                    libc::syscall(
                        libc::SYS_pidfd_send_signal,
                        pidfd as libc::c_int,
                        sig,
                        std::ptr::null::<libc::siginfo_t>(),
                        0 as libc::c_uint,
                    );
                }
            }
            unsafe {
                libc::close(pidfd as libc::c_int);
            }
            return;
        }
        // Fallback for older kernels without pidfd_open: re-verify immediately before kill.
        if verify_pid_identity(pid, expected_mnt_ns, expected_start_time) {
            unsafe {
                libc::kill(pid as libc::pid_t, sig);
            }
        }
    }

    fn is_container_alive(state: &ContainerState) -> bool {
        verify_pid_identity(state.pid, &state.mnt_ns, state.start_time_ticks)
    }

    fn find_pids_in_mnt_ns(mnt_ns: &str, exclude_pid: u32) -> Vec<u32> {
        if mnt_ns.is_empty() {
            return Vec::new();
        }
        let mut matched = Vec::new();
        let Ok(entries) = fs::read_dir("/proc") else {
            return matched;
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some(pid) = name.to_str().and_then(|s| s.parse::<u32>().ok()) else {
                continue;
            };
            if pid == exclude_pid {
                continue;
            }
            if let Ok(link) = fs::read_link(format!("/proc/{pid}/ns/mnt"))
                && link.to_string_lossy() == mnt_ns
            {
                matched.push(pid);
            }
        }
        matched
    }

    fn c_path(path: &Path) -> Result<CString, String> {
        CString::new(path.as_os_str().as_bytes())
            .map_err(|_| format!("path contains NUL byte: {}", path.display()))
    }

    #[cfg(test)]
    mod tests;
}
