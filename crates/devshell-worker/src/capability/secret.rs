use std::fs::{self, File, OpenOptions};
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::process::Stdio;

use uuid::Uuid;

use crate::instance::sandbox::SecurityPolicy;
use crate::instance::sandbox::path::{
    FilesystemCapability, PathNamespace, parse_requested_path, resolve_create_target,
    resolve_existing_target,
};
use crate::tool::ToolError;

pub const DEFAULT_MAX_SECRET_BYTES: usize = 256 * 1024;
pub const HARD_MAX_SECRET_BYTES: usize = 1024 * 1024;

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum SshTransportMode {
    Auto,
    Sftp,
    SshPipe,
}

impl SshTransportMode {
    pub fn parse(raw: Option<&str>) -> Result<Self, ToolError> {
        match raw.unwrap_or("auto") {
            "auto" => Ok(Self::Auto),
            "sftp" => Ok(Self::Sftp),
            "ssh-pipe" => Ok(Self::SshPipe),
            other => Err(ToolError::new(
                "secret.invalidTransport",
                format!("unsupported secret ssh transport: {other}"),
            )),
        }
    }
}

pub fn validate_max_bytes(max_bytes: Option<usize>) -> Result<usize, ToolError> {
    let limit = max_bytes.unwrap_or(DEFAULT_MAX_SECRET_BYTES);
    if limit == 0 || limit > HARD_MAX_SECRET_BYTES {
        return Err(ToolError::new(
            "secret.invalidLimit",
            format!("maxBytes must be between 1 and {HARD_MAX_SECRET_BYTES}"),
        ));
    }
    Ok(limit)
}

pub fn validate_file_mode(mode: Option<u32>) -> Result<u32, ToolError> {
    let effective = mode.unwrap_or(0o600);
    if effective == 0 || (effective & !0o600) != 0 {
        return Err(ToolError::new(
            "secret.invalidMode",
            "secret file mode must not be wider than 0600 (allowed: 0400 or 0600)",
        ));
    }
    Ok(effective)
}

pub fn validate_ssh_host(host: &str) -> Result<(), ToolError> {
    if host.is_empty()
        || host.starts_with('-')
        || host
            .bytes()
            .any(|b| b == 0 || b.is_ascii_whitespace() || b.is_ascii_control())
    {
        return Err(ToolError::new(
            "secret.invalidSshHost",
            "SSH host must be non-empty, cannot start with '-', and cannot contain whitespace or control characters",
        ));
    }
    Ok(())
}

pub fn validate_ssh_remote_path(path: &str) -> Result<(), ToolError> {
    if path.is_empty() || path.bytes().any(|b| b == 0 || b == b'\n' || b == b'\r') {
        return Err(ToolError::new(
            "secret.invalidPath",
            "remote SSH path must be non-empty and cannot contain NUL or newline characters",
        ));
    }
    Ok(())
}

pub fn posix_single_quote(value: &str) -> String {
    let mut quoted = String::with_capacity(value.len() + 2);
    quoted.push('\'');
    for ch in value.chars() {
        if ch == '\'' {
            quoted.push_str("'\\''");
        } else {
            quoted.push(ch);
        }
    }
    quoted.push('\'');
    quoted
}

fn resolve_secret_path(
    path: &str,
    workspace: Option<&str>,
    policy: &dyn SecurityPolicy,
    write: bool,
) -> Result<PathBuf, ToolError> {
    let requested = parse_requested_path(path)
        .map_err(|err| ToolError::new("secret.invalidPath", err.message))?;
    let capability = match (requested.namespace, write) {
        (PathNamespace::Absolute, false) => FilesystemCapability::AbsoluteRead,
        (PathNamespace::Workspace, false) => FilesystemCapability::WorkspaceRead,
        (PathNamespace::Absolute, true) => FilesystemCapability::AbsoluteWrite,
        (PathNamespace::Workspace, true) => FilesystemCapability::WorkspaceWrite,
    };
    policy
        .check_capability(capability)
        .map_err(|err| ToolError::new(err.code, err.message))?;
    match (workspace, requested.namespace) {
        (Some(ws), _) => {
            let ws_path = Path::new(ws);
            if !ws_path.is_absolute() {
                return Err(ToolError::new(
                    "rpc.invalidContext",
                    "secret workspace must be an absolute path",
                ));
            }
            let resolved = if write {
                resolve_create_target(ws_path, &requested)
            } else {
                resolve_existing_target(ws_path, &requested)
            }
            .map_err(|err| ToolError::new("secret.pathError", err.message))?;
            Ok(resolved.canonical)
        }
        (None, PathNamespace::Absolute) => Ok(PathBuf::from(&requested.raw)),
        (None, PathNamespace::Workspace) => Err(ToolError::new(
            "rpc.invalidContext",
            "relative secret path requires an absolute workspace",
        )),
    }
}

