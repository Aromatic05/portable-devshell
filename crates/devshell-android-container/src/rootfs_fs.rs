use std::ffi::CString;
use std::fs::File;
use std::io::{self, Read, Write};
use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
use std::os::unix::ffi::OsStrExt;
use std::path::{Component, Path};

/// Constrained handle to a container rootfs directory using `openat` + `O_NOFOLLOW`
/// component-by-component traversal so symlinks inside the rootfs can never redirect
/// host-side root file operations onto the host filesystem.
pub struct RootfsDir {
    fd: OwnedFd,
}

impl RootfsDir {
    pub fn open(rootfs: &Path) -> Result<Self, String> {
        let c_path = path_to_cstring(rootfs.as_os_str())?;
        let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
        let raw = unsafe { libc::open(c_path.as_ptr(), flags) };
        if raw < 0 {
            return Err(format!(
                "failed to open rootfs directory {}: {}",
                rootfs.display(),
                io::Error::last_os_error()
            ));
        }
        Ok(Self {
            fd: unsafe { OwnedFd::from_raw_fd(raw) },
        })
    }

    /// Ensure a relative directory path exists strictly inside the rootfs without
    /// traversing any symlinks, returning an owned directory FD.
    pub fn ensure_dir(&self, rel: &str, mode: u32) -> Result<OwnedFd, String> {
        let segments = split_safe_rel(rel)?;
        let mut current = dup_dir_fd(&self.fd)?;
        for seg in segments {
            let c_seg = CString::new(seg.as_bytes())
                .map_err(|_| format!("invalid path segment in {rel}"))?;
            let mk = unsafe { libc::mkdirat(current.as_raw_fd(), c_seg.as_ptr(), mode as libc::mode_t) };
            if mk != 0 {
                let err = io::Error::last_os_error();
                if err.raw_os_error() != Some(libc::EEXIST) {
                    return Err(format!("mkdirat {rel} ({seg}) failed: {err}"));
                }
            }
            current = open_child_dir_nofollow(&current, &c_seg, rel)?;
        }
        Ok(current)
    }

    /// Open an existing relative directory strictly inside the rootfs without following symlinks.
    /// Returns `Ok(None)` if any component does not exist.
    fn open_existing_dir(&self, segments: &[&str], label: &str) -> Result<Option<OwnedFd>, String> {
        let mut current = dup_dir_fd(&self.fd)?;
        for seg in segments {
            let c_seg = CString::new(seg.as_bytes())
                .map_err(|_| format!("invalid path segment in {label}"))?;
            let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
            let raw = unsafe { libc::openat(current.as_raw_fd(), c_seg.as_ptr(), flags) };
            if raw < 0 {
                let err = io::Error::last_os_error();
                if err.raw_os_error() == Some(libc::ENOENT) {
                    return Ok(None);
                }
                return Err(format!(
                    "refusing to traverse directory {label} ({seg}): {err}"
                ));
            }
            current = unsafe { OwnedFd::from_raw_fd(raw) };
        }
        Ok(Some(current))
    }

    pub fn set_dir_mode(&self, rel: &str, mode: u32) -> Result<(), String> {
        let dir = self.ensure_dir(rel, mode)?;
        let rc = unsafe { libc::fchmod(dir.as_raw_fd(), (mode & 0o7777) as libc::mode_t) };
        if rc != 0 {
            return Err(format!(
                "fchmod dir {rel} failed: {}",
                io::Error::last_os_error()
            ));
        }
        Ok(())
    }

