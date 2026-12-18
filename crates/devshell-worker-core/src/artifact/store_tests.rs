use std::fs;
use std::time::Duration;

use super::{ArtifactPolicy, ArtifactStore, unix_time_millis};
use crate::artifact::storage;
use crate::artifact::types::ArtifactStream;

fn store(policy: ArtifactPolicy) -> (tempfile::TempDir, std::sync::Arc<ArtifactStore>) {
    let root = crate::testing::temp_dir();
    let store = ArtifactStore::with_policy(root.path().join("artifacts"), policy).unwrap();
    (root, store)
}

#[test]
fn quota_never_evicts_an_active_artifact_reference() {
    let (_root, store) = store(ArtifactPolicy {
        stream_limit_bytes: 8,
        instance_quota_bytes: 12,
        artifact_limit: 64,
        ttl: Duration::from_secs(60),
    });
    let mut first = store.begin(ArtifactStream::Stdout).unwrap();
    first.write_chunk(b"0123456789").unwrap();
    let first = store.persist(first).unwrap();
    assert_eq!(first.stored_bytes, 8);
    assert!(first.artifact_truncated);

    let mut second = store.begin(ArtifactStream::Stderr).unwrap();
    second.write_chunk(b"abcdefgh").unwrap();
    let error = store.persist(second).unwrap_err();
    assert_eq!(error.code, "artifact.quotaExceeded");
    assert!(store.data_path(&first.handle).is_file());
}

#[test]
fn artifact_count_limit_reclaims_expired_records_before_rejecting_new_artifacts() {
    let (_root, store) = store(ArtifactPolicy {
        stream_limit_bytes: 32,
        instance_quota_bytes: 1024,
        artifact_limit: 2,
        ttl: Duration::from_secs(60),
    });
    let mut first = store.begin(ArtifactStream::Stdout).unwrap();
    first.write_chunk(b"first").unwrap();
    let first = store.persist(first).unwrap();
    let mut second = store.begin(ArtifactStream::Stdout).unwrap();
    second.write_chunk(b"second").unwrap();
    store.persist(second).unwrap();

    let mut rejected = store.begin(ArtifactStream::Stdout).unwrap();
    rejected.write_chunk(b"third").unwrap();
    let error = store.persist(rejected).unwrap_err();
    assert_eq!(error.code, "artifact.quotaExceeded");
    assert!(error.message.contains("artifact-count"));

    let mut metadata = store.load_metadata(&first.handle).unwrap();
    metadata.expires_at_ms = 0;
    storage::write_json(
        &store.root,
        &store.metadata_path(&first.handle),
        "metadata-",
        &metadata,
    )
    .unwrap();
    let mut replacement = store.begin(ArtifactStream::Stdout).unwrap();
    replacement.write_chunk(b"replacement").unwrap();
    store.persist(replacement).unwrap();
    assert!(!store.data_path(&first.handle).exists());
}

#[test]
fn expired_reference_content_survives_while_payload_lease_keeps_content() {
    let (_root, store) = store(ArtifactPolicy {
        stream_limit_bytes: 32,
        instance_quota_bytes: 64,
        artifact_limit: 64,
        ttl: Duration::from_secs(60),
    });
    let mut draft = store.begin(ArtifactStream::Stdout).unwrap();
    draft.write_chunk(b"leased content").unwrap();
    let reference = store.persist(draft).unwrap();
    let lease = store
        .acquire_lease(&reference.handle, unix_time_millis() + 60_000)
        .unwrap();

    let mut metadata = store.load_metadata(&reference.handle).unwrap();
    metadata.expires_at_ms = 0;
    storage::write_json(
        &store.root,
        &store.metadata_path(&reference.handle),
        "metadata-",
        &metadata,
    )
    .unwrap();
    assert!(store.data_path(&reference.handle).is_file());

    store.release_lease(&lease.lease_id).unwrap();
    assert!(!store.data_path(&reference.handle).exists());
}

#[test]
fn expired_artifact_survives_until_its_last_lease_is_released() {
    let (_root, store) = store(ArtifactPolicy {
        stream_limit_bytes: 32,
        instance_quota_bytes: 64,
        artifact_limit: 64,
        ttl: Duration::from_secs(60),
    });
    let mut draft = store.begin(ArtifactStream::Stdout).unwrap();
    draft.write_chunk(b"shared lease").unwrap();
    let reference = store.persist(draft).unwrap();
    let first = store
        .acquire_lease(&reference.handle, unix_time_millis() + 60_000)
        .unwrap();
    let second = store
        .acquire_lease(&reference.handle, unix_time_millis() + 60_000)
        .unwrap();
    let mut metadata = store.load_metadata(&reference.handle).unwrap();
    metadata.expires_at_ms = 0;
    storage::write_json(
        &store.root,
        &store.metadata_path(&reference.handle),
        "metadata-",
        &metadata,
    )
    .unwrap();

    store.release_lease(&first.lease_id).unwrap();
    assert!(store.data_path(&reference.handle).is_file());
    store.release_lease(&second.lease_id).unwrap();
    assert!(!store.data_path(&reference.handle).exists());
}

#[test]
fn lease_release_does_not_run_unrelated_artifact_gc() {
    let (_root, store) = store(ArtifactPolicy {
        stream_limit_bytes: 32,
        instance_quota_bytes: 128,
        artifact_limit: 64,
        ttl: Duration::from_secs(60),
    });
    let mut expired = store.begin(ArtifactStream::Stdout).unwrap();
    expired.write_chunk(b"expired").unwrap();
    let expired = store.persist(expired).unwrap();
    let mut active = store.begin(ArtifactStream::Stdout).unwrap();
    active.write_chunk(b"active").unwrap();
    let active = store.persist(active).unwrap();
    let lease = store
        .acquire_lease(&active.handle, unix_time_millis() + 60_000)
        .unwrap();
    let mut metadata = store.load_metadata(&expired.handle).unwrap();
    metadata.expires_at_ms = 0;
    storage::write_json(
        &store.root,
        &store.metadata_path(&expired.handle),
        "metadata-",
        &metadata,
    )
    .unwrap();

    store.release_lease(&lease.lease_id).unwrap();
    assert!(store.data_path(&expired.handle).is_file());
}

#[test]
fn startup_defers_artifact_gc_until_quota_pressure() {
    let root = crate::testing::temp_dir();
    let artifacts = root.path().join("artifacts");
    let policy = ArtifactPolicy {
        stream_limit_bytes: 32,
        instance_quota_bytes: 8,
        artifact_limit: 64,
        ttl: Duration::from_secs(60),
    };
    let store = ArtifactStore::with_policy(artifacts.clone(), policy).unwrap();
    drop(store);

    let orphan = uuid::Uuid::new_v4().to_string();
    let orphan_path = artifacts.join(format!("{orphan}.bin"));
    let unknown_path = artifacts.join("manual.bin");
    fs::write(&orphan_path, b"orphan").unwrap();
    fs::write(&unknown_path, b"keep").unwrap();

    let store = ArtifactStore::with_policy(artifacts, policy).unwrap();
    assert!(orphan_path.is_file());
    assert!(unknown_path.is_file());

    let mut next = store.begin(ArtifactStream::Stdout).unwrap();
    next.write_chunk(b"next").unwrap();
    store.persist(next).unwrap();
    assert!(!orphan_path.exists());
    assert!(unknown_path.is_file());
}
