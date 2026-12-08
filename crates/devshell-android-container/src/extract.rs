use std::fs::{self, File};
use std::io::{BufReader, Read};
use std::path::Path;

#[cfg(unix)]
fn is_effective_root() -> bool {
    unsafe { libc::geteuid() == 0 }
}

#[cfg(not(unix))]
fn is_effective_root() -> bool {
    false
}

#[cfg(unix)]
fn set_unix_mode(path: &Path, mode: u32) {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(mode));
}

#[cfg(not(unix))]
fn set_unix_mode(_path: &Path, _mode: u32) {}

use flate2::read::GzDecoder;
use ruzstd::decoding::StreamingDecoder;
use tar::Archive;

/// Extract a `.tar.gz`, `.tgz`, `.tar.zst`, or plain `.tar` Arch rootfs archive
/// into `dest`, unwrapping a nested `root.x86_64/` directory if present.
///
/// Pure-Rust implementation avoids Android toybox `tar` limitations (notably missing `--zstd`).
pub fn extract_rootfs(archive_path: &Path, dest: &Path) -> Result<(), String> {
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

    if dest.exists() {
        fs::remove_dir_all(dest)
            .map_err(|err| format!("failed to clear previous rootfs {}: {err}", dest.display()))?;
    }

    // Arch x86_64 official bootstrap tarballs nest files inside `root.x86_64/`.
    let nested_x64 = staging.join("root.x86_64");
    if nested_x64.is_dir() {
        fs::rename(&nested_x64, dest).map_err(|err| {
            format!(
                "failed to move {} -> {}: {err}",
                nested_x64.display(),
                dest.display()
            )
        })?;
        let _ = fs::remove_dir_all(&staging);
    } else {
        fs::rename(&staging, dest).map_err(|err| {
            format!(
                "failed to move {} -> {}: {err}",
                staging.display(),
                dest.display()
            )
        })?;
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

    let entries = archive
        .entries()
        .map_err(|err| format!("failed to read tar entries: {err}"))?;

    // Collect deferred directory modes so read-only directories (e.g. ca-certificates/cadir)
    // do not block extracting files inside them.
    let mut deferred_dirs: Vec<(std::path::PathBuf, u32)> = Vec::new();

    for entry_res in entries {
        let mut entry =
            entry_res.map_err(|err| format!("failed to read tar entry: {err}"))?;
        let entry_type = entry.header().entry_type();
        let rel_path = entry
            .path()
            .map_err(|err| format!("invalid tar entry path: {err}"))?
            .into_owned();
        if entry_type.is_dir() {
            let mode = entry.header().mode().unwrap_or(0o755);
            entry
                .unpack_in(staging)
                .map_err(|err| format!("failed to unpack dir {}: {err}", rel_path.display()))?;
            let full = staging.join(&rel_path);
            // Temporarily ensure owner write permission until extraction finishes.
            set_unix_mode(&full, mode | 0o700);
            if is_root {
                deferred_dirs.push((full, mode));
            }
        } else {
            entry
                .unpack_in(staging)
                .map_err(|err| format!("failed to unpack {}: {err}", rel_path.display()))?;
        }
    }

    // Restore exact directory permissions in reverse (deepest first).
    for (dir_path, mode) in deferred_dirs.into_iter().rev() {
        set_unix_mode(&dir_path, mode);
    }
    Ok(())
}
