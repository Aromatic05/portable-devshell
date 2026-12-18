use std::fs;
use std::io::{self, Write};
#[cfg(windows)]
use std::os::windows::ffi::OsStrExt;
#[cfg(windows)]
use std::os::windows::fs::OpenOptionsExt;
#[cfg(windows)]
use std::os::windows::io::AsRawHandle;
use std::path::Path;

use tempfile::NamedTempFile;
use uuid::Uuid;
#[cfg(windows)]
use windows_sys::Win32::Storage::FileSystem::{
    DELETE, FILE_RENAME_INFO, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
    FileRenameInfoEx, SetFileInformationByHandle,
};

use devshell_worker_core::instance::sandbox::path::{ResolvedPath, ResolvedTarget};
use crate::file::state::{TextFile, TextMetadata};
use crate::{ToolCancellation, ToolError};

pub enum PublishMode {
    Replace,
    NoClobber,
}

pub fn new_temp(target: &Path) -> Result<NamedTempFile, ToolError> {
    let parent = target
        .parent()
        .ok_or_else(|| ToolError::new("file.writeFailed", "target has no parent"))?;
    fs::create_dir_all(parent)
        .map_err(|error| ToolError::new("file.writeFailed", error.to_string()))?;
    NamedTempFile::new_in(parent)
        .map_err(|error| ToolError::new("file.writeFailed", error.to_string()))
}

pub fn publish(temp: NamedTempFile, target: &Path, mode: PublishMode) -> Result<(), ToolError> {
    match mode {
        #[cfg(windows)]
        PublishMode::Replace => publish_replace_windows(temp, target),
        #[cfg(not(windows))]
        PublishMode::Replace => temp
            .persist(target)
            .map(|_| ())
            .map_err(|error| ToolError::new("file.writeFailed", error.error.to_string())),
        PublishMode::NoClobber => temp.persist_noclobber(target).map(|_| ()).map_err(|error| {
            if error.error.kind() == io::ErrorKind::AlreadyExists {
                ToolError::new("file.alreadyExists", "destination already exists")
            } else {
                ToolError::new("file.writeFailed", error.error.to_string())
            }
        }),
    }
}

#[cfg(windows)]
fn publish_replace_windows(temp: NamedTempFile, target: &Path) -> Result<(), ToolError> {
    const FILE_RENAME_FLAG_REPLACE_IF_EXISTS: u32 = 0x1;
    const FILE_RENAME_FLAG_POSIX_SEMANTICS: u32 = 0x2;

    let (file, temp_path) = temp
        .keep()
        .map_err(|error| ToolError::new("file.writeFailed", error.error.to_string()))?;
    drop(file);

    let result = (|| {
        let source = fs::OpenOptions::new()
            .access_mode(DELETE)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
            .open(&temp_path)
            .map_err(|error| ToolError::new("file.writeFailed", error.to_string()))?;
        let file_name = target.as_os_str().encode_wide().collect::<Vec<_>>();
        let file_name_bytes = file_name
            .len()
            .checked_mul(std::mem::size_of::<u16>())
            .and_then(|length| u32::try_from(length).ok())
            .ok_or_else(|| ToolError::new("file.writeFailed", "destination path is too long"))?;
        let buffer_len = std::mem::size_of::<FILE_RENAME_INFO>()
            .checked_add(file_name_bytes as usize)
            .and_then(|length| length.checked_sub(std::mem::size_of::<u16>()))
            .ok_or_else(|| ToolError::new("file.writeFailed", "destination path is too long"))?;
        let mut buffer = vec![0_u8; buffer_len];
        let info = buffer.as_mut_ptr().cast::<FILE_RENAME_INFO>();
        unsafe {
            (*info).Anonymous.Flags =
                FILE_RENAME_FLAG_REPLACE_IF_EXISTS | FILE_RENAME_FLAG_POSIX_SEMANTICS;
            (*info).RootDirectory = std::ptr::null_mut();
            (*info).FileNameLength = file_name_bytes;
            std::ptr::copy_nonoverlapping(
                file_name.as_ptr(),
                (*info).FileName.as_mut_ptr(),
                file_name.len(),
            );
        }
        let renamed = unsafe {
            SetFileInformationByHandle(
                source.as_raw_handle(),
                FileRenameInfoEx,
                info.cast(),
                u32::try_from(buffer.len()).map_err(|_| {
                    ToolError::new("file.writeFailed", "rename buffer is too large")
                })?,
            )
        };
        if renamed == 0 {
            return Err(ToolError::new(
                "file.writeFailed",
                io::Error::last_os_error().to_string(),
            ));
        }
        Ok(())
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temp_path);
    }
    result
}

pub fn write_atomic(
    target: &ResolvedTarget,
    bytes: &[u8],
    mode: PublishMode,
    permissions: Option<u32>,
    before_publish: impl FnOnce() -> Result<(), ToolError>,
) -> Result<(), ToolError> {
    write_atomic_with(
        target,
        mode,
        permissions,
        |writer| {
            writer
                .write_all(bytes)
                .map_err(|error| ToolError::new("file.writeFailed", error.to_string()))
        },
        before_publish,
    )
}