fn secret_err(code: &str, context: &str, err: impl std::fmt::Display) -> ToolError {
    ToolError::new(code, format!("{context}: {err}"))
}

fn secret_file_exists_err(remote: bool) -> ToolError {
    ToolError::new(
        "secret.fileExists",
        if remote {
            "remote secret file already exists; pass overwrite=true to replace it"
        } else {
            "target file already exists; pass overwrite=true to replace it"
        },
    )
}

fn rename_if_absent(tmp_path: &Path, target: &Path) -> std::io::Result<()> {
    if fs::symlink_metadata(target).is_ok() {
        Err(std::io::Error::new(
            std::io::ErrorKind::AlreadyExists,
            "target already exists",
        ))
    } else {
        fs::rename(tmp_path, target)
    }
}

pub fn read_secret_file(
    path: &str,
    workspace: Option<&str>,
    max_bytes: usize,
    policy: &dyn SecurityPolicy,
) -> Result<Vec<u8>, ToolError> {
    let target = resolve_secret_path(path, workspace, policy, false)?;
    let meta = fs::metadata(&target)
        .map_err(|err| secret_err("secret.fileReadFailed", "failed to stat secret file", err))?;
    if !meta.is_file() {
        return Err(ToolError::new(
            "secret.notRegularFile",
            "secret source path must be a regular file",
        ));
    }
    if meta.len() > max_bytes as u64 {
        return Err(ToolError::new(
            "secret.tooLarge",
            format!("secret file exceeds maxBytes limit of {max_bytes}"),
        ));
    }
    let file = File::open(&target)
        .map_err(|err| secret_err("secret.fileReadFailed", "failed to open secret file", err))?;
    let mut bytes = Vec::new();
    file.take((max_bytes + 1) as u64)
        .read_to_end(&mut bytes)
        .map_err(|err| secret_err("secret.fileReadFailed", "failed to read secret file", err))?;
    if bytes.len() > max_bytes {
        bytes.fill(0);
        return Err(ToolError::new(
            "secret.tooLarge",
            format!("secret file exceeds maxBytes limit of {max_bytes}"),
        ));
    }
    Ok(bytes)
}

pub fn write_secret_file(
    path: &str,
    workspace: Option<&str>,
    bytes: &[u8],
    mode: u32,
    overwrite: bool,
    policy: &dyn SecurityPolicy,
) -> Result<PathBuf, ToolError> {
    let target = resolve_secret_path(path, workspace, policy, true)?;
    let parent = target.parent().ok_or_else(|| {
        ToolError::new(
            "secret.invalidPath",
            "secret target path must have a parent directory",
        )
    })?;
    if !parent.is_dir() {
        return Err(ToolError::new(
            "secret.parentMissing",
            "target parent directory does not exist",
        ));
    }
    if !overwrite && fs::symlink_metadata(&target).is_ok() {
        return Err(secret_file_exists_err(false));
    }

    let tmp_path = parent.join(format!(".devshell-secret-{}.tmp", Uuid::new_v4()));
    if let Err(err) = write_atomic_temp(&tmp_path, bytes, mode) {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    let commit_result = if overwrite {
        fs::rename(&tmp_path, &target)
    } else {
        #[cfg(unix)]
        match fs::hard_link(&tmp_path, &target) {
            Ok(()) => {
                let _ = fs::remove_file(&tmp_path);
                Ok(())
            }
            Err(err) if err.kind() == std::io::ErrorKind::AlreadyExists => Err(err),
            Err(_) => rename_if_absent(&tmp_path, &target),
        }
        #[cfg(not(unix))]
        rename_if_absent(&tmp_path, &target)
    };

    if let Err(err) = commit_result {
        let _ = fs::remove_file(&tmp_path);
        if err.kind() == std::io::ErrorKind::AlreadyExists {
            return Err(secret_file_exists_err(false));
        }
        return Err(secret_err(
            "secret.fileWriteFailed",
            "failed to commit secret file",
            err,
        ));
    }

    Ok(target)
}

fn write_atomic_temp(tmp_path: &Path, bytes: &[u8], mode: u32) -> Result<(), ToolError> {
    let mut opts = OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(mode);
    }
    let mut file = opts.open(tmp_path).map_err(|err| {
        secret_err(
            "secret.fileWriteFailed",
            "failed to create temp secret file",
            err,
        )
    })?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        file.set_permissions(fs::Permissions::from_mode(mode))
            .map_err(|err| {
                secret_err(
                    "secret.fileWriteFailed",
                    "failed to set secret file permissions",
                    err,
                )
            })?;
    }
    file.write_all(bytes).map_err(|err| {
        secret_err(
            "secret.fileWriteFailed",
            "failed to write secret bytes",
            err,
        )
    })?;
    file.sync_all()
        .map_err(|err| secret_err("secret.fileWriteFailed", "failed to fsync secret file", err))?;
    Ok(())
}

