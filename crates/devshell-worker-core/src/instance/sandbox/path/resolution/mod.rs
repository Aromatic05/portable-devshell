mod platform;
mod types;
#[cfg(test)]
mod tests;

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
#[cfg(windows)]
use std::sync::Arc;

use cap_std::ambient_authority;
use cap_std::fs::Dir as CapabilityDir;

use super::{PathError, PathErrorKind};
use crate::instance::sandbox::path::{PathNamespace, RequestedPath};

pub use types::{
    ResolvedDirectory, ResolvedEntry, ResolvedMetadata, ResolvedPath, ResolvedTarget,
};
#[cfg(any(unix, windows))]
use platform::{
    resolve_workspace_create, resolve_workspace_entry, resolve_workspace_existing,
    workspace_segments,
};

pub fn resolve_existing_target(
    workspace: &Path,
    requested: &RequestedPath,
) -> Result<ResolvedPath, PathError> {
    if requested.namespace == PathNamespace::Workspace {
        #[cfg(any(unix, windows))]
        {
            return resolve_workspace_existing(workspace, requested);
        }
    }

    let candidate = requested.path(workspace);
    let canonical = candidate.canonicalize().map_err(|error| {
        let code = if error.kind() == io::ErrorKind::NotFound {
            PathErrorKind::NotFound
        } else {
            PathErrorKind::WriteFailed
        };
        PathError::new(
            code,
            format!("failed to resolve {}: {error}", candidate.display()),
        )
    })?;
    require_workspace_containment(workspace, requested.namespace, &canonical)?;
    Ok(plain(canonical))
}

pub fn resolve_entry(
    workspace: &Path,
    requested: &RequestedPath,
) -> Result<ResolvedEntry, PathError> {
    if requested.namespace == PathNamespace::Workspace {
        #[cfg(any(unix, windows))]
        {
            return resolve_workspace_entry(workspace, requested);
        }
    }

    let candidate = requested.path(workspace);
    let metadata = match fs::symlink_metadata(&candidate) {
        Ok(metadata) => ResolvedMetadata::from_std(metadata),
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(ResolvedEntry::Missing),
        Err(error) => return Err(PathError::new(PathErrorKind::ReadFailed, error.to_string())),
    };
    let target = if candidate.file_name().is_none() {
        ResolvedTarget {
            path: candidate.clone(),
            directory: ResolvedDirectory {
                path: candidate,
                capability: None,
            },
            relative: PathBuf::new(),
            #[cfg(windows)]
            _anchor_guards: Arc::new(Vec::new()),
        }
    } else {
        let parent = candidate
            .parent()
            .ok_or_else(|| PathError::new(PathErrorKind::InvalidPath, "path has no parent"))?
            .to_path_buf();
        let name = candidate
            .file_name()
            .ok_or_else(|| PathError::new(PathErrorKind::InvalidPath, "path has no file name"))?
            .to_owned();
        ResolvedTarget {
            path: candidate,
            directory: ResolvedDirectory {
                path: parent,
                capability: None,
            },
            relative: PathBuf::from(name),
            #[cfg(windows)]
            _anchor_guards: Arc::new(Vec::new()),
        }
    };
    Ok(ResolvedEntry::Existing { target, metadata })
}

pub(super) fn existing_entry(target: ResolvedTarget) -> Result<ResolvedEntry, PathError> {
    let metadata = match target
        .metadata(false)
        .map_err(|error| PathError::new(PathErrorKind::ReadFailed, error.to_string()))?
    {
        Some(metadata) => metadata,
        None => return Ok(ResolvedEntry::Missing),
    };
    Ok(ResolvedEntry::Existing { target, metadata })
}

