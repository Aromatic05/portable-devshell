use std::fs::{self, File};
use std::io::{BufReader, Read};
use std::path::{Component, Path, PathBuf};

use crate::bootstrap::prepare_arch_rootfs;

#[cfg(unix)]
fn is_effective_root() -> bool {
    unsafe { libc::geteuid() == 0 }
}

#[cfg(not(unix))]
fn is_effective_root() -> bool {
    false
}

#[cfg(unix)]
fn open_dir_nofollow(
    parent_fd: Option<libc::c_int>,
    name: &std::ffi::OsStr,
) -> Result<libc::c_int, String> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;
    let c_name = CString::new(name.as_bytes())
        .map_err(|_| "path component contains NUL byte".to_string())?;
    let flags = libc::O_RDONLY | libc::O_DIRECTORY | libc::O_NOFOLLOW | libc::O_CLOEXEC;
    let fd = match parent_fd {
        Some(pfd) => unsafe { libc::openat(pfd, c_name.as_ptr(), flags) },
        None => unsafe { libc::open(c_name.as_ptr(), flags) },
    };
    if fd < 0 {
        return Err(format!(
            "failed to open directory component {}: {}",
            name.to_string_lossy(),
            std::io::Error::last_os_error()
        ));
    }
    Ok(fd)
}

#[cfg(unix)]
fn set_dir_mode_under_root(root_fd: libc::c_int, rel_dir: &Path, mode: u32) -> Result<(), String> {
    let mut current_fd = root_fd;
    let mut owned_fd: Option<libc::c_int> = None;
    for comp in rel_dir.components() {
        let Component::Normal(segment) = comp else {
            if let Some(fd) = owned_fd {
                unsafe { libc::close(fd) };
            }
            return Err(format!(
                "non-normal path component in {}",
                rel_dir.display()
            ));
        };
        let next_fd = match open_dir_nofollow(Some(current_fd), segment) {
            Ok(fd) => fd,
            Err(err) => {
                if let Some(fd) = owned_fd {
                    unsafe { libc::close(fd) };
                }
                return Err(err);
            }
        };
        if let Some(fd) = owned_fd {
            unsafe { libc::close(fd) };
        }
        current_fd = next_fd;
        owned_fd = Some(next_fd);
    }
    let rc = unsafe { libc::fchmod(current_fd, (mode & 0o7777) as libc::mode_t) };
    let err = if rc != 0 {
        Some(std::io::Error::last_os_error())
    } else {
        None
    };
    if let Some(fd) = owned_fd {
        unsafe { libc::close(fd) };
    }
    if let Some(e) = err {
        return Err(format!("fchmod {} failed: {e}", rel_dir.display()));
    }
    Ok(())
}

#[cfg(unix)]
fn dup_dir_fd(fd: libc::c_int) -> Result<std::os::fd::OwnedFd, String> {
    use std::os::fd::FromRawFd;
    let raw = unsafe { libc::fcntl(fd, libc::F_DUPFD_CLOEXEC, 0) };
    if raw < 0 {
        return Err(format!(
            "dup dir fd failed: {}",
            std::io::Error::last_os_error()
        ));
    }
    Ok(unsafe { std::os::fd::OwnedFd::from_raw_fd(raw) })
}

#[cfg(unix)]
fn split_parent_and_name(path: &Path) -> Result<(Vec<&std::ffi::OsStr>, &std::ffi::OsStr), String> {
    let mut segments = Vec::new();
    for comp in path.components() {
        let Component::Normal(seg) = comp else {
            return Err(format!("non-normal path component in {}", path.display()));
        };
        segments.push(seg);
    }
    let name = segments
        .pop()
        .ok_or_else(|| format!("empty relative tar path: {}", path.display()))?;
    Ok((segments, name))
}

#[cfg(unix)]
fn open_existing_dir_under_root(
    root_fd: libc::c_int,
    parents: &[&std::ffi::OsStr],
) -> Result<std::os::fd::OwnedFd, String> {
    use std::os::fd::{AsRawFd, FromRawFd};
    let mut current = dup_dir_fd(root_fd)?;
    for segment in parents {
        let next = open_dir_nofollow(Some(current.as_raw_fd()), segment)?;
        current = unsafe { std::os::fd::OwnedFd::from_raw_fd(next) };
    }
    Ok(current)
}