    /// Returns `Ok(true)` if the final entry exists and is a symlink (while still
    /// rejecting symlinks in any parent directory).
    pub fn is_symlink(&self, rel: &str) -> Result<bool, String> {
        let (parents, name) = split_parent_and_name(rel)?;
        let Some(parent_fd) = self.open_existing_dir(&parents, rel)? else {
            return Ok(false);
        };
        let c_name = CString::new(name.as_bytes())
            .map_err(|_| format!("invalid file name in {rel}"))?;
        let mut stat: libc::stat = unsafe { std::mem::zeroed() };
        let rc = unsafe {
            libc::fstatat(
                parent_fd.as_raw_fd(),
                c_name.as_ptr(),
                &mut stat,
                libc::AT_SYMLINK_NOFOLLOW,
            )
        };
        if rc != 0 {
            let err = io::Error::last_os_error();
            if err.raw_os_error() == Some(libc::ENOENT) {
                return Ok(false);
            }
            return Err(format!("fstatat {rel} failed: {err}"));
        }
        Ok((stat.st_mode & libc::S_IFMT) == libc::S_IFLNK)
    }

    /// Read a regular file inside the rootfs without following symlinks.
    /// Returns `Ok(None)` if the file or a parent directory does not exist.
    pub fn is_executable_file(&self, rel: &str) -> Result<bool, String> {
        let (parents, name) = split_parent_and_name(rel)?;
        let Some(parent) = self.open_existing_dir(&parents, rel)? else {
            return Ok(false);
        };
        let name = CString::new(name).map_err(|_| format!("invalid file name in {rel}"))?;
        let mut stat: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstatat(parent.as_raw_fd(), name.as_ptr(), &mut stat, libc::AT_SYMLINK_NOFOLLOW) } != 0 {
            let err = io::Error::last_os_error();
            if err.kind() == io::ErrorKind::NotFound {
                return Ok(false);
            }
            return Err(format!("failed to stat {rel} safely: {err}"));
        }
        Ok(stat.st_mode & libc::S_IFMT == libc::S_IFREG && stat.st_mode & 0o111 != 0)
    }

    pub fn read_regular_to_string(&self, rel: &str) -> Result<Option<String>, String> {
        let (parents, name) = split_parent_and_name(rel)?;
        let Some(parent_fd) = self.open_existing_dir(&parents, rel)? else {
            return Ok(None);
        };
        let c_name = CString::new(name.as_bytes())
            .map_err(|_| format!("invalid file name in {rel}"))?;
        let raw = unsafe {
            libc::openat(
                parent_fd.as_raw_fd(),
                c_name.as_ptr(),
                libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
            )
        };
        if raw < 0 {
            let err = io::Error::last_os_error();
            if err.raw_os_error() == Some(libc::ENOENT) {
                return Ok(None);
            }
            return Err(format!("failed to open {rel} safely: {err}"));
        }
        let owned = unsafe { OwnedFd::from_raw_fd(raw) };
        let mut stat: libc::stat = unsafe { std::mem::zeroed() };
        if unsafe { libc::fstat(owned.as_raw_fd(), &mut stat) } != 0 {
            return Err(format!("fstat {rel} failed: {}", io::Error::last_os_error()));
        }
        if (stat.st_mode & libc::S_IFMT) != libc::S_IFREG {
            return Err(format!("refusing to read non-regular file {rel}"));
        }
        let mut file = File::from(owned);
        let mut out = String::new();
        file.read_to_string(&mut out)
            .map_err(|err| format!("failed to read {rel}: {err}"))?;
        Ok(Some(out))
    }

    /// Atomically write bytes to a file inside the rootfs via a sibling temp file
    /// created with `O_CREAT | O_EXCL | O_NOFOLLOW` and `renameat`.
    pub fn write_atomic(&self, rel: &str, bytes: &[u8], mode: u32) -> Result<(), String> {
        let (parents, name) = split_parent_and_name(rel)?;
        let parent_rel = parents.join("/");
        let parent_fd = if parent_rel.is_empty() {
            dup_dir_fd(&self.fd)?
        } else {
            self.ensure_dir(&parent_rel, 0o755)?
        };
        let (tmp_name, mut file) = create_temp_file_in_dir(&parent_fd, name, mode)?;
        let write_res = (|| -> Result<(), String> {
            file.write_all(bytes)
                .map_err(|err| format!("failed to write {rel}: {err}"))?;
            let _ = file.sync_all();
            let rc = unsafe { libc::fchmod(file.as_raw_fd(), (mode & 0o7777) as libc::mode_t) };
            if rc != 0 {
                return Err(format!(
                    "fchmod {rel} failed: {}",
                    io::Error::last_os_error()
                ));
            }
            Ok(())
        })();
        drop(file);
        if let Err(err) = write_res {
            let _ = unlink_in_dir(&parent_fd, &tmp_name);
            return Err(err);
        }
        rename_in_dir(&parent_fd, &tmp_name, name).inspect_err(|_| {
            let _ = unlink_in_dir(&parent_fd, &tmp_name);
        })
    }

    /// Atomically copy a host file into a relative destination inside the rootfs
    /// without following symlinks in any component of the destination path.
    pub fn copy_file_atomic(&self, src: &Path, rel_dst: &str, mode: u32) -> Result<(), String> {
        let mut input = File::open(src)
            .map_err(|err| format!("failed to open {}: {err}", src.display()))?;
        let (parents, name) = split_parent_and_name(rel_dst)?;
        let parent_rel = parents.join("/");
        let parent_fd = if parent_rel.is_empty() {
            dup_dir_fd(&self.fd)?
        } else {
            self.ensure_dir(&parent_rel, 0o755)?
        };
        let (tmp_name, mut output) = create_temp_file_in_dir(&parent_fd, name, mode)?;
        let copy_res = (|| -> Result<(), String> {
            io::copy(&mut input, &mut output).map_err(|err| {
                format!("failed to copy {} -> {rel_dst}: {err}", src.display())
            })?;
            let _ = output.sync_all();
            let rc = unsafe { libc::fchmod(output.as_raw_fd(), (mode & 0o7777) as libc::mode_t) };
            if rc != 0 {
                return Err(format!(
                    "fchmod {rel_dst} failed: {}",
                    io::Error::last_os_error()
                ));
            }
            Ok(())
        })();
        drop(output);
        if let Err(err) = copy_res {
            let _ = unlink_in_dir(&parent_fd, &tmp_name);
            return Err(err);
        }
        rename_in_dir(&parent_fd, &tmp_name, name).inspect_err(|_| {
            let _ = unlink_in_dir(&parent_fd, &tmp_name);
        })
    }
}

