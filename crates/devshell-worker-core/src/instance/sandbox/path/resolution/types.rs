use std::ffi::OsString;
use std::fs::{self, File, Metadata};
use std::io;
#[cfg(unix)]
use std::os::unix::fs::{MetadataExt as _, PermissionsExt as _};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Duration;
use std::time::{SystemTime, UNIX_EPOCH};

use cap_std::ambient_authority;
use cap_std::fs::{Dir as CapabilityDir, OpenOptions as CapabilityOpenOptions};
#[cfg(unix)]
use cap_std::fs::{MetadataExt as _, Permissions as CapabilityPermissions};

#[derive(Clone, Debug)]
pub(super) enum AnchoredAccess {
    File(Arc<File>),
    Directory(Arc<CapabilityDir>),
    Relative {
        directory: Arc<CapabilityDir>,
        path: PathBuf,
    },
}

#[derive(Clone, Debug)]
pub(super) struct AnchoredTarget {
    pub(super) directory: Arc<CapabilityDir>,
    pub(super) path: PathBuf,
}

#[derive(Clone, Debug)]
pub struct ResolvedMetadata {
    is_file: bool,
    is_dir: bool,
    is_symlink: bool,
    len: u64,
    modified_at_seconds: i64,
    modified_at_millis: Option<u128>,
    #[cfg(unix)]
    mode: u32,
}

impl ResolvedMetadata {
    pub fn is_file(&self) -> bool {
        self.is_file
    }

    pub fn is_dir(&self) -> bool {
        self.is_dir
    }

    pub fn is_symlink(&self) -> bool {
        self.is_symlink
    }

    pub fn len(&self) -> u64 {
        self.len
    }

    #[cfg(unix)]
    pub fn mode(&self) -> u32 {
        self.mode
    }

    pub fn modified_at_seconds(&self) -> i64 {
        self.modified_at_seconds
    }

    pub fn modified_at_millis(&self) -> Option<u128> {
        self.modified_at_millis
    }

    pub(super) fn from_std(metadata: Metadata) -> Self {
        let file_type = metadata.file_type();
        let (modified_at_seconds, modified_at_millis) = system_time_values(metadata.modified());
        Self {
            is_file: metadata.is_file(),
            is_dir: metadata.is_dir(),
            is_symlink: file_type.is_symlink(),
            len: metadata.len(),
            modified_at_seconds,
            modified_at_millis,
            #[cfg(unix)]
            mode: metadata.mode(),
        }
    }

    pub(super) fn from_capability(metadata: cap_std::fs::Metadata) -> Self {
        let file_type = metadata.file_type();
        let (modified_at_seconds, modified_at_millis) =
            system_time_values(metadata.modified().map(|time| time.into_std()));
        Self {
            is_file: metadata.is_file(),
            is_dir: metadata.is_dir(),
            is_symlink: file_type.is_symlink(),
            len: metadata.len(),
            modified_at_seconds,
            modified_at_millis,
            #[cfg(unix)]
            mode: metadata.mode(),
        }
    }
}

#[derive(Clone, Debug)]
pub struct ResolvedDirectory {
    pub(super) path: PathBuf,
    pub(super) capability: Option<Arc<CapabilityDir>>,
}

impl ResolvedDirectory {
    pub fn open_authorized_absolute(path: &Path) -> io::Result<Self> {
        Ok(Self {
            path: path.to_path_buf(),
            capability: Some(Arc::new(CapabilityDir::open_ambient_dir(
                path,
                ambient_authority(),
            )?)),
        })
    }

    pub fn metadata(&self, relative: &Path, follow_symlinks: bool) -> io::Result<ResolvedMetadata> {
        if let Some(directory) = &self.capability {
            let metadata = if relative.as_os_str().is_empty() {
                directory.dir_metadata()?
            } else if follow_symlinks {
                directory.metadata(relative)?
            } else {
                directory.symlink_metadata(relative)?
            };
            return Ok(ResolvedMetadata::from_capability(metadata));
        }

        let path = self.path.join(relative);
        let metadata = if relative.as_os_str().is_empty() || follow_symlinks {
            fs::metadata(path)?
        } else {
            fs::symlink_metadata(path)?
        };
        Ok(ResolvedMetadata::from_std(metadata))
    }