#[cfg(unix)]
fn ensure_dir_under_root(
    root_fd: libc::c_int,
    parents: &[&std::ffi::OsStr],
) -> Result<std::os::fd::OwnedFd, String> {
    use std::ffi::CString;
    use std::os::fd::{AsRawFd, FromRawFd};
    use std::os::unix::ffi::OsStrExt;
    let mut current = dup_dir_fd(root_fd)?;
    for segment in parents {
        let c_seg = CString::new(segment.as_bytes())
            .map_err(|_| "path component contains NUL byte".to_string())?;
        let mk = unsafe { libc::mkdirat(current.as_raw_fd(), c_seg.as_ptr(), 0o755) };
        if mk != 0 {
            let err = std::io::Error::last_os_error();
            if err.raw_os_error() != Some(libc::EEXIST) {
                return Err(format!(
                    "failed to create directory component {}: {err}",
                    segment.to_string_lossy()
                ));
            }
        }
        let next = open_dir_nofollow(Some(current.as_raw_fd()), segment)?;
        current = unsafe { std::os::fd::OwnedFd::from_raw_fd(next) };
    }
    Ok(current)
}

#[cfg(unix)]
fn readlink_in_dir(
    dir_fd: libc::c_int,
    c_name: &std::ffi::CStr,
) -> Result<std::ffi::CString, String> {
    let mut cap = 256usize;
    loop {
        let mut buf = vec![0u8; cap];
        let n = unsafe {
            libc::readlinkat(
                dir_fd,
                c_name.as_ptr(),
                buf.as_mut_ptr() as *mut libc::c_char,
                buf.len(),
            )
        };
        if n < 0 {
            return Err(format!(
                "readlinkat failed: {}",
                std::io::Error::last_os_error()
            ));
        }
        let len = n as usize;
        if len < buf.len() {
            buf.truncate(len);
            return std::ffi::CString::new(buf)
                .map_err(|_| "symlink target contains NUL byte".to_string());
        }
        if cap >= 65536 {
            return Err("symlink target exceeds maximum length".to_string());
        }
        cap *= 2;
    }
}

