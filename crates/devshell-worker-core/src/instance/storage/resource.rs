use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug)]
pub enum ExtensionResourceError {
    Invalid(String),
    Storage(String),
}

pub struct ExtensionResourceStore {
    home_root: PathBuf,
    instance_root: PathBuf,
}

impl ExtensionResourceStore {
        pub fn new(instance_root: PathBuf) -> Self {
        let home_root = instance_root
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| instance_root.clone());
        Self {
            home_root,
            instance_root,
        }
    }

    pub fn with_home_root(instance_root: PathBuf, home_root: PathBuf) -> Self {
        Self {
            home_root,
            instance_root,
        }
    }

    pub fn prepare(
        &self,
        extension_id: &str,
        collection: &str,
    ) -> Result<PathBuf, ExtensionResourceError> {
        validate_namespace(extension_id, "extensionId")?;
        validate_namespace(collection, "collection")?;

        if extension_id == "skill" && collection == "skills" {
            ensure_plain_directory(&self.home_root)?;
            let path = self.home_root.join("skills");
            ensure_plain_directory(&path)?;
            return Ok(path);
        }

        ensure_plain_directory(&self.instance_root)?;
        let mut path = self.instance_root.clone();
        for component in ["extensions", extension_id, "resources", collection] {
            path.push(component);
            ensure_plain_directory(&path)?;
        }
        Ok(path)
    }
}

fn validate_namespace(value: &str, label: &str) -> Result<(), ExtensionResourceError> {
    let mut chars = value.chars();
    let first = chars.next();
    if !matches!(first, Some(character) if character.is_ascii_lowercase())
        || chars.any(|character| {
            !(character.is_ascii_lowercase() || character.is_ascii_digit() || character == '-')
        })
    {
        return Err(ExtensionResourceError::Invalid(format!(
            "{label} must match [a-z][a-z0-9-]*"
        )));
    }
    Ok(())
}

fn ensure_plain_directory(path: &Path) -> Result<(), ExtensionResourceError> {
    match fs::symlink_metadata(path) {
        Ok(metadata) => {
            if metadata.file_type().is_symlink() || !metadata.is_dir() {
                return Err(ExtensionResourceError::Storage(format!(
                    "resource path is not a plain directory: {}",
                    path.display()
                )));
            }
        }
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {
            match fs::create_dir(path) {
                Ok(()) => {}
                Err(error) if error.kind() == std::io::ErrorKind::AlreadyExists => {
                    return ensure_plain_directory(path);
                }
                Err(error) => {
                    return Err(ExtensionResourceError::Storage(format!(
                        "failed to create resource directory {}: {error}",
                        path.display()
                    )));
                }
            }
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                fs::set_permissions(path, fs::Permissions::from_mode(0o700)).map_err(|error| {
                    ExtensionResourceError::Storage(format!(
                        "failed to set resource directory permissions {}: {error}",
                        path.display()
                    ))
                })?;
            }
        }
        Err(error) => {
            return Err(ExtensionResourceError::Storage(format!(
                "failed to inspect resource directory {}: {error}",
                path.display()
            )));
        }
    }
    Ok(())
}

#[cfg(all(test, unix))]
#[path = "resource_tests.rs"]
mod tests;