pub fn write_atomic_with(
    target: &ResolvedTarget,
    mode: PublishMode,
    permissions: Option<u32>,
    write: impl FnOnce(&mut dyn Write) -> Result<(), ToolError>,
    before_publish: impl FnOnce() -> Result<(), ToolError>,
) -> Result<(), ToolError> {
    let mut write = Some(write);
    if !target.is_anchored() {
        let mut temp = new_temp(target.path())?;
        write.take().expect("atomic writer is available")(&mut temp)?;
        temp.flush()
            .map_err(|error| ToolError::new("file.writeFailed", error.to_string()))?;
        temp.as_file()
            .sync_all()
            .map_err(|error| ToolError::new("file.writeFailed", error.to_string()))?;
        #[cfg(unix)]
        if let Some(mode) = permissions {
            use std::os::unix::fs::PermissionsExt;
            temp.as_file()
                .set_permissions(fs::Permissions::from_mode(mode))
                .map_err(|error| ToolError::new("file.writeFailed", error.to_string()))?;
        }
        before_publish()?;
        return publish(temp, target.path(), mode);
    }

    let temporary = target
        .sibling(&format!(".devshell-publish-{}.tmp", Uuid::new_v4()))
        .map_err(|error| ToolError::new("file.writeFailed", error.to_string()))?;
    let result = (|| {
        let mut file = temporary
            .create_file_new()
            .map_err(|error| ToolError::new("file.writeFailed", error.to_string()))?;
        write.take().expect("atomic writer is available")(&mut file)?;
        file.flush()
            .map_err(|error| ToolError::new("file.writeFailed", error.to_string()))?;
        file.sync_all()
            .map_err(|error| ToolError::new("file.writeFailed", error.to_string()))?;
        if let Some(mode) = permissions {
            temporary
                .set_permissions(mode)
                .map_err(|error| ToolError::new("file.writeFailed", error.to_string()))?;
        }
        before_publish()?;
        match mode {
            PublishMode::Replace => temporary
                .rename_to(target)
                .map_err(|error| ToolError::new("file.writeFailed", error.to_string()))?,
            PublishMode::NoClobber => {
                temporary.hard_link_to(target).map_err(|error| {
                    if error.kind() == io::ErrorKind::AlreadyExists {
                        ToolError::new("file.alreadyExists", "destination already exists")
                    } else {
                        ToolError::new("file.writeFailed", error.to_string())
                    }
                })?;
                temporary
                    .remove()
                    .map_err(|error| ToolError::new("file.writeFailed", error.to_string()))?;
            }
        }
        target
            .sync_parent()
            .map_err(|error| ToolError::new("file.writeFailed", error.to_string()))
    })();
    if result.is_err() {
        let _ = temporary.remove();
    }
    result
}

pub(super) fn publish_text(
    resolved: &ResolvedPath,
    text: &TextFile,
    expected_revision: Option<&str>,
    cancellation: &ToolCancellation,
) -> Result<(), ToolError> {
    let target = resolved
        .target()
        .map_err(|error| ToolError::new("file.writeFailed", error.to_string()))?;
    #[cfg(unix)]
    let permissions = expected_revision
        .map(|_| resolved.metadata())
        .transpose()
        .map_err(|error| ToolError::new("file.writeFailed", error.to_string()))?
        .map(|metadata| metadata.mode());
    #[cfg(not(unix))]
    let permissions = None;
    write_atomic(
        &target,
        &text.encoded(),
        PublishMode::Replace,
        permissions,
        || {
            if let Some(expected_revision) = expected_revision {
                let current = TextMetadata::inspect_file(
                    resolved
                        .open_file()
                        .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?,
                    cancellation,
                )?;
                if current.revision != expected_revision {
                    return Err(ToolError::retryable(
                        "file.revisionMismatch",
                        "file changed while preparing the write",
                    ));
                }
            }
            Ok(())
        },
    )
}

pub(super) fn atomic_move_no_replace_resolved(
    source: &ResolvedTarget,
    target: &ResolvedTarget,
) -> Result<(), ToolError> {
    if !source.is_anchored() || !target.is_anchored() {
        return atomic_move_no_replace(source.path(), target.path());
    }
    source.hard_link_to(target).map_err(map_move_error)?;
    if let Err(error) = source.remove() {
        let _ = target.remove();
        return Err(ToolError::new("file.writeFailed", error.to_string()));
    }
    target
        .sync_parent()
        .map_err(|error| ToolError::new("file.writeFailed", error.to_string()))
}

#[cfg(any(target_os = "linux", target_os = "android"))]
pub(super) fn atomic_move_no_replace(source: &Path, target: &Path) -> Result<(), ToolError> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    let source = CString::new(source.as_os_str().as_bytes())
        .map_err(|_| ToolError::new("file.invalidPath", "source path contains NUL"))?;
    let target = CString::new(target.as_os_str().as_bytes())
        .map_err(|_| ToolError::new("file.invalidPath", "target path contains NUL"))?;
    // libc exposes renameat2 only for glibc targets. Invoke the Linux syscall
    // directly so the same no-replace operation also works in static musl builds.
    let result = unsafe {
        nix::libc::syscall(
            nix::libc::SYS_renameat2,
            nix::libc::AT_FDCWD,
            source.as_ptr(),
            nix::libc::AT_FDCWD,
            target.as_ptr(),
            nix::libc::RENAME_NOREPLACE,
        )
    };
    if result == 0 {
        return Ok(());
    }
    Err(map_move_error(io::Error::last_os_error()))
}