#[cfg(unix)]
fn materialize_hardlink_under_root(
    root_fd: libc::c_int,
    clean_target: &Path,
    clean_rel: &Path,
) -> Result<(), String> {
    use std::ffi::CString;
    use std::os::fd::{AsRawFd, FromRawFd, OwnedFd};
    use std::os::unix::ffi::OsStrExt;

    let (src_parents, src_name) = split_parent_and_name(clean_target)?;
    let (dst_parents, dst_name) = split_parent_and_name(clean_rel)?;

    let src_dir = open_existing_dir_under_root(root_fd, &src_parents).map_err(|err| {
        format!(
            "refusing unsafe hardlink source {} for {}: {err}",
            clean_target.display(),
            clean_rel.display()
        )
    })?;
    let dst_dir = ensure_dir_under_root(root_fd, &dst_parents).map_err(|err| {
        format!(
            "refusing unsafe hardlink destination {} -> {}: {err}",
            clean_rel.display(),
            clean_target.display()
        )
    })?;

    let c_src = CString::new(src_name.as_bytes())
        .map_err(|_| "hardlink source name contains NUL byte".to_string())?;
    let c_dst = CString::new(dst_name.as_bytes())
        .map_err(|_| "hardlink destination name contains NUL byte".to_string())?;

    let mut stat: libc::stat = unsafe { std::mem::zeroed() };
    if unsafe {
        libc::fstatat(
            src_dir.as_raw_fd(),
            c_src.as_ptr(),
            &mut stat,
            libc::AT_SYMLINK_NOFOLLOW,
        )
    } != 0
    {
        return Err(format!(
            "failed to stat hardlink target {} for {}: {}",
            clean_target.display(),
            clean_rel.display(),
            std::io::Error::last_os_error()
        ));
    }

    if unsafe { libc::unlinkat(dst_dir.as_raw_fd(), c_dst.as_ptr(), 0) } != 0 {
        let err = std::io::Error::last_os_error();
        if err.raw_os_error() != Some(libc::ENOENT) {
            return Err(format!(
                "failed to replace existing destination {}: {err}",
                clean_rel.display()
            ));
        }
    }

    match (stat.st_mode as libc::mode_t) & libc::S_IFMT {
        libc::S_IFLNK => {
            let link_target = readlink_in_dir(src_dir.as_raw_fd(), &c_src)
                .map_err(|err| format!("failed to readlink {}: {err}", clean_target.display()))?;
            if unsafe { libc::symlinkat(link_target.as_ptr(), dst_dir.as_raw_fd(), c_dst.as_ptr()) }
                != 0
            {
                return Err(format!(
                    "failed to recreate symlink {}: {}",
                    clean_rel.display(),
                    std::io::Error::last_os_error()
                ));
            }
            Ok(())
        }
        libc::S_IFREG => {
            let src_raw = unsafe {
                libc::openat(
                    src_dir.as_raw_fd(),
                    c_src.as_ptr(),
                    libc::O_RDONLY | libc::O_NOFOLLOW | libc::O_CLOEXEC,
                )
            };
            if src_raw < 0 {
                return Err(format!(
                    "failed to open hardlink source {}: {}",
                    clean_target.display(),
                    std::io::Error::last_os_error()
                ));
            }
            let mut src_file = File::from(unsafe { OwnedFd::from_raw_fd(src_raw) });

            let mode = (stat.st_mode & 0o7777) as libc::c_uint;
            let dst_raw = unsafe {
                libc::openat(
                    dst_dir.as_raw_fd(),
                    c_dst.as_ptr(),
                    libc::O_WRONLY
                        | libc::O_CREAT
                        | libc::O_EXCL
                        | libc::O_NOFOLLOW
                        | libc::O_CLOEXEC,
                    mode,
                )
            };
            if dst_raw < 0 {
                return Err(format!(
                    "failed to create hardlink destination {}: {}",
                    clean_rel.display(),
                    std::io::Error::last_os_error()
                ));
            }
            let mut dst_file = File::from(unsafe { OwnedFd::from_raw_fd(dst_raw) });
            std::io::copy(&mut src_file, &mut dst_file).map_err(|err| {
                format!(
                    "failed to materialize hardlink {} -> {}: {err}",
                    clean_rel.display(),
                    clean_target.display()
                )
            })?;
            let rc = unsafe { libc::fchmod(dst_file.as_raw_fd(), mode as libc::mode_t) };
            if rc != 0 {
                return Err(format!(
                    "failed to set mode on hardlink {}: {}",
                    clean_rel.display(),
                    std::io::Error::last_os_error()
                ));
            }
            Ok(())
        }
        _ => Err(format!(
            "refusing hardlink to non-regular entry {} for {}",
            clean_target.display(),
            clean_rel.display()
        )),
    }
}

fn sanitize_tar_rel_path(path: &Path) -> Result<PathBuf, String> {
    let mut clean = PathBuf::new();
    for comp in path.components() {
        match comp {
            Component::Normal(seg) => clean.push(seg),
            Component::CurDir => {}
            Component::ParentDir | Component::RootDir | Component::Prefix(_) => {
                return Err(format!(
                    "refusing unsafe tar entry path: {}",
                    path.display()
                ));
            }
        }
    }
    Ok(clean)
}

use flate2::read::GzDecoder;
use ruzstd::decoding::StreamingDecoder;
use tar::Archive;

