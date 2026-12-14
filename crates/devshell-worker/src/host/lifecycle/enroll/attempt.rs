use std::fs;
use std::io::Write;
use std::path::PathBuf;

use ring::digest;
use serde::{Deserialize, Serialize};

use crate::instance::InstanceLock;
use crate::instance::storage::{ensure_dir, ensure_file_mode};

use super::EnrollmentResponse;

#[derive(Deserialize, Serialize)]
struct Record {
    id: String,
    response: Option<EnrollmentResponse>,
}

/// Local identity of an enrollment operation, persisted before sending it.
pub(super) struct Attempt {
    path: PathBuf,
    record: Record,
    _lock: InstanceLock,
}

impl Attempt {
    pub(super) fn open(
        controller: &str,
        invite: &str,
        instance: Option<&str>,
    ) -> Result<Self, String> {
        let key = serde_json::to_vec(&(controller, invite, instance)).map_err(|e| e.to_string())?;
        let name = digest::digest(&digest::SHA256, &key)
            .as_ref()
            .iter()
            .map(|byte| format!("{byte:02x}"))
            .collect::<String>();
        let dir = crate::host::home::devshell_home()?.join(".enrollment");
        ensure_dir(&dir, 0o700)?;
        let lock_path = dir.join(format!("{name}.lock"));
        let lock = InstanceLock::acquire_path(&lock_path, false)?
            .ok_or_else(|| "failed to lock enrollment attempt".to_string())?;
        let path = dir.join(format!("{name}.json"));
        let record = match fs::read(&path) {
            Ok(bytes) => serde_json::from_slice(&bytes)
                .map_err(|e| format!("invalid enrollment attempt: {e}"))?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => new_record()?,
            Err(e) => return Err(format!("failed to read enrollment attempt: {e}")),
        };
        let attempt = Self {
            path,
            record,
            _lock: lock,
        };
        attempt.save()?;
        Ok(attempt)
    }

    pub(super) fn id(&self) -> &str {
        &self.record.id
    }

    pub(super) fn response(&self) -> Option<&EnrollmentResponse> {
        self.record.response.as_ref()
    }

    /// Renew only after authoritative retirement of the old allocation and
    /// confirmation that no local identity remains. Keep the Attempt lock.
    pub(super) fn renew(&mut self) -> Result<(), String> {
        self.record = new_record()?;
        self.save()
    }

    pub(super) fn remember(&mut self, response: &EnrollmentResponse) -> Result<(), String> {
        self.record.response = Some(response.clone());
        self.save()
    }

    pub(super) fn clear(&self) -> Result<(), String> {
        match fs::remove_file(&self.path) {
            Ok(()) => self.sync_parent(),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("failed to clear enrollment attempt: {e}")),
        }
    }

    fn save(&self) -> Result<(), String> {
        let parent = self
            .path
            .parent()
            .ok_or("enrollment attempt has no parent")?;
        let mut file = tempfile::NamedTempFile::new_in(parent).map_err(|e| e.to_string())?;
        ensure_file_mode(file.path(), 0o600)?;
        file.write_all(&serde_json::to_vec(&self.record).map_err(|e| e.to_string())?)
            .and_then(|_| file.as_file().sync_all())
            .map_err(|e| e.to_string())?;
        file.persist(&self.path).map_err(|e| e.to_string())?;
        self.sync_parent()
    }

    fn sync_parent(&self) -> Result<(), String> {
        #[cfg(unix)]
        fs::File::open(
            self.path
                .parent()
                .ok_or("enrollment attempt has no parent")?,
        )
        .and_then(|dir| dir.sync_all())
        .map_err(|e| e.to_string())?;
        Ok(())
    }
}

fn new_record() -> Result<Record, String> {
    let mut secret = [0u8; 32];
    getrandom::fill(&mut secret).map_err(|e| e.to_string())?;
    let id = secret.iter().map(|byte| format!("{byte:02x}")).collect();
    Ok(Record { id, response: None })
}