pub fn ssh_read_secret(
    host: &str,
    remote_path: &str,
    max_bytes: usize,
    transport: SshTransportMode,
) -> Result<(Vec<u8>, &'static str), ToolError> {
    validate_ssh_host(host)?;
    validate_ssh_remote_path(remote_path)?;
    match transport {
        SshTransportMode::Sftp => {
            sftp_read_secret(host, remote_path, max_bytes).map(|b| (b, "sftp"))
        }
        SshTransportMode::SshPipe => {
            ssh_pipe_read_secret(host, remote_path, max_bytes).map(|b| (b, "ssh-pipe"))
        }
        SshTransportMode::Auto => match sftp_read_secret(host, remote_path, max_bytes) {
            Ok(bytes) => Ok((bytes, "sftp")),
            Err(_) => ssh_pipe_read_secret(host, remote_path, max_bytes).map(|b| (b, "ssh-pipe")),
        },
    }
}

pub fn ssh_write_secret(
    host: &str,
    remote_path: &str,
    bytes: &[u8],
    mode: u32,
    overwrite: bool,
    transport: SshTransportMode,
) -> Result<&'static str, ToolError> {
    validate_ssh_host(host)?;
    validate_ssh_remote_path(remote_path)?;
    match transport {
        SshTransportMode::Sftp => {
            sftp_write_secret(host, remote_path, bytes, mode, overwrite)?;
            Ok("sftp")
        }
        SshTransportMode::SshPipe => {
            ssh_pipe_write_secret(host, remote_path, bytes, mode, overwrite)?;
            Ok("ssh-pipe")
        }
        SshTransportMode::Auto => {
            if sftp_write_secret(host, remote_path, bytes, mode, overwrite).is_ok() {
                Ok("sftp")
            } else {
                ssh_pipe_write_secret(host, remote_path, bytes, mode, overwrite)?;
                Ok("ssh-pipe")
            }
        }
    }
}

fn sftp_quote(path: &str) -> String {
    let mut out = String::with_capacity(path.len() + 2);
    out.push('"');
    for ch in path.chars() {
        if matches!(ch, '"' | '\\') {
            out.push('\\');
        }
        out.push(ch);
    }
    out.push('"');
    out
}

fn create_private_tempfile(prefix: &str) -> Result<tempfile::NamedTempFile, ToolError> {
    let tmp = tempfile::Builder::new()
        .prefix(prefix)
        .tempfile()
        .map_err(|err| secret_err("secret.sshFailed", "temp file failed", err))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(tmp.path(), fs::Permissions::from_mode(0o600));
    }
    Ok(tmp)
}

fn run_sftp_batch(host: &str, batch: &str) -> Result<std::process::Output, ToolError> {
    let mut child = crate::daemon::process::platform::hidden_command("sftp")
        .args(["-b", "-", "-o", "BatchMode=yes", "--", host])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|err| secret_err("secret.sshFailed", "failed to spawn sftp", err))?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(batch.as_bytes());
    }
    child
        .wait_with_output()
        .map_err(|err| secret_err("secret.sshFailed", "sftp wait failed", err))
}

fn sftp_read_secret(host: &str, remote_path: &str, max_bytes: usize) -> Result<Vec<u8>, ToolError> {
    let tmp = create_private_tempfile("devshell-sftp-read-")?;
    let local_str = tmp.path().to_string_lossy().to_string();
    let batch = format!(
        "get {} {}\n",
        sftp_quote(remote_path),
        sftp_quote(&local_str)
    );
    let output = run_sftp_batch(host, &batch)?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(secret_err("secret.sshFailed", "sftp read failed", stderr));
    }

    let meta = fs::metadata(tmp.path())
        .map_err(|err| secret_err("secret.sshFailed", "failed to stat downloaded secret", err))?;
    if meta.len() > max_bytes as u64 {
        return Err(ToolError::new(
            "secret.tooLarge",
            format!("remote secret exceeds maxBytes limit of {max_bytes}"),
        ));
    }
    let mut bytes = Vec::new();
    File::open(tmp.path())
        .and_then(|mut f| f.read_to_end(&mut bytes))
        .map_err(|err| secret_err("secret.sshFailed", "failed to read downloaded secret", err))?;
    Ok(bytes)
}

