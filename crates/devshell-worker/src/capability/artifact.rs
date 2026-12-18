pub mod payload;
pub mod receive;
pub use receive::direct;
pub mod stream;

pub use devshell_worker_core::artifact::{
    bundle, result_path, storage, store, types, unix_time_millis,
};

/// Shared canonical BLAKE3 encoding for directory artifact manifest entries so
/// producer (`payload`) and receiver (`receive/store`) never drift.
pub(crate) fn update_manifest_entry_hash(
    hasher: &mut blake3::Hasher,
    is_file: bool,
    relative_path: &str,
    mode: u32,
    size: u64,
    modified_at_seconds: u64,
    content_blake3: Option<&str>,
) {
    hasher.update(&[if is_file { 1 } else { 0 }]);
    let path = relative_path.as_bytes();
    hasher.update(&(path.len() as u64).to_be_bytes());
    hasher.update(path);
    hasher.update(&mode.to_be_bytes());
    hasher.update(&size.to_be_bytes());
    hasher.update(&modified_at_seconds.to_be_bytes());
    match content_blake3 {
        Some(value) => {
            hasher.update(&(value.len() as u64).to_be_bytes());
            hasher.update(value.as_bytes());
        }
        None => {
            hasher.update(&0u64.to_be_bytes());
        }
    }
}
