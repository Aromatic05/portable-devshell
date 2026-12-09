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
fn open_dir_nofollow(parent_fd: Option<libc::c_int>, name: &std::ffi::OsStr) -> Result<libc::c_int, String> {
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
            return Err(format!("non-normal path component in {}", rel_dir.display()));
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

    let staging = parent.join(format!(
        ".staging-extract-{}",
        std::process::id()
    ));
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
    let new_root = if fs::symlink_metadata(&nested_x64).is_ok_and(|meta| meta.file_type().is_dir()) {
        nested_x64.clone()
    } else {
        staging.clone()
    };

    // Prepare and validate the staged tree before replacing the live rootfs.
    let prepared = (|| {
        let root = crate::rootfs_fs::RootfsDir::open(&new_root)?;
        if !root.is_executable_file("usr/bin/bash")? || !root.is_executable_file("usr/bin/pacman")? {
            return Err("archive is not an Arch rootfs (missing executable usr/bin/bash or usr/bin/pacman)".to_string());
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

    let entries = archive
        .entries()
        .map_err(|err| {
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
            let mut entry =
                entry_res.map_err(|err| format!("failed to read tar entry: {err}"))?;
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
                    let src = staging.join(&clean_target);
                    let dst = staging.join(&clean_rel);
                    if let Some(parent) = dst.parent() {
                        fs::create_dir_all(parent).map_err(|err| {
                            format!("failed to create parent dir for {}: {err}", rel_path.display())
                        })?;
                    }
                    let _ = fs::remove_file(&dst);
                    let meta = fs::symlink_metadata(&src).map_err(|err| {
                        format!(
                            "failed to stat hardlink target {} for {}: {err}",
                            clean_target.display(),
                            rel_path.display()
                        )
                    })?;
                    if meta.file_type().is_symlink() {
                        #[cfg(unix)]
                        {
                            let target = fs::read_link(&src).map_err(|err| {
                                format!("failed to readlink {}: {err}", src.display())
                            })?;
                            std::os::unix::fs::symlink(&target, &dst).map_err(|err| {
                                format!("failed to recreate symlink {}: {err}", dst.display())
                            })?;
                        }
                    } else {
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
mod tests {
    use super::*;
    use std::io::Cursor;
    use tar::{Builder, EntryType, Header};

    fn temp_test_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!(
            "devshell-extract-test-{tag}-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn rejects_parent_traversal_and_absolute_paths() {
        assert!(sanitize_tar_rel_path(Path::new("../escape")).is_err());
        assert!(sanitize_tar_rel_path(Path::new("a/../../escape")).is_err());
        assert!(sanitize_tar_rel_path(Path::new("/etc/passwd")).is_err());
        assert_eq!(
            sanitize_tar_rel_path(Path::new("./etc/hosts")).unwrap(),
            PathBuf::from("etc/hosts")
        );
    }

    #[test]
    fn unpack_tar_rejects_traversal_dir_entry() {
        let mut bytes = Vec::new();
        {
            let mut builder = Builder::new(&mut bytes);
            let mut header = Header::new_gnu();
            header.set_entry_type(EntryType::Directory);
            header.set_size(0);
            header.set_mode(0o755);
            // Write raw "../outside-dir" into the header name bytes directly.
            let raw_name = b"../outside-dir";
            header.as_gnu_mut().unwrap().name[..raw_name.len()].copy_from_slice(raw_name);
            header.set_cksum();
            builder.append(&header, Cursor::new(&[][..])).unwrap();
            builder.finish().unwrap();
        }

        let staging = temp_test_dir("traversal");
        let err = unpack_tar(Cursor::new(bytes), &staging).unwrap_err();
        assert!(err.contains("refusing unsafe tar entry path"), "got: {err}");
        let _ = fs::remove_dir_all(&staging);
    }

    #[test]
    fn unpack_tar_extracts_normal_nested_entries() {
        let mut bytes = Vec::new();
        {
            let mut builder = Builder::new(&mut bytes);
            let mut dir_hdr = Header::new_gnu();
            dir_hdr.set_entry_type(EntryType::Directory);
            dir_hdr.set_size(0);
            dir_hdr.set_mode(0o555);
            builder.append_data(&mut dir_hdr, "etc/cadir", Cursor::new(&[][..])).unwrap();

            let payload = b"hello-rootfs";
            let mut file_hdr = Header::new_gnu();
            file_hdr.set_entry_type(EntryType::Regular);
            file_hdr.set_size(payload.len() as u64);
            file_hdr.set_mode(0o644);
            builder
                .append_data(&mut file_hdr, "etc/cadir/cert.pem", Cursor::new(&payload[..]))
                .unwrap();
            builder.finish().unwrap();
        }

        let staging = temp_test_dir("normal");
        unpack_tar(Cursor::new(bytes), &staging).unwrap();
        assert_eq!(
            fs::read_to_string(staging.join("etc/cadir/cert.pem")).unwrap(),
            "hello-rootfs"
        );
        let _ = fs::remove_dir_all(&staging);
    }

    #[test]
    fn extract_rootfs_preserves_existing_dest_on_invalid_archive() {
        let root = temp_test_dir("tx-preserve");
        let dest = root.join("arch-rootfs");
        fs::create_dir_all(dest.join("etc")).unwrap();
        fs::write(dest.join("etc/marker"), "old-rootfs").unwrap();

        let bad_archive = root.join("corrupt.tar");
        let mut bytes = Vec::new();
        {
            let mut builder = Builder::new(&mut bytes);
            let mut header = Header::new_gnu();
            header.set_entry_type(EntryType::Directory);
            header.set_size(0);
            header.set_mode(0o755);
            let raw_name = b"../escape";
            header.as_gnu_mut().unwrap().name[..raw_name.len()].copy_from_slice(raw_name);
            header.set_cksum();
            builder.append(&header, Cursor::new(&[][..])).unwrap();
            builder.finish().unwrap();
        }
        fs::write(&bad_archive, &bytes).unwrap();

        assert!(extract_rootfs(&bad_archive, &dest, None, None).is_err());
        assert_eq!(
            fs::read_to_string(dest.join("etc/marker")).unwrap(),
            "old-rootfs"
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn valid_archive_keeps_old_rootfs_until_arch_bootstrap_succeeds() {
        let root = temp_test_dir("tx-bootstrap");
        let dest = root.join("arch-rootfs");
        fs::create_dir(&dest).unwrap();
        fs::write(dest.join("marker"), "old-rootfs").unwrap();
        let archive = root.join("rootfs.tar");
        let payload = b"fixture";
        let write_archive = |paths: &[&str]| {
            let mut builder = Builder::new(File::create(&archive).unwrap());
            for path in paths {
                let mut header = Header::new_gnu();
                header.set_entry_type(EntryType::Regular);
                header.set_size(payload.len() as u64);
                header.set_mode(0o755);
                builder.append_data(&mut header, path, &payload[..]).unwrap();
            }
            builder.finish().unwrap();
        };

        write_archive(&["README"]);
        let error = extract_rootfs(&archive, &dest, None, Some("x64")).unwrap_err();
        assert!(error.contains("not an Arch rootfs"), "{error}");
        assert_eq!(fs::read_to_string(dest.join("marker")).unwrap(), "old-rootfs");

        write_archive(&["usr/bin/bash", "usr/bin/pacman", "etc"]);
        extract_rootfs(&archive, &dest, None, Some("x64")).unwrap_err();
        assert_eq!(fs::read_to_string(dest.join("marker")).unwrap(), "old-rootfs");

        write_archive(&["root.x86_64/usr/bin/bash", "root.x86_64/usr/bin/pacman"]);
        extract_rootfs(&archive, &dest, None, Some("x64")).unwrap();
        assert!(dest.join("etc/resolv.conf").is_file());
        assert!(!dest.join("marker").exists());
        fs::remove_dir_all(&root).unwrap();
    }

}
