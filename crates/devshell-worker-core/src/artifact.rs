pub mod bundle;
pub mod store;

pub use crate::tool_contract::unix_time_millis;

pub mod types {
    use schemars::JsonSchema;
    use serde::{Deserialize, Serialize};

    #[derive(Clone, Copy, Debug, Deserialize, Eq, JsonSchema, PartialEq, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub enum ArtifactStream {
        Stdout,
        Stderr,
    }

    #[derive(Clone, Debug, JsonSchema, Serialize)]
    #[serde(rename_all = "camelCase")]
    pub struct ArtifactReference {
        pub handle: String,
        pub stream: ArtifactStream,
        pub source_bytes: usize,
        pub stored_bytes: usize,
        pub artifact_truncated: bool,
        pub blake3: String,
        pub expires_at_ms: u128,
    }
}

pub mod result_path {
    use crate::artifact::types::{ArtifactReference, ArtifactStream};
    use crate::tool_contract::ToolError;

    const TOOL_RESULT_PATH_PREFIX: &str = "/.devshell/tool-results/";

    #[derive(Clone, Debug)]
    pub struct ToolResultPath {
        pub handle: String,
        pub stream: ArtifactStream,
    }

    pub fn tool_result_path(reference: &ArtifactReference) -> String {
        format!(
            "{TOOL_RESULT_PATH_PREFIX}{}/{}",
            reference.handle,
            match reference.stream {
                ArtifactStream::Stdout => "stdout",
                ArtifactStream::Stderr => "stderr",
            }
        )
    }

    pub fn parse_tool_result_path(raw: &str) -> Result<Option<ToolResultPath>, ToolError> {
        let Some(rest) = raw.strip_prefix(TOOL_RESULT_PATH_PREFIX) else {
            return Ok(None);
        };
        let mut parts = rest.split('/');
        let Some(handle) = parts.next().filter(|value| !value.is_empty()) else {
            return Err(invalid_tool_result_path());
        };
        let stream = match parts.next() {
            Some("stdout") => ArtifactStream::Stdout,
            Some("stderr") => ArtifactStream::Stderr,
            _ => return Err(invalid_tool_result_path()),
        };
        if parts.next().is_some() {
            return Err(invalid_tool_result_path());
        }
        Ok(Some(ToolResultPath {
            handle: handle.to_string(),
            stream,
        }))
    }

    fn invalid_tool_result_path() -> ToolError {
        ToolError::new(
            "file.invalidPath",
            "tool result path must use /.devshell/tool-results/<id>/<stdout|stderr>",
        )
    }
}

pub mod storage {
    use std::fs;
    use std::io::{Read, Write};
    use std::path::{Path, PathBuf};

    use serde::{Serialize, de::DeserializeOwned};
    use tempfile::Builder;
    use uuid::Uuid;

    use crate::tool_contract::ToolError;

    pub fn clear_temp_files(path: &Path) -> Result<(), ToolError> {
        for entry in fs::read_dir(path).map_err(storage_error)? {
            let entry = entry.map_err(storage_error)?;
            if entry.file_type().map_err(storage_error)?.is_file() {
                fs::remove_file(entry.path()).map_err(storage_error)?;
            }
        }
        Ok(())
    }

    pub fn json_files(path: &Path) -> Result<Vec<PathBuf>, ToolError> {
        let mut files = Vec::new();
        for entry in fs::read_dir(path).map_err(storage_error)? {
            let path = entry.map_err(storage_error)?.path();
            if path.extension().and_then(|value| value.to_str()) == Some("json") {
                files.push(path);
            }
        }
        Ok(files)
    }

    pub fn bin_files(path: &Path) -> Result<Vec<(String, PathBuf)>, ToolError> {
        let mut files = Vec::new();
        for entry in fs::read_dir(path).map_err(storage_error)? {
            let entry = entry.map_err(storage_error)?;
            if !entry.file_type().map_err(storage_error)?.is_file() {
                continue;
            }
            let entry_path = entry.path();
            if entry_path.extension().and_then(|value| value.to_str()) != Some("bin") {
                continue;
            }
            let Some(stem) = entry_path.file_stem().and_then(|value| value.to_str()) else {
                continue;
            };
            files.push((stem.to_string(), entry_path));
        }
        Ok(files)
    }

    pub fn copy_and_hash<R: Read, W: Write>(
        reader: &mut R,
        writer: &mut W,
        max_bytes: Option<u64>,
        read_error_code: &str,
        mut check_cancel: impl FnMut() -> Result<(), ToolError>,
    ) -> Result<(u64, String), ToolError> {
        let mut hasher = blake3::Hasher::new();
        let mut total = 0u64;
        let mut buffer = [0u8; 64 * 1024];
        loop {
            check_cancel()?;
            let read = reader
                .read(&mut buffer)
                .map_err(|error| ToolError::new(read_error_code, error.to_string()))?;
            if read == 0 {
                break;
            }
            total = total.saturating_add(read as u64);
            if let Some(limit) = max_bytes
                && total > limit
            {
                return Err(ToolError::new(
                    "artifact.tooLarge",
                    format!("file exceeds maximum size of {limit} bytes"),
                ));
            }
            writer.write_all(&buffer[..read]).map_err(storage_error)?;
            hasher.update(&buffer[..read]);
        }
        Ok((total, hasher.finalize().to_hex().to_string()))
    }

    pub fn ensure_private_dir(path: &Path) -> Result<(), ToolError> {
        crate::instance::storage::ensure_dir(path, 0o700)
            .map_err(|error| ToolError::new("artifact.storageFailed", error))
    }

    pub fn remove_file_if_exists(path: &Path) -> Result<(), ToolError> {
        match fs::remove_file(path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(storage_error(error)),
        }
    }

    pub fn validate_uuid(value: &str, code: &str, message: &str) -> Result<(), ToolError> {
        let parsed = Uuid::parse_str(value).map_err(|_| ToolError::new(code, message))?;
        if parsed.to_string() != value {
            return Err(ToolError::new(code, message));
        }
        Ok(())
    }

    pub fn read_json<T: DeserializeOwned>(
        path: &Path,
        code: &str,
        unavailable: &str,
        invalid: &str,
        validate: impl FnOnce(&T) -> bool,
    ) -> Result<T, ToolError> {
        let bytes = fs::read(path).map_err(|_| ToolError::new(code, unavailable))?;
        let metadata = serde_json::from_slice(&bytes).map_err(|_| ToolError::new(code, invalid))?;
        if !validate(&metadata) {
            return Err(ToolError::new(code, invalid));
        }
        Ok(metadata)
    }

    pub fn write_json<T: Serialize>(
        root: &Path,
        target: &Path,
        prefix: &str,
        value: &T,
    ) -> Result<(), ToolError> {
        let mut temp = Builder::new()
            .prefix(prefix)
            .suffix(".tmp")
            .tempfile_in(root)
            .map_err(storage_error)?;
        serde_json::to_writer(&mut temp, value).map_err(storage_error)?;
        temp.flush().map_err(storage_error)?;
        temp.as_file().sync_all().map_err(storage_error)?;
        temp.persist(target)
            .map_err(|error| storage_error(error.error))?;
        Ok(())
    }

    fn storage_error(error: impl ToString) -> ToolError {
        ToolError::new("artifact.storageFailed", error.to_string())
    }
}
