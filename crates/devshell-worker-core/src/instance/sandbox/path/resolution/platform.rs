use std::ffi::OsString;
#[cfg(unix)]
use std::fs::File;
#[cfg(not(unix))]
use std::io;
#[cfg(target_os = "linux")]
use std::os::fd::AsRawFd;
#[cfg(unix)]
use std::os::fd::OwnedFd;
use std::path::{Path, PathBuf};
use std::sync::Arc;

#[cfg(not(unix))]
use cap_std::ambient_authority;
use cap_std::fs::Dir as CapabilityDir;

use super::types::{AnchoredAccess, AnchoredTarget};
use super::{
    PathError, PathErrorKind, RequestedPath, ResolvedDirectory, ResolvedEntry, ResolvedPath,
    ResolvedTarget, existing_entry,
};

fn canonical_root_and_segments(
    workspace: &Path,
    requested: &RequestedPath,
) -> Result<(PathBuf, Vec<OsString>), PathError> {
    let root = workspace
        .canonicalize()
        .map_err(|error| PathError::new(PathErrorKind::WriteFailed, error.to_string()))?;
    let segments = workspace_segments(requested)?;
    Ok((root, segments))
}

fn join_segments(root: &Path, segments: &[OsString]) -> PathBuf {
    segments
        .iter()
        .fold(root.to_path_buf(), |path, segment| path.join(segment))
}

#[cfg(unix)]
fn unix_dir_flags() -> nix::fcntl::OFlag {
    use nix::fcntl::OFlag;
    OFlag::O_RDONLY | OFlag::O_DIRECTORY | OFlag::O_CLOEXEC | OFlag::O_NOFOLLOW
}

#[cfg(unix)]
fn open_unix_root(root: &Path) -> Result<OwnedFd, PathError> {
    nix::fcntl::open(root, unix_dir_flags(), nix::sys::stat::Mode::empty())
        .map_err(|error| PathError::new(PathErrorKind::WriteFailed, error.to_string()))
}

#[cfg(unix)]
fn walk_unix_parents(
    mut parent_fd: OwnedFd,
    parents: &[OsString],
    requested: &RequestedPath,
) -> Result<OwnedFd, PathError> {
    for segment in parents {
        parent_fd = nix::fcntl::openat(
            &parent_fd,
            segment.as_os_str(),
            unix_dir_flags(),
            nix::sys::stat::Mode::empty(),
        )
        .map_err(|error| map_resolution_error(error, requested))?;
    }
    Ok(parent_fd)
}

#[cfg(unix)]
fn unix_fd_path(fd: &OwnedFd, fallback: &Path) -> PathBuf {
    #[cfg(target_os = "linux")]
    {
        let _ = fallback;
        PathBuf::from("/proc/self/fd").join(fd.as_raw_fd().to_string())
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = fd;
        fallback.to_path_buf()
    }
}

#[cfg(unix)]
fn unix_parent_target_path(parent_fd: &OwnedFd, name: &OsString, canonical: &Path) -> PathBuf {
    #[cfg(target_os = "linux")]
    {
        let _ = canonical;
        unix_fd_path(parent_fd, canonical).join(name)
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = (parent_fd, name);
        canonical.to_path_buf()
    }
}