pub fn resolve_create_target(
    workspace: &Path,
    requested: &RequestedPath,
) -> Result<ResolvedPath, PathError> {
    let candidate = requested.path(workspace);
    if candidate.exists() || candidate.symlink_metadata().is_ok() {
        return resolve_existing_target(workspace, requested);
    }

    if requested.namespace == PathNamespace::Workspace {
        #[cfg(any(unix, windows))]
        {
            return resolve_workspace_create(workspace, requested);
        }
    }

    let mut ancestor = candidate.as_path();
    let mut tail = Vec::new();
    while ancestor.symlink_metadata().is_err() {
        let name = ancestor.file_name().ok_or_else(|| {
            PathError::new(PathErrorKind::InvalidPath, "path has no existing parent")
        })?;
        tail.push(name.to_owned());
        ancestor = ancestor.parent().ok_or_else(|| {
            PathError::new(PathErrorKind::InvalidPath, "path has no existing parent")
        })?;
    }
    let canonical_ancestor = ancestor
        .canonicalize()
        .map_err(|error| PathError::new(PathErrorKind::WriteFailed, error.to_string()))?;
    require_workspace_containment(workspace, requested.namespace, &canonical_ancestor)?;
    let canonical = tail
        .iter()
        .rev()
        .fold(canonical_ancestor, |path, segment| path.join(segment));
    Ok(plain(canonical))
}

pub fn resolve_create_candidate(
    workspace: &Path,
    requested: &RequestedPath,
) -> Result<PathBuf, PathError> {
    match resolve_create_target(workspace, requested) {
        Ok(resolved) => Ok(resolved.canonical),
        #[cfg(any(unix, windows))]
        Err(error)
            if requested.namespace == PathNamespace::Workspace
                && error.kind == PathErrorKind::NotFound =>
        {
            let root = workspace
                .canonicalize()
                .map_err(|error| PathError::new(PathErrorKind::WriteFailed, error.to_string()))?;
            let segments = workspace_segments(requested)?;
            if segments.is_empty() {
                return Err(PathError::new(
                    PathErrorKind::InvalidPath,
                    "workspace root cannot be created",
                ));
            }
            Ok(segments
                .iter()
                .fold(root, |path, segment| path.join(segment)))
        }
        Err(error) => Err(error),
    }
}

pub fn create_parent_directories(
    workspace: &Path,
    requested: &RequestedPath,
) -> Result<(), PathError> {
    let candidate = resolve_create_candidate(workspace, requested)?;
    let parent = candidate.parent().ok_or_else(|| {
        PathError::new(PathErrorKind::InvalidPath, "target has no parent directory")
    })?;

    if requested.namespace != PathNamespace::Workspace {
        return fs::create_dir_all(parent)
            .map_err(|error| PathError::new(PathErrorKind::WriteFailed, error.to_string()));
    }
    let root = workspace
        .canonicalize()
        .map_err(|error| PathError::new(PathErrorKind::WriteFailed, error.to_string()))?;
    let relative_parent = parent.strip_prefix(&root).map_err(|_| {
        PathError::new(
            PathErrorKind::PathEscapesWorkspace,
            format!("path escapes workspace: {}", parent.display()),
        )
    })?;
    let directory = CapabilityDir::open_ambient_dir(&root, ambient_authority())
        .map_err(|error| PathError::new(PathErrorKind::WriteFailed, error.to_string()))?;
    directory.create_dir_all(relative_parent).map_err(|error| {
        PathError::new(
            PathErrorKind::WriteFailed,
            format!(
                "failed to create parent directory for {}: {error}",
                requested.raw
            ),
        )
    })
}

fn plain(canonical: PathBuf) -> ResolvedPath {
    ResolvedPath {
        access: canonical.clone(),
        target: canonical.clone(),
        canonical,
        anchored_access: None,
        anchored_target: None,
        #[cfg(windows)]
        _anchor_guards: Arc::new(Vec::new()),
    }
}

fn require_workspace_containment(
    workspace: &Path,
    namespace: PathNamespace,
    target: &Path,
) -> Result<(), PathError> {
    if namespace != PathNamespace::Workspace {
        return Ok(());
    }
    let root = workspace
        .canonicalize()
        .map_err(|error| PathError::new(PathErrorKind::WriteFailed, error.to_string()))?;
    if target.strip_prefix(&root).is_err() {
        return Err(PathError::new(
            PathErrorKind::PathEscapesWorkspace,
            format!("path escapes workspace: {}", target.display()),
        ));
    }
    Ok(())
}