#[cfg(target_os = "macos")]
pub(super) fn atomic_move_no_replace(source: &Path, target: &Path) -> Result<(), ToolError> {
    use std::ffi::CString;
    use std::os::unix::ffi::OsStrExt;

    let source = CString::new(source.as_os_str().as_bytes())
        .map_err(|_| ToolError::new("file.invalidPath", "source path contains NUL"))?;
    let target = CString::new(target.as_os_str().as_bytes())
        .map_err(|_| ToolError::new("file.invalidPath", "target path contains NUL"))?;
    let result =
        unsafe { nix::libc::renamex_np(source.as_ptr(), target.as_ptr(), nix::libc::RENAME_EXCL) };
    if result == 0 {
        return Ok(());
    }
    Err(map_move_error(io::Error::last_os_error()))
}

#[cfg(windows)]
pub(super) fn atomic_move_no_replace(source: &Path, target: &Path) -> Result<(), ToolError> {
    use windows_sys::Win32::Storage::FileSystem::MoveFileExW;

    let source = source
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect::<Vec<_>>();
    let target = target
        .as_os_str()
        .encode_wide()
        .chain(std::iter::once(0))
        .collect::<Vec<_>>();
    let result = unsafe { MoveFileExW(source.as_ptr(), target.as_ptr(), 0) };
    if result != 0 {
        return Ok(());
    }
    Err(map_move_error(io::Error::last_os_error()))
}

#[cfg(all(
    unix,
    not(any(target_os = "linux", target_os = "android", target_os = "macos"))
))]
pub(super) fn atomic_move_no_replace(_source: &Path, _target: &Path) -> Result<(), ToolError> {
    Err(ToolError::new(
        "file.atomicMoveUnsupported",
        "atomic no-clobber move is unsupported on this operating system",
    ))
}

fn map_move_error(error: io::Error) -> ToolError {
    match error.raw_os_error() {
        #[cfg(unix)]
        Some(code) if code == nix::libc::EEXIST => {
            ToolError::new("file.alreadyExists", "Move to target already exists")
        }
        #[cfg(unix)]
        Some(code) if code == nix::libc::EXDEV => ToolError::new(
            "file.crossDeviceMoveUnsupported",
            "Move to requires source and target on the same filesystem",
        ),
        #[cfg(windows)]
        Some(80 | 183) => ToolError::new("file.alreadyExists", "Move to target already exists"),
        #[cfg(windows)]
        Some(17) => ToolError::new(
            "file.crossDeviceMoveUnsupported",
            "Move to requires source and target on the same filesystem",
        ),
        _ => ToolError::new("file.writeFailed", error.to_string()),
    }
}

#[cfg(test)]
mod tests {
    use std::fs;
    #[cfg(windows)]
    use std::io::Read;
    use std::io::Write;

    use super::{PublishMode, atomic_move_no_replace, new_temp, publish};

    #[test]
    fn atomic_move_never_replaces_an_existing_target() {
        let directory = devshell_worker_core::testing::temp_dir();
        let source = directory.path().join("source.txt");
        let target = directory.path().join("target.txt");
        fs::write(&source, "source").unwrap();
        fs::write(&target, "target").unwrap();

        let error = atomic_move_no_replace(&source, &target).unwrap_err();
        assert_eq!(error.code, "file.alreadyExists");
        assert_eq!(fs::read_to_string(&source).unwrap(), "source");
        assert_eq!(fs::read_to_string(&target).unwrap(), "target");
    }

    #[test]
    fn no_clobber_publish_never_replaces_a_racing_target() {
        let directory = devshell_worker_core::testing::temp_dir();
        let target = directory.path().join("target.txt");
        fs::write(&target, "existing").unwrap();
        let mut temp = new_temp(&target).unwrap();
        temp.write_all(b"replacement").unwrap();

        let error = publish(temp, &target, PublishMode::NoClobber).unwrap_err();

        assert_eq!(error.code, "file.alreadyExists");
        assert_eq!(fs::read_to_string(target).unwrap(), "existing");
    }

    #[cfg(windows)]
    #[test]
    fn replace_publish_replaces_an_open_target_on_windows() {
        let directory = devshell_worker_core::testing::temp_dir();
        let target = directory.path().join("target.txt");
        fs::write(&target, "existing").unwrap();
        let mut open_target = fs::File::open(&target).unwrap();
        let mut temp = new_temp(&target).unwrap();
        temp.write_all(b"replacement").unwrap();

        publish(temp, &target, PublishMode::Replace).unwrap();

        assert_eq!(fs::read_to_string(&target).unwrap(), "replacement");
        let mut original = String::new();
        open_target.read_to_string(&mut original).unwrap();
        assert_eq!(original, "existing");
    }
}