#[cfg(unix)]
pub(super) fn resolve_workspace_existing(
    workspace: &Path,
    requested: &RequestedPath,
) -> Result<ResolvedPath, PathError> {
    use nix::fcntl::{OFlag, openat};
    use nix::sys::stat::Mode;

    let (root, segments) = canonical_root_and_segments(workspace, requested)?;
    let root_fd = open_unix_root(&root)?;
    let Some((name, parents)) = segments.split_last() else {
        let access = unix_fd_path(&root_fd, &root);
        let directory = Arc::new(CapabilityDir::from_std_file(File::from(root_fd)));
        return Ok(ResolvedPath {
            canonical: root,
            target: access.clone(),
            access,
            anchored_access: Some(AnchoredAccess::Directory(directory)),
            anchored_target: None,
        });
    };

    let parent_fd = walk_unix_parents(root_fd, parents, requested)?;
    let final_fd = openat(
        &parent_fd,
        name.as_os_str(),
        OFlag::O_RDONLY | OFlag::O_CLOEXEC | OFlag::O_NOFOLLOW,
        Mode::empty(),
    )
    .map_err(|error| map_resolution_error(error, requested))?;
    let canonical = join_segments(&root, &segments);
    let access = unix_fd_path(&final_fd, &canonical);
    let target = unix_parent_target_path(&parent_fd, name, &canonical);

    let parent_directory = Arc::new(CapabilityDir::from_std_file(File::from(parent_fd)));
    let final_file = File::from(final_fd);
    let anchored_access = if final_file
        .metadata()
        .map_err(|error| PathError::new(PathErrorKind::WriteFailed, error.to_string()))?
        .is_dir()
    {
        AnchoredAccess::Directory(Arc::new(CapabilityDir::from_std_file(final_file)))
    } else {
        AnchoredAccess::File(Arc::new(final_file))
    };
    Ok(ResolvedPath {
        canonical,
        access,
        target,
        anchored_access: Some(anchored_access),
        anchored_target: Some(AnchoredTarget {
            directory: parent_directory,
            path: PathBuf::from(name),
        }),
    })
}

#[cfg(unix)]
pub(super) fn resolve_workspace_create(
    workspace: &Path,
    requested: &RequestedPath,
) -> Result<ResolvedPath, PathError> {
    let (root, segments) = canonical_root_and_segments(workspace, requested)?;
    let (name, parents) = segments.split_last().ok_or_else(|| {
        PathError::new(
            PathErrorKind::InvalidPath,
            "workspace root cannot be created",
        )
    })?;
    let parent_fd = walk_unix_parents(open_unix_root(&root)?, parents, requested)?;
    let canonical = join_segments(&root, &segments);
    let target = unix_parent_target_path(&parent_fd, name, &canonical);
    let parent_directory = Arc::new(CapabilityDir::from_std_file(File::from(parent_fd)));
    Ok(ResolvedPath {
        canonical,
        access: target.clone(),
        target,
        anchored_access: None,
        anchored_target: Some(AnchoredTarget {
            directory: parent_directory,
            path: PathBuf::from(name),
        }),
    })
}

#[cfg(unix)]
pub(super) fn resolve_workspace_entry(
    workspace: &Path,
    requested: &RequestedPath,
) -> Result<ResolvedEntry, PathError> {
    let (root, segments) = canonical_root_and_segments(workspace, requested)?;
    let canonical = join_segments(&root, &segments);
    let mut parent_fd = open_unix_root(&root)?;
    let Some((name, parents)) = segments.split_last() else {
        let directory = Arc::new(CapabilityDir::from_std_file(File::from(parent_fd)));
        return existing_entry(ResolvedTarget {
            path: root.clone(),
            directory: ResolvedDirectory {
                path: root,
                capability: Some(directory),
            },
            relative: PathBuf::new(),
        });
    };

    let mut parent_path = root;
    for segment in parents {
        match nix::fcntl::openat(
            &parent_fd,
            segment.as_os_str(),
            unix_dir_flags(),
            nix::sys::stat::Mode::empty(),
        ) {
            Ok(next) => {
                parent_fd = next;
                parent_path.push(segment);
            }
            Err(nix::errno::Errno::ENOENT) => return Ok(ResolvedEntry::Missing),
            Err(error) => return Err(map_resolution_error(error, requested)),
        }
    }
    let directory = Arc::new(CapabilityDir::from_std_file(File::from(parent_fd)));
    existing_entry(ResolvedTarget {
        path: canonical,
        directory: ResolvedDirectory {
            path: parent_path,
            capability: Some(directory),
        },
        relative: PathBuf::from(name),
    })
}