    pub fn entries(&self) -> io::Result<Vec<OsString>> {
        if let Some(directory) = &self.capability {
            return directory
                .entries()?
                .map(|entry| entry.map(|entry| entry.file_name()))
                .collect();
        }

        fs::read_dir(&self.path)?
            .map(|entry| entry.map(|entry| entry.file_name()))
            .collect()
    }

    pub fn open_file(&self, relative: &Path) -> io::Result<File> {
        if let Some(directory) = &self.capability {
            return directory.open(relative).map(|file| file.into_std());
        }
        File::open(self.path.join(relative))
    }

    pub fn open_directory(&self, relative: &Path) -> io::Result<Self> {
        if let Some(directory) = &self.capability {
            let opened = if relative.as_os_str().is_empty() {
                directory.try_clone()?
            } else {
                directory.open_dir(relative)?
            };
            return Ok(Self {
                path: self.path.join(relative),
                capability: Some(Arc::new(opened)),
            });
        }

        let path = self.path.join(relative);
        if !path.is_dir() {
            return Err(io::Error::new(
                io::ErrorKind::NotADirectory,
                "path is not a directory",
            ));
        }
        Ok(Self {
            path,
            capability: None,
        })
    }

    pub fn create_dir(&self, relative: &Path) -> io::Result<()> {
        if let Some(directory) = &self.capability {
            return directory.create_dir(relative);
        }
        fs::create_dir(self.path.join(relative))
    }

    pub fn create_dir_all(&self, relative: &Path) -> io::Result<()> {
        if let Some(directory) = &self.capability {
            return directory.create_dir_all(relative);
        }
        fs::create_dir_all(self.path.join(relative))
    }

    pub fn create_file_new(&self, relative: &Path) -> io::Result<File> {
        if let Some(directory) = &self.capability {
            let mut options = CapabilityOpenOptions::new();
            options.write(true).create_new(true);
            return directory
                .open_with(relative, &options)
                .map(|file| file.into_std());
        }
        fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(self.path.join(relative))
    }

    pub fn remove_file(&self, relative: &Path) -> io::Result<()> {
        if let Some(directory) = &self.capability {
            return directory.remove_file(relative);
        }
        fs::remove_file(self.path.join(relative))
    }

    pub fn remove_dir_all(&self, relative: &Path) -> io::Result<()> {
        if let Some(directory) = &self.capability {
            return directory.remove_dir_all(relative);
        }
        fs::remove_dir_all(self.path.join(relative))
    }

    pub fn rename(&self, source: &Path, target_directory: &Self, target: &Path) -> io::Result<()> {
        if let (Some(source_directory), Some(target_capability)) =
            (&self.capability, &target_directory.capability)
        {
            return source_directory.rename(source, target_capability, target);
        }
        fs::rename(self.path.join(source), target_directory.path.join(target))
    }

    pub fn hard_link(
        &self,
        source: &Path,
        target_directory: &Self,
        target: &Path,
    ) -> io::Result<()> {
        if let (Some(source_directory), Some(target_capability)) =
            (&self.capability, &target_directory.capability)
        {
            return source_directory.hard_link(source, target_capability, target);
        }
        fs::hard_link(self.path.join(source), target_directory.path.join(target))
    }

    pub fn set_permissions(&self, relative: &Path, mode: u32) -> io::Result<()> {
        #[cfg(unix)]
        if let Some(directory) = &self.capability {
            return directory.set_permissions(
                relative,
                CapabilityPermissions::from_std(fs::Permissions::from_mode(mode)),
            );
        }

        #[cfg(unix)]
        {
            fs::set_permissions(self.path.join(relative), fs::Permissions::from_mode(mode))
        }
        #[cfg(not(unix))]
        {
            let _ = (relative, mode);
            Ok(())
        }
    }