fn path_to_cstring(os: &std::ffi::OsStr) -> Result<CString, String> {
    CString::new(os.as_bytes()).map_err(|_| "path contains NUL byte".to_string())
}

fn dup_dir_fd(fd: &OwnedFd) -> Result<OwnedFd, String> {
    let raw = unsafe { libc::fcntl(fd.as_raw_fd(), libc::F_DUPFD_CLOEXEC, 0) };
    if raw < 0 {
        return Err(format!("dup dir fd failed: {}", io::Error::last_os_error()));
    }
    Ok(unsafe { OwnedFd::from_raw_fd(raw) })
}

fn open_child_dir_nofollow(parent: &OwnedFd, c_seg: &CString, label: &str) -> Result<OwnedFd, String> {
    let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
    let raw = unsafe { libc::openat(parent.as_raw_fd(), c_seg.as_ptr(), flags) };
    if raw < 0 {
        return Err(format!(
            "refusing unsafe directory component in {label}: {}",
            io::Error::last_os_error()
        ));
    }
    Ok(unsafe { OwnedFd::from_raw_fd(raw) })
}

fn split_safe_rel(rel: &str) -> Result<Vec<&str>, String> {
    let path = Path::new(rel);
    let mut parts = Vec::new();
    for comp in path.components() {
        match comp {
            Component::Normal(seg) => {
                let s = seg
                    .to_str()
                    .ok_or_else(|| format!("non-utf8 path segment in {rel}"))?;
                parts.push(s);
            }
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(format!("refusing unsafe relative rootfs path: {rel}"));
            }
        }
    }
    Ok(parts)
}

fn split_parent_and_name(rel: &str) -> Result<(Vec<&str>, &str), String> {
    let mut parts = split_safe_rel(rel)?;
    let name = parts
        .pop()
        .ok_or_else(|| format!("empty relative rootfs path: {rel}"))?;
    Ok((parts, name))
}