#[cfg(windows)]
fn open_windows_root(
    root: &Path,
    requested: &RequestedPath,
) -> Result<(Arc<CapabilityDir>, Vec<Arc<CapabilityDir>>), PathError> {
    let root_directory = Arc::new(
        CapabilityDir::open_ambient_dir(root, ambient_authority())
            .map_err(|error| map_capability_resolution_error(error, requested))?,
    );
    let guards = vec![root_directory.clone()];
    Ok((root_directory, guards))
}

#[cfg(windows)]
fn walk_windows_parents(
    mut parent: Arc<CapabilityDir>,
    parents: &[OsString],
    requested: &RequestedPath,
    guards: &mut Vec<Arc<CapabilityDir>>,
) -> Result<Arc<CapabilityDir>, PathError> {
    for segment in parents {
        reject_workspace_symlink(&parent, Path::new(segment), requested)?;
        let next = Arc::new(
            parent
                .open_dir(Path::new(segment))
                .map_err(|error| map_capability_resolution_error(error, requested))?,
        );
        guards.push(next.clone());
        parent = next;
    }
    Ok(parent)
}

#[cfg(windows)]
pub(super) fn resolve_workspace_existing(
    workspace: &Path,
    requested: &RequestedPath,
) -> Result<ResolvedPath, PathError> {
    let (root, segments) = canonical_root_and_segments(workspace, requested)?;
    let (root_directory, mut guards) = open_windows_root(&root, requested)?;
    let Some((name, parents)) = segments.split_last() else {
        return Ok(ResolvedPath {
            canonical: root.clone(),
            target: root.clone(),
            access: root,
            anchored_access: Some(AnchoredAccess::Directory(root_directory)),
            anchored_target: None,
            _anchor_guards: Arc::new(guards),
        });
    };

    let parent_directory = walk_windows_parents(root_directory, parents, requested, &mut guards)?;
    reject_workspace_symlink(&parent_directory, Path::new(name), requested)?;
    let metadata = parent_directory
        .metadata(Path::new(name))
        .map_err(|error| map_capability_resolution_error(error, requested))?;
    let canonical = join_segments(&root, &segments);
    let anchored_access = if metadata.is_dir() {
        let directory = Arc::new(
            parent_directory
                .open_dir(Path::new(name))
                .map_err(|error| map_capability_resolution_error(error, requested))?,
        );
        guards.push(directory.clone());
        AnchoredAccess::Directory(directory)
    } else {
        AnchoredAccess::File(Arc::new(
            parent_directory
                .open(Path::new(name))
                .map_err(|error| map_capability_resolution_error(error, requested))?
                .into_std(),
        ))
    };
    Ok(ResolvedPath {
        canonical: canonical.clone(),
        access: canonical.clone(),
        target: canonical,
        anchored_access: Some(anchored_access),
        anchored_target: Some(AnchoredTarget {
            directory: parent_directory,
            path: PathBuf::from(name),
        }),
        _anchor_guards: Arc::new(guards),
    })
}

#[cfg(windows)]
pub(super) fn resolve_workspace_create(
    workspace: &Path,
    requested: &RequestedPath,
) -> Result<ResolvedPath, PathError> {
    let (root, segments) = canonical_root_and_segments(workspace, requested)?;
    let (name, parents) = segments.split_last().ok_or_else(|| {
        PathError::new(
            PathErrorKind::InvalidPath,
            "workspace root cannot be created",
        )
    })?;
    let (root_directory, mut guards) = open_windows_root(&root, requested)?;
    let parent = walk_windows_parents(root_directory, parents, requested, &mut guards)?;
    let canonical = join_segments(&root, &segments);
    Ok(ResolvedPath {
        canonical: canonical.clone(),
        access: canonical.clone(),
        target: canonical,
        anchored_access: None,
        anchored_target: Some(AnchoredTarget {
            directory: parent,
            path: PathBuf::from(name),
        }),
        _anchor_guards: Arc::new(guards),
    })
}