/// Extract a `.tar.gz`, `.tgz`, `.tar.zst`, or plain `.tar` Arch rootfs archive
/// into `dest`, unwrapping a nested `root.x86_64/` directory if present.
///
/// Pure-Rust implementation avoids Android toybox `tar` limitations (notably missing `--zstd`).
pub fn extract_rootfs(
    archive_path: &Path,
    dest: &Path,
    mirror: Option<&str>,
    arch: Option<&str>,
) -> Result<(), String> {
    if !archive_path.is_file() {
        return Err(format!(
            "archive does not exist: {}",
            archive_path.display()
        ));
    }

    let parent = dest
        .parent()
        .ok_or_else(|| format!("destination has no parent directory: {}", dest.display()))?;
    fs::create_dir_all(parent)
        .map_err(|err| format!("failed to create {}: {err}", parent.display()))?;

    let staging = parent.join(format!(".staging-extract-{}", std::process::id()));
    if staging.exists() {
        let _ = fs::remove_dir_all(&staging);
    }
    fs::create_dir_all(&staging)
        .map_err(|err| format!("failed to create staging dir {}: {err}", staging.display()))?;

    let unpack_result = unpack_by_format(archive_path, &staging);
    if let Err(err) = unpack_result {
        let _ = fs::remove_dir_all(&staging);
        return Err(err);
    }

    // Arch x86_64 official bootstrap tarballs nest files inside `root.x86_64/`.
    let nested_x64 = staging.join("root.x86_64");
    let new_root = if fs::symlink_metadata(&nested_x64).is_ok_and(|meta| meta.file_type().is_dir())
    {
        nested_x64.clone()
    } else {
        staging.clone()
    };

    // Prepare and validate the staged tree before replacing the live rootfs.
    let prepared = (|| {
        let root = crate::rootfs_fs::RootfsDir::open(&new_root)?;
        if !root.is_executable_file("usr/bin/bash")?
            || !root.is_executable_file("usr/bin/pacman")?
        {
            return Err(
                "archive is not an Arch rootfs (missing executable usr/bin/bash or usr/bin/pacman)"
                    .to_string(),
            );
        }
        prepare_arch_rootfs(&new_root, mirror, None, arch)
    })();
    if let Err(err) = prepared {
        let _ = fs::remove_dir_all(&staging);
        return Err(err);
    }

    // Transactional swap: move existing dest to a sibling backup first so a rename
    // failure never leaves the user without their previous rootfs.
    let backup = parent.join(format!(".backup-rootfs-{}", std::process::id()));
    if backup.exists() {
        let _ = fs::remove_dir_all(&backup);
    }
    let had_existing = dest.exists();
    if had_existing {
        fs::rename(dest, &backup).map_err(|err| {
            let _ = fs::remove_dir_all(&staging);
            format!(
                "failed to stage previous rootfs backup {} -> {}: {err}",
                dest.display(),
                backup.display()
            )
        })?;
    }

    if let Err(err) = fs::rename(&new_root, dest) {
        if had_existing {
            let _ = fs::rename(&backup, dest);
        }
        let _ = fs::remove_dir_all(&staging);
        return Err(format!(
            "failed to activate new rootfs {} -> {}: {err}",
            new_root.display(),
            dest.display()
        ));
    }

    if had_existing {
        let _ = fs::remove_dir_all(&backup);
    }
    if staging.exists() {
        let _ = fs::remove_dir_all(&staging);
    }

    Ok(())
}

fn unpack_by_format(archive_path: &Path, staging: &Path) -> Result<(), String> {
    let file = File::open(archive_path)
        .map_err(|err| format!("failed to open {}: {err}", archive_path.display()))?;
    let mut header = [0u8; 4];
    let mut probe = file
        .try_clone()
        .map_err(|err| format!("failed to clone handle: {err}"))?;
    let n = probe.read(&mut header).unwrap_or(0);

    let file = File::open(archive_path)
        .map_err(|err| format!("failed to reopen {}: {err}", archive_path.display()))?;
    let buf = BufReader::with_capacity(256 * 1024, file);

    // Detect compression by magic bytes first, falling back to extension.
    let is_zstd = n >= 4 && header == [0x28, 0xB5, 0x2F, 0xFD];
    let is_gzip = n >= 2 && header[0] == 0x1F && header[1] == 0x8B;

    if is_zstd {
        let decoder = StreamingDecoder::new(buf)
            .map_err(|err| format!("failed to initialize zstd decoder: {err}"))?;
        unpack_tar(decoder, staging)
    } else if is_gzip {
        let decoder = GzDecoder::new(buf);
        unpack_tar(decoder, staging)
    } else {
        unpack_tar(buf, staging)
    }
}