fn create_temp_file_in_dir(
    parent: &OwnedFd,
    target_name: &str,
    mode: u32,
) -> Result<(String, File), String> {
    let pid = std::process::id();
    for attempt in 0u32..32 {
        let tmp_name = format!(".{target_name}.tmp.{pid}.{attempt}");
        let c_tmp = CString::new(tmp_name.as_bytes())
            .map_err(|_| format!("invalid temp name for {target_name}"))?;
        let flags = libc::O_WRONLY | libc::O_CREAT | libc::O_EXCL | libc::O_NOFOLLOW | libc::O_CLOEXEC;
        let raw = unsafe {
            libc::openat(
                parent.as_raw_fd(),
                c_tmp.as_ptr(),
                flags,
                (mode & 0o7777) as libc::c_uint,
            )
        };
        if raw >= 0 {
            let file = unsafe { File::from_raw_fd(raw) };
            return Ok((tmp_name, file));
        }
        let err = io::Error::last_os_error();
        if err.raw_os_error() == Some(libc::EEXIST) {
            continue;
        }
        return Err(format!("failed to create temp file {tmp_name}: {err}"));
    }
    Err(format!("exhausted temp file attempts for {target_name}"))
}

fn unlink_in_dir(parent: &OwnedFd, name: &str) -> Result<(), String> {
    let c_name = CString::new(name.as_bytes()).map_err(|_| "invalid name".to_string())?;
    let rc = unsafe { libc::unlinkat(parent.as_raw_fd(), c_name.as_ptr(), 0) };
    if rc != 0 {
        return Err(format!("unlinkat {name} failed: {}", io::Error::last_os_error()));
    }
    Ok(())
}

fn rename_in_dir(parent: &OwnedFd, from: &str, to: &str) -> Result<(), String> {
    let c_from = CString::new(from.as_bytes()).map_err(|_| "invalid source name".to_string())?;
    let c_to = CString::new(to.as_bytes()).map_err(|_| "invalid target name".to_string())?;
    let rc = unsafe {
        libc::renameat(
            parent.as_raw_fd(),
            c_from.as_ptr(),
            parent.as_raw_fd(),
            c_to.as_ptr(),
        )
    };
    if rc != 0 {
        return Err(format!(
            "renameat {from} -> {to} failed: {}",
            io::Error::last_os_error()
        ));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::symlink;
    use std::path::PathBuf;

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "devshell-rootfs-fs-{tag}-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn blocks_symlink_parent_directory_escape() {
        let rootfs = temp_dir("rootfs");
        let outside = temp_dir("outside");
        symlink(&outside, rootfs.join("etc")).unwrap();

        let dir = RootfsDir::open(&rootfs).unwrap();
        assert!(dir.write_atomic("etc/resolv.conf", b"evil\n", 0o644).is_err());
        assert!(!outside.join("resolv.conf").exists());

        let _ = fs::remove_dir_all(&rootfs);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn replaces_target_symlink_without_modifying_external_target() {
        let rootfs = temp_dir("rootfs-link");
        let outside = temp_dir("outside-link");
        let outside_file = outside.join("victim.conf");
        fs::write(&outside_file, "original").unwrap();
        fs::create_dir_all(rootfs.join("etc")).unwrap();
        symlink(&outside_file, rootfs.join("etc/resolv.conf")).unwrap();

        let dir = RootfsDir::open(&rootfs).unwrap();
        assert!(dir.is_symlink("etc/resolv.conf").unwrap());
        dir.write_atomic("etc/resolv.conf", b"nameserver 1.1.1.1\n", 0o644)
            .unwrap();

        assert!(!dir.is_symlink("etc/resolv.conf").unwrap());
        assert_eq!(fs::read_to_string(&outside_file).unwrap(), "original");
        assert_eq!(
            dir.read_regular_to_string("etc/resolv.conf").unwrap().unwrap(),
            "nameserver 1.1.1.1\n"
        );

        let _ = fs::remove_dir_all(&rootfs);
        let _ = fs::remove_dir_all(&outside);
    }
}