#[cfg(windows)]
pub(super) fn resolve_workspace_entry(
    workspace: &Path,
    requested: &RequestedPath,
) -> Result<ResolvedEntry, PathError> {
    let (root, segments) = canonical_root_and_segments(workspace, requested)?;
    let canonical = join_segments(&root, &segments);
    let (root_directory, mut guards) = open_windows_root(&root, requested)?;
    let Some((name, parents)) = segments.split_last() else {
        return existing_entry(ResolvedTarget {
            path: root.clone(),
            directory: ResolvedDirectory {
                path: root,
                capability: Some(root_directory),
            },
            relative: PathBuf::new(),
            _anchor_guards: Arc::new(guards),
        });
    };

    let mut parent = root_directory;
    let mut parent_path = root;
    for segment in parents {
        let metadata = match parent.symlink_metadata(Path::new(segment)) {
            Ok(metadata) => metadata,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                return Ok(ResolvedEntry::Missing);
            }
            Err(error) => return Err(map_capability_resolution_error(error, requested)),
        };
        if metadata.file_type().is_symlink() {
            return Err(PathError::new(
                PathErrorKind::PathEscapesWorkspace,
                format!(
                    "workspace path contains a symbolic link or reparse point: {}",
                    requested.raw
                ),
            ));
        }
        if !metadata.is_dir() {
            return Err(PathError::new(
                PathErrorKind::NotDirectory,
                format!(
                    "workspace path parent is not a directory: {}",
                    requested.raw
                ),
            ));
        }
        let next = Arc::new(
            parent
                .open_dir(Path::new(segment))
                .map_err(|error| map_capability_resolution_error(error, requested))?,
        );
        guards.push(next.clone());
        parent = next;
        parent_path.push(segment);
    }
    existing_entry(ResolvedTarget {
        path: canonical,
        directory: ResolvedDirectory {
            path: parent_path,
            capability: Some(parent),
        },
        relative: PathBuf::from(name),
        _anchor_guards: Arc::new(guards),
    })
}

#[cfg(windows)]
fn reject_workspace_symlink(
    directory: &CapabilityDir,
    path: &Path,
    requested: &RequestedPath,
) -> Result<(), PathError> {
    let metadata = directory
        .symlink_metadata(path)
        .map_err(|error| map_capability_resolution_error(error, requested))?;
    if metadata.file_type().is_symlink() {
        return Err(PathError::new(
            PathErrorKind::PathEscapesWorkspace,
            format!(
                "workspace path contains a symbolic link or reparse point: {}",
                requested.raw
            ),
        ));
    }
    Ok(())
}

#[cfg(windows)]
fn map_capability_resolution_error(error: io::Error, requested: &RequestedPath) -> PathError {
    let code = if error.kind() == io::ErrorKind::NotFound {
        PathErrorKind::NotFound
    } else {
        PathErrorKind::WriteFailed
    };
    PathError::new(
        code,
        format!(
            "failed to resolve {} within workspace: {error}",
            requested.raw
        ),
    )
}

#[cfg(any(unix, windows))]
pub(super) fn workspace_segments(requested: &RequestedPath) -> Result<Vec<OsString>, PathError> {
    let relative = requested.raw.strip_prefix("./").ok_or_else(|| {
        PathError::new(
            PathErrorKind::InvalidPath,
            "workspace path must start with ./",
        )
    })?;
    if relative.is_empty() {
        return Ok(Vec::new());
    }
    Ok(Path::new(relative)
        .components()
        .map(|component| component.as_os_str().to_owned())
        .collect())
}

#[cfg(unix)]
fn map_resolution_error(error: nix::errno::Errno, requested: &RequestedPath) -> PathError {
    let code = match error {
        nix::errno::Errno::ENOENT => PathErrorKind::NotFound,
        nix::errno::Errno::ELOOP => PathErrorKind::PathEscapesWorkspace,
        _ => PathErrorKind::WriteFailed,
    };
    PathError::new(
        code,
        format!(
            "failed to resolve {} without symbolic links: {error}",
            requested.raw
        ),
    )
}