fn unpack_tar<R: Read>(reader: R, staging: &Path) -> Result<(), String> {
    let mut archive = Archive::new(reader);
    let is_root = is_effective_root();
    archive.set_preserve_permissions(is_root);
    archive.set_preserve_ownerships(is_root);
    archive.set_unpack_xattrs(false);

    #[cfg(unix)]
    let root_fd = open_dir_nofollow(None, staging.as_os_str())?;

    let entries = archive.entries().map_err(|err| {
        #[cfg(unix)]
        unsafe {
            libc::close(root_fd);
        }
        format!("failed to read tar entries: {err}")
    })?;

    // Collect deferred directory modes so read-only directories (e.g. ca-certificates/cadir)
    // do not block extracting files inside them.
    let mut deferred_dirs: Vec<(PathBuf, u32)> = Vec::new();

    let result: Result<(), String> = (|| {
        for entry_res in entries {
            let mut entry = entry_res.map_err(|err| format!("failed to read tar entry: {err}"))?;
            let entry_type = entry.header().entry_type();
            let rel_path = entry
                .path()
                .map_err(|err| format!("invalid tar entry path: {err}"))?
                .into_owned();
            let clean_rel = sanitize_tar_rel_path(&rel_path)?;

            if entry_type.is_hard_link()
                && let Some(link_target) = entry
                    .link_name()
                    .map_err(|err| format!("invalid tar hardlink target: {err}"))?
            {
                let clean_target = sanitize_tar_rel_path(&link_target)?;
                // Android SELinux denies link(2) for untrusted_app; materialize hardlinks as
                // regular file copies when extracting in rootless (PRoot) mode.
                if !is_root {
                    #[cfg(unix)]
                    {
                        materialize_hardlink_under_root(root_fd, &clean_target, &clean_rel)?;
                    }
                    #[cfg(not(unix))]
                    {
                        let src = staging.join(&clean_target);
                        let dst = staging.join(&clean_rel);
                        if let Some(parent) = dst.parent() {
                            fs::create_dir_all(parent).map_err(|err| {
                                format!(
                                    "failed to create parent dir for {}: {err}",
                                    rel_path.display()
                                )
                            })?;
                        }
                        let _ = fs::remove_file(&dst);
                        fs::copy(&src, &dst).map_err(|err| {
                            format!(
                                "failed to materialize hardlink {} -> {}: {err}",
                                dst.display(),
                                src.display()
                            )
                        })?;
                    }
                    continue;
                }
            }

            // Rootless extraction (PRoot) cannot create char/block device nodes without CAP_MKNOD;
            // PRoot bind-mounts host /dev at runtime, so skip special device entries when non-root.
            if !is_root
                && (entry_type.is_block_special()
                    || entry_type.is_character_special()
                    || entry_type.is_fifo())
            {
                continue;
            }

            if entry_type.is_dir() {
                let mode = entry.header().mode().unwrap_or(0o755);
                let unpacked = entry
                    .unpack_in(staging)
                    .map_err(|err| format!("failed to unpack dir {}: {err}", rel_path.display()))?;
                if !unpacked {
                    return Err(format!(
                        "refusing unsafe tar dir entry (unpack_in rejected): {}",
                        rel_path.display()
                    ));
                }
                if !clean_rel.as_os_str().is_empty() {
                    // Temporarily ensure owner write permission until extraction finishes,
                    // constrained strictly inside staging without following symlinks.
                    #[cfg(unix)]
                    set_dir_mode_under_root(root_fd, &clean_rel, (mode & 0o7777) | 0o700)?;
                    if is_root {
                        deferred_dirs.push((clean_rel, mode & 0o7777));
                    }
                }
            } else {
                let unpacked = entry
                    .unpack_in(staging)
                    .map_err(|err| format!("failed to unpack {}: {err}", rel_path.display()))?;
                if !unpacked {
                    return Err(format!(
                        "refusing unsafe tar entry (unpack_in rejected): {}",
                        rel_path.display()
                    ));
                }
            }
        }

        // Restore exact directory permissions in reverse (deepest first).
        #[cfg(unix)]
        for (rel_dir, mode) in deferred_dirs.into_iter().rev() {
            set_dir_mode_under_root(root_fd, &rel_dir, mode)?;
        }
        Ok(())
    })();

    #[cfg(unix)]
    unsafe {
        libc::close(root_fd);
    }

    result
}

#[cfg(test)]
#[path = "extract_tests.rs"]
mod tests;