    pub fn sync_all(&self) -> io::Result<()> {
        #[cfg(unix)]
        if let Some(directory) = &self.capability {
            use nix::fcntl::{OFlag, openat};
            use nix::sys::stat::Mode;

            let descriptor = openat(
                directory.as_ref(),
                Path::new("."),
                OFlag::O_RDONLY | OFlag::O_DIRECTORY | OFlag::O_CLOEXEC,
                Mode::empty(),
            )
            .map_err(io::Error::from)?;
            return File::from(descriptor).sync_all();
        }
        #[cfg(windows)]
        {
            return Ok(());
        }
        #[cfg(not(windows))]
        File::open(&self.path)?.sync_all()
    }

    pub fn set_modified_time(&self, relative: &Path, seconds: i64) -> io::Result<()> {
        #[cfg(windows)]
        if let Some(directory) = &self.capability {
            use cap_std::fs::{OpenOptions, OpenOptionsExt};
            use windows_sys::Win32::Storage::FileSystem::{
                FILE_FLAG_BACKUP_SEMANTICS, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
                FILE_WRITE_ATTRIBUTES,
            };

            let time = filetime::FileTime::from_unix_time(seconds, 0);
            let metadata = if relative.as_os_str().is_empty() {
                directory.dir_metadata()?
            } else {
                directory.metadata(relative)?
            };
            let mut options = OpenOptions::new();
            options
                .access_mode(FILE_WRITE_ATTRIBUTES)
                .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE);
            if metadata.is_dir() {
                options.custom_flags(FILE_FLAG_BACKUP_SEMANTICS);
            }
            let target = if relative.as_os_str().is_empty() {
                Path::new(".")
            } else {
                relative
            };
            let handle = directory.open_with(target, &options)?.into_std();
            return filetime::set_file_handle_times(&handle, None, Some(time));
        }
        #[cfg(unix)]
        if let Some(directory) = &self.capability {
            let timestamp = if seconds >= 0 {
                UNIX_EPOCH + Duration::from_secs(seconds as u64)
            } else {
                UNIX_EPOCH - Duration::from_secs(seconds.unsigned_abs())
            };
            let start = directory.try_clone()?.into_std_file();
            return cap_primitives::fs::set_times(
                &start,
                relative,
                None,
                Some(cap_primitives::fs::SystemTimeSpec::Absolute(
                    cap_primitives::time::SystemTime::from_std(timestamp),
                )),
            );
        }

        let time = filetime::FileTime::from_unix_time(seconds, 0);
        filetime::set_file_mtime(self.path.join(relative), time)
    }
}

#[derive(Clone, Debug)]
pub enum ResolvedEntry {
    Missing,
    Existing {
        target: ResolvedTarget,
        metadata: ResolvedMetadata,
    },
}

#[derive(Clone, Debug)]
pub struct ResolvedTarget {
    pub(super) path: PathBuf,
    pub(super) directory: ResolvedDirectory,
    pub(super) relative: PathBuf,
    #[cfg(windows)]
    pub(super) _anchor_guards: Arc<Vec<Arc<CapabilityDir>>>,
}

impl ResolvedTarget {
    pub fn path(&self) -> &Path {
        &self.path
    }

    pub fn is_anchored(&self) -> bool {
        #[cfg(unix)]
        {
            self.directory.capability.is_some()
        }
        #[cfg(not(unix))]
        {
            false
        }
    }

