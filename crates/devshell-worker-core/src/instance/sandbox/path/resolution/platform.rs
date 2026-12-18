use std::ffi::OsString;
use std::fs::File;
#[cfg(not(unix))]
use std::io;
#[cfg(unix)]
use std::os::fd::{AsRawFd, OwnedFd};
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

#[cfg(unix)]
pub(super) fn resolve_workspace_existing(
    workspace: &Path,
    requested: &RequestedPath,
) -> Result<ResolvedPath, PathError> {
    use nix::fcntl::{OFlag, open, openat};
    use nix::sys::stat::Mode;

    let root = workspace
        .canonicalize()
        .map_err(|error| PathError::new(PathErrorKind::WriteFailed, error.to_string()))?;
    let root_fd = open(
        &root,
        OFlag::O_RDONLY | OFlag::O_DIRECTORY | OFlag::O_CLOEXEC | OFlag::O_NOFOLLOW,
        Mode::empty(),
    )
    .map_err(|error| PathError::new(PathErrorKind::WriteFailed, error.to_string()))?;
    let segments = workspace_segments(requested)?;
    if segments.is_empty() {
        #[cfg(target_os = "linux")]
        let access = descriptor_path(&root_fd);
        #[cfg(not(target_os = "linux"))]
        let access = root.clone();
        let directory = Arc::new(CapabilityDir::from_std_file(File::from(root_fd)));
        return Ok(ResolvedPath {
            canonical: root,
            target: access.clone(),
            access,
            anchored_access: Some(AnchoredAccess::Directory(directory)),
            anchored_target: None,
        });
    }

    let mut parent_fd = root_fd;
    for segment in &segments[..segments.len() - 1] {
        parent_fd = openat(
            &parent_fd,
            segment.as_os_str(),
            OFlag::O_RDONLY | OFlag::O_DIRECTORY | OFlag::O_CLOEXEC | OFlag::O_NOFOLLOW,
            Mode::empty(),
        )
        .map_err(|error| map_resolution_error(error, requested))?;
    }
    let name = segments.last().expect("workspace target segment exists");
    let final_fd = openat(
        &parent_fd,
        name.as_os_str(),
        OFlag::O_RDONLY | OFlag::O_CLOEXEC | OFlag::O_NOFOLLOW,
        Mode::empty(),
    )
    .map_err(|error| map_resolution_error(error, requested))?;
    let canonical = segments
        .iter()
        .fold(root, |path, segment| path.join(segment));
    #[cfg(target_os = "linux")]
    let access = descriptor_path(&final_fd);
    #[cfg(not(target_os = "linux"))]
    let access = canonical.clone();
    #[cfg(target_os = "linux")]
    let target = descriptor_path(&parent_fd).join(name);
    #[cfg(not(target_os = "linux"))]
    let target = canonical.clone();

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
    use nix::fcntl::{OFlag, open, openat};
    use nix::sys::stat::Mode;

    let root = workspace
        .canonicalize()
        .map_err(|error| PathError::new(PathErrorKind::WriteFailed, error.to_string()))?;
    let segments = workspace_segments(requested)?;
    let (name, parents) = segments.split_last().ok_or_else(|| {
        PathError::new(
            PathErrorKind::InvalidPath,
            "workspace root cannot be created",
        )
    })?;
    let mut parent_fd = open(
        &root,
        OFlag::O_RDONLY | OFlag::O_DIRECTORY | OFlag::O_CLOEXEC | OFlag::O_NOFOLLOW,
        Mode::empty(),
    )
    .map_err(|error| PathError::new(PathErrorKind::WriteFailed, error.to_string()))?;
    for segment in parents {
        parent_fd = openat(
            &parent_fd,
            segment.as_os_str(),
            OFlag::O_RDONLY | OFlag::O_DIRECTORY | OFlag::O_CLOEXEC | OFlag::O_NOFOLLOW,
            Mode::empty(),
        )
        .map_err(|error| map_resolution_error(error, requested))?;
    }
    let canonical = segments
        .iter()
        .fold(root, |path, segment| path.join(segment));
    #[cfg(target_os = "linux")]
    let target = descriptor_path(&parent_fd).join(name);
    #[cfg(not(target_os = "linux"))]
    let target = canonical.clone();
    let parent_directory = Arc::new(CapabilityDir::from_std_file(File::from(parent_fd)));
    Ok(ResolvedPath {
        canonical: canonical.clone(),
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
    use nix::fcntl::{OFlag, open, openat};
    use nix::sys::stat::Mode;

    let root = workspace
        .canonicalize()
        .map_err(|error| PathError::new(PathErrorKind::WriteFailed, error.to_string()))?;
    let segments = workspace_segments(requested)?;
    let canonical = segments
        .iter()
        .fold(root.clone(), |path, segment| path.join(segment));
    let mut parent_fd = open(
        &root,
        OFlag::O_RDONLY | OFlag::O_DIRECTORY | OFlag::O_CLOEXEC | OFlag::O_NOFOLLOW,
        Mode::empty(),
    )
    .map_err(|error| PathError::new(PathErrorKind::WriteFailed, error.to_string()))?;
    if segments.is_empty() {
        let directory = Arc::new(CapabilityDir::from_std_file(File::from(parent_fd)));
        let target = ResolvedTarget {
            path: root.clone(),
            directory: ResolvedDirectory {
                path: root,
                capability: Some(directory),
            },
            relative: PathBuf::new(),
        };
        return existing_entry(target);
    }

    let mut parent_path = root;
    for segment in &segments[..segments.len() - 1] {
        match openat(
            &parent_fd,
            segment.as_os_str(),
            OFlag::O_RDONLY | OFlag::O_DIRECTORY | OFlag::O_CLOEXEC | OFlag::O_NOFOLLOW,
            Mode::empty(),
        ) {
            Ok(next) => {
                parent_fd = next;
                parent_path.push(segment);
            }
            Err(nix::errno::Errno::ENOENT) => return Ok(ResolvedEntry::Missing),
            Err(error) => return Err(map_resolution_error(error, requested)),
        }
    }
    let name = segments.last().expect("workspace target segment exists");
    let directory = Arc::new(CapabilityDir::from_std_file(File::from(parent_fd)));
    let target = ResolvedTarget {
        path: canonical,
        directory: ResolvedDirectory {
            path: parent_path,
            capability: Some(directory),
        },
        relative: PathBuf::from(name),
    };
    existing_entry(target)
}

#[cfg(windows)]
pub(super) fn resolve_workspace_existing(
    workspace: &Path,
    requested: &RequestedPath,
) -> Result<ResolvedPath, PathError> {
    let root = workspace
        .canonicalize()
        .map_err(|error| PathError::new(PathErrorKind::WriteFailed, error.to_string()))?;
    let segments = workspace_segments(requested)?;
    let root_directory = Arc::new(
        CapabilityDir::open_ambient_dir(&root, ambient_authority())
            .map_err(|error| map_capability_resolution_error(error, requested))?,
    );
    let mut guards = vec![root_directory.clone()];
    let mut parent = root_directory;
    if segments.is_empty() {
        return Ok(ResolvedPath {
            canonical: root.clone(),
            target: root.clone(),
            access: root,
            anchored_access: Some(AnchoredAccess::Directory(parent)),
            anchored_target: None,
            _anchor_guards: Arc::new(guards),
        });
    }

    for segment in &segments[..segments.len() - 1] {
        reject_workspace_symlink(&parent, Path::new(segment), requested)?;
        let next = Arc::new(
            parent
                .open_dir(Path::new(segment))
                .map_err(|error| map_capability_resolution_error(error, requested))?,
        );
        guards.push(next.clone());
        parent = next;
    }
    let name = segments.last().expect("workspace target segment exists");
    reject_workspace_symlink(&parent, Path::new(name), requested)?;
    let metadata = parent
        .metadata(Path::new(name))
        .map_err(|error| map_capability_resolution_error(error, requested))?;
    let canonical = segments
        .iter()
        .fold(root, |path, segment| path.join(segment));
    let parent_directory = parent;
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
    let root = workspace
        .canonicalize()
        .map_err(|error| PathError::new(PathErrorKind::WriteFailed, error.to_string()))?;
    let segments = workspace_segments(requested)?;
    let (name, parents) = segments.split_last().ok_or_else(|| {
        PathError::new(
            PathErrorKind::InvalidPath,
            "workspace root cannot be created",
        )
    })?;
    let root_directory = Arc::new(
        CapabilityDir::open_ambient_dir(&root, ambient_authority())
            .map_err(|error| map_capability_resolution_error(error, requested))?,
    );
    let mut guards = vec![root_directory.clone()];
    let mut parent = root_directory;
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
    let canonical = segments
        .iter()
        .fold(root, |path, segment| path.join(segment));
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
    let root = workspace
        .canonicalize()
        .map_err(|error| PathError::new(PathErrorKind::WriteFailed, error.to_string()))?;
    let segments = workspace_segments(requested)?;
    let canonical = segments
        .iter()
        .fold(root.clone(), |path, segment| path.join(segment));
    let root_directory = Arc::new(
        CapabilityDir::open_ambient_dir(&root, ambient_authority())
            .map_err(|error| map_capability_resolution_error(error, requested))?,
    );
    let mut guards = vec![root_directory.clone()];
    if segments.is_empty() {
        let target = ResolvedTarget {
            path: root.clone(),
            directory: ResolvedDirectory {
                path: root,
                capability: Some(root_directory),
            },
            relative: PathBuf::new(),
            _anchor_guards: Arc::new(guards),
        };
        return existing_entry(target);
    }

    let mut parent = root_directory;
    let mut parent_path = root;
    for segment in &segments[..segments.len() - 1] {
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
    let name = segments.last().expect("workspace target segment exists");
    let target = ResolvedTarget {
        path: canonical,
        directory: ResolvedDirectory {
            path: parent_path,
            capability: Some(parent),
        },
        relative: PathBuf::from(name),
        _anchor_guards: Arc::new(guards),
    };
    existing_entry(target)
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

#[cfg(target_os = "linux")]
fn descriptor_path(fd: &OwnedFd) -> PathBuf {
    PathBuf::from("/proc/self/fd").join(fd.as_raw_fd().to_string())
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