fn ssh_pipe_read_secret(
    host: &str,
    remote_path: &str,
    max_bytes: usize,
) -> Result<Vec<u8>, ToolError> {
    let remote_cmd = format!("cat -- {}", posix_single_quote(remote_path));
    let mut child = crate::daemon::process::platform::hidden_command("ssh")
        .args(["-T", "-o", "BatchMode=yes", "--", host, &remote_cmd])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|err| secret_err("secret.sshFailed", "failed to spawn ssh", err))?;

    let mut bytes = Vec::new();
    if let Some(stdout) = child.stdout.take() {
        stdout
            .take((max_bytes + 1) as u64)
            .read_to_end(&mut bytes)
            .map_err(|err| secret_err("secret.sshFailed", "failed reading ssh stdout", err))?;
    }
    if bytes.len() > max_bytes {
        bytes.fill(0);
        let _ = child.kill();
        let _ = child.wait();
        return Err(ToolError::new(
            "secret.tooLarge",
            format!("remote secret exceeds maxBytes limit of {max_bytes}"),
        ));
    }
    let output = child
        .wait_with_output()
        .map_err(|err| secret_err("secret.sshFailed", "ssh wait failed", err))?;
    if !output.status.success() {
        bytes.fill(0);
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(secret_err("secret.sshFailed", "ssh read failed", stderr));
    }
    Ok(bytes)
}

fn sftp_write_secret(
    host: &str,
    remote_path: &str,
    bytes: &[u8],
    mode: u32,
    overwrite: bool,
) -> Result<(), ToolError> {
    if !overwrite {
        let check_batch = format!("ls {}\n", sftp_quote(remote_path));
        if run_sftp_batch(host, &check_batch)?.status.success() {
            return Err(secret_file_exists_err(true));
        }
    }

    let mut tmp = create_private_tempfile("devshell-sftp-write-")?;
    tmp.write_all(bytes)
        .and_then(|()| tmp.flush())
        .map_err(|err| secret_err("secret.sshFailed", "temp write failed", err))?;

    let remote_tmp = format!("{remote_path}.devshell-tmp-{}", Uuid::new_v4());
    let local_str = tmp.path().to_string_lossy().to_string();
    let batch = format!(
        "put {} {}\nchmod {:o} {}\nrename {} {}\n",
        sftp_quote(&local_str),
        sftp_quote(&remote_tmp),
        mode,
        sftp_quote(&remote_tmp),
        sftp_quote(&remote_tmp),
        sftp_quote(remote_path),
    );

    let output = run_sftp_batch(host, &batch)?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(secret_err("secret.sshFailed", "sftp write failed", stderr));
    }
    Ok(())
}

fn ssh_pipe_write_secret(
    host: &str,
    remote_path: &str,
    bytes: &[u8],
    mode: u32,
    overwrite: bool,
) -> Result<(), ToolError> {
    let remote_tmp = format!("{remote_path}.devshell-tmp-{}", Uuid::new_v4());
    let q_target = posix_single_quote(remote_path);
    let q_tmp = posix_single_quote(&remote_tmp);
    let guard = if overwrite {
        String::new()
    } else {
        format!("if [ -e {q_target} ]; then echo '__DEVSHELL_EXISTS__' >&2; exit 17; fi; ")
    };
    let remote_cmd = format!(
        "umask 077; {guard}cat > {q_tmp} && chmod {mode:o} {q_tmp} && mv -f {q_tmp} {q_target} || {{ rc=$?; rm -f {q_tmp}; exit $rc; }}"
    );

    let mut child = crate::daemon::process::platform::hidden_command("ssh")
        .args(["-T", "-o", "BatchMode=yes", "--", host, &remote_cmd])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|err| secret_err("secret.sshFailed", "failed to spawn ssh", err))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(bytes)
            .map_err(|err| secret_err("secret.sshFailed", "failed writing ssh stdin", err))?;
    }
    let output = child
        .wait_with_output()
        .map_err(|err| secret_err("secret.sshFailed", "ssh wait failed", err))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        if output.status.code() == Some(17) || stderr.contains("__DEVSHELL_EXISTS__") {
            return Err(secret_file_exists_err(true));
        }
        return Err(secret_err("secret.sshFailed", "ssh write failed", stderr));
    }
    Ok(())
}

#[cfg(test)]
#[path = "secret_tests.rs"]
mod tests;