    pub fn metadata(&self, follow_symlinks: bool) -> io::Result<Option<ResolvedMetadata>> {
        match self.directory.metadata(&self.relative, follow_symlinks) {
            Ok(metadata) => Ok(Some(metadata)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
            Err(error) => Err(error),
        }
    }

    pub fn open_file(&self) -> io::Result<File> {
        self.directory.open_file(&self.relative)
    }

    pub fn open_directory(&self) -> io::Result<ResolvedDirectory> {
        self.directory.open_directory(&self.relative)
    }

    pub fn create_file_new(&self) -> io::Result<File> {
        self.directory.create_file_new(&self.relative)
    }

    pub fn create_dir(&self) -> io::Result<()> {
        self.directory.create_dir(&self.relative)
    }

    pub fn remove(&self) -> io::Result<()> {
        let Some(metadata) = self.metadata(false)? else {
            return Ok(());
        };
        if metadata.is_dir() && !metadata.is_symlink() {
            self.directory.remove_dir_all(&self.relative)
        } else {
            self.directory.remove_file(&self.relative)
        }
    }

    pub fn rename_to(&self, target: &Self) -> io::Result<()> {
        self.directory
            .rename(&self.relative, &target.directory, &target.relative)
    }

    pub fn hard_link_to(&self, target: &Self) -> io::Result<()> {
        self.directory
            .hard_link(&self.relative, &target.directory, &target.relative)
    }

    pub fn sibling(&self, name: &str) -> io::Result<Self> {
        let relative = self
            .relative
            .parent()
            .map(|parent| parent.join(name))
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "target has no parent"))?;
        let path = self
            .path
            .parent()
            .map(|parent| parent.join(name))
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "target has no parent"))?;
        Ok(Self {
            path,
            directory: self.directory.clone(),
            relative,
            #[cfg(windows)]
            _anchor_guards: self._anchor_guards.clone(),
        })
    }

    pub fn sync_parent(&self) -> io::Result<()> {
        self.directory.sync_all()
    }

    pub fn set_permissions(&self, mode: u32) -> io::Result<()> {
        self.directory.set_permissions(&self.relative, mode)
    }
}

fn system_time_values(time: io::Result<SystemTime>) -> (i64, Option<u128>) {
    let Ok(time) = time else {
        return (0, None);
    };
    match time.duration_since(UNIX_EPOCH) {
        Ok(duration) => (
            i64::try_from(duration.as_secs()).unwrap_or(i64::MAX),
            Some(duration.as_millis()),
        ),
        Err(error) => (
            -i64::try_from(error.duration().as_secs()).unwrap_or(i64::MAX),
            None,
        ),
    }
}

#[derive(Clone, Debug)]
pub struct ResolvedPath {
    pub canonical: PathBuf,
    pub(super) access: PathBuf,
    pub(super) target: PathBuf,
    pub(super) anchored_access: Option<AnchoredAccess>,
    pub(super) anchored_target: Option<AnchoredTarget>,
    #[cfg(windows)]
    pub(super) _anchor_guards: Arc<Vec<Arc<CapabilityDir>>>,
}

impl ResolvedPath {
    pub fn access_path(&self) -> &Path {
        &self.access
    }

    pub fn metadata(&self) -> io::Result<ResolvedMetadata> {
        if let Some(access) = &self.anchored_access {
            return match access {
                AnchoredAccess::File(file) => {
                    file.try_clone()?.metadata().map(ResolvedMetadata::from_std)
                }
                AnchoredAccess::Directory(directory) => directory
                    .dir_metadata()
                    .map(ResolvedMetadata::from_capability),
                AnchoredAccess::Relative { directory, path } => directory
                    .metadata(path)
                    .map(ResolvedMetadata::from_capability),
            };
        }
        fs::metadata(&self.access).map(ResolvedMetadata::from_std)
    }

    pub fn open_file(&self) -> io::Result<File> {
        if let Some(access) = &self.anchored_access {
            return match access {
                AnchoredAccess::File(_) => {
                    let target = self.anchored_target.as_ref().ok_or_else(|| {
                        io::Error::new(
                            io::ErrorKind::InvalidInput,
                            "anchored file has no parent capability",
                        )
                    })?;
                    target
                        .directory
                        .open(&target.path)
                        .map(|file| file.into_std())
                }
                AnchoredAccess::Directory(_) => Err(io::Error::new(
                    io::ErrorKind::IsADirectory,
                    "path is a directory",
                )),
                AnchoredAccess::Relative { directory, path } => {
                    directory.open(path).map(|file| file.into_std())
                }
            };
        }
        File::open(&self.access)
    }

    pub fn open_directory(&self) -> io::Result<ResolvedDirectory> {
        if let Some(access) = &self.anchored_access {
            return match access {
                AnchoredAccess::File(_) => Err(io::Error::new(
                    io::ErrorKind::NotADirectory,
                    "path is not a directory",
                )),
                AnchoredAccess::Directory(directory) => Ok(ResolvedDirectory {
                    path: self.canonical.clone(),
                    capability: Some(directory.clone()),
                }),
                AnchoredAccess::Relative { directory, path } => Ok(ResolvedDirectory {
                    path: self.canonical.clone(),
                    capability: Some(Arc::new(directory.open_dir(path)?)),
                }),
            };
        }
        if !self.access.is_dir() {
            return Err(io::Error::new(
                io::ErrorKind::NotADirectory,
                "path is not a directory",
            ));
        }
        Ok(ResolvedDirectory {
            path: self.access.clone(),
            capability: None,
        })
    }

    pub fn target(&self) -> io::Result<ResolvedTarget> {
        if let Some(target) = &self.anchored_target {
            return Ok(ResolvedTarget {
                path: self.canonical.clone(),
                directory: ResolvedDirectory {
                    path: self
                        .canonical
                        .parent()
                        .unwrap_or(self.canonical.as_path())
                        .to_path_buf(),
                    capability: Some(target.directory.clone()),
                },
                relative: target.path.clone(),
                #[cfg(windows)]
                _anchor_guards: self._anchor_guards.clone(),
            });
        }

        let parent = self
            .target
            .parent()
            .ok_or_else(|| io::Error::new(io::ErrorKind::InvalidInput, "target has no parent"))?;
        let name = self.target.file_name().ok_or_else(|| {
            io::Error::new(io::ErrorKind::InvalidInput, "target has no file name")
        })?;
        Ok(ResolvedTarget {
            path: self.canonical.clone(),
            directory: ResolvedDirectory {
                path: parent.to_path_buf(),
                capability: None,
            },
            relative: PathBuf::from(name),
            #[cfg(windows)]
            _anchor_guards: self._anchor_guards.clone(),
        })
    }

    #[cfg(any(unix, windows))]
    pub fn cloned_directory_file(&self) -> io::Result<Option<File>> {
        let Some(access) = &self.anchored_access else {
            return Ok(None);
        };
        match access {
            AnchoredAccess::Directory(directory) => {
                Ok(Some(directory.try_clone()?.into_std_file()))
            }
            AnchoredAccess::Relative { directory, path } => {
                Ok(Some(directory.open_dir(path)?.into_std_file()))
            }
            AnchoredAccess::File(_) => Ok(None),
        }
    }

    pub fn join(&self, relative: &Path) -> Self {
        let (anchored_access, anchored_target) = match &self.anchored_access {
            Some(AnchoredAccess::Directory(directory)) => (
                Some(AnchoredAccess::Relative {
                    directory: directory.clone(),
                    path: relative.to_path_buf(),
                }),
                Some(AnchoredTarget {
                    directory: directory.clone(),
                    path: relative.to_path_buf(),
                }),
            ),
            Some(AnchoredAccess::Relative { directory, path }) => {
                let joined = path.join(relative);
                (
                    Some(AnchoredAccess::Relative {
                        directory: directory.clone(),
                        path: joined.clone(),
                    }),
                    Some(AnchoredTarget {
                        directory: directory.clone(),
                        path: joined,
                    }),
                )
            }
            _ => (None, None),
        };

        Self {
            canonical: self.canonical.join(relative),
            access: self.access.join(relative),
            target: self.target.join(relative),
            anchored_access,
            anchored_target,
            #[cfg(windows)]
            _anchor_guards: self._anchor_guards.clone(),
        }
    }
}
