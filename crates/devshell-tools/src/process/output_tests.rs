use super::*;
use crate::ToolProgressEmitter;

#[test]
fn polling_defers_only_incomplete_utf8_until_the_next_boundary() {
    let root = tempfile::tempdir().unwrap();
    let artifacts = ArtifactStore::new(root.path().join("artifacts")).unwrap();
    let task = "utf8-poll";
    let poll = |data: &'static [u8], end: usize, state: &str, cursor| {
        let started = Instant::now();
        collect_with_reader(
            &artifacts,
            task,
            json!({
                "state": state, "latestSeq": 10, "shellGeneration": 1,
                "capture": {
                    "stdout": {"sourceBytes": end, "storedBytes": end, "truncated": false},
                    "stderr": {"sourceBytes": 0, "storedBytes": 0, "truncated": false},
                },
            }),
            cursor,
            64,
            started,
            Arc::new(BashProgress::new(started, ToolProgressEmitter::new(|_| {}))),
            |_, range| &data[range],
        )
        .unwrap()
    };
    for text in ["Aé", "A中", "A🚀"] {
        for cut in 2..text.len() {
            let first = poll(text.as_bytes(), cut, "running", TaskCursor::default());
            let cursor =
                TaskCursor::decode_for(first.cursor.as_deref().unwrap(), task).unwrap();
            assert_eq!((cursor.seq, cursor.stdout, first.stdout_bytes), (10, 1, 1));
            assert_eq!(first.stdout, "A");
            let repeat = poll(text.as_bytes(), cut, "running", cursor);
            assert_eq!(repeat.stdout, "");
            assert_eq!(repeat.cursor, first.cursor);
            let last = poll(text.as_bytes(), text.len(), "exited", cursor);
            assert_eq!(first.stdout + &last.stdout, text);
            assert_eq!(last.stdout_bytes, text.len() - 1);
            let invalid = poll(text.as_bytes(), cut, "exited", cursor);
            assert_eq!(invalid.stdout, "�");
            assert_eq!(invalid.stdout_bytes, cut - 1);
        }
    }
}

#[test]
fn polling_truncated_capture_counts_only_new_source_bytes() {
    let root = tempfile::tempdir().unwrap();
    let artifacts = ArtifactStore::new(root.path().join("artifacts")).unwrap();
    let task = "proc-1";
    let boundary = |seq, source_bytes| {
        json!({
            "state": "running", "latestSeq": seq, "shellGeneration": 1,
            "capture": {
                "stdout": {"sourceBytes": source_bytes, "storedBytes": 2, "truncated": true},
                "stderr": {"sourceBytes": 3, "storedBytes": 2, "truncated": true},
            },
        })
    };
    let open_reader = |channel, range: Range<usize>| {
        let retained = match channel {
            "stdout" => b"ab",
            "stderr" => b"xy",
            _ => panic!("unexpected channel: {channel}"),
        };
        &retained[range]
    };
    let poll = |descriptor, cursor| {
        let started = Instant::now();
        let progress = Arc::new(BashProgress::new(started, ToolProgressEmitter::new(|_| {})));
        collect_with_reader(
            &artifacts,
            task,
            descriptor,
            cursor,
            64,
            started,
            progress,
            open_reader,
        )
    };

    let first = poll(boundary(2, 3), TaskCursor::default()).unwrap();
    assert_eq!((first.stdout_bytes, first.stderr_bytes), (3, 3));
    assert!(first.stdout.starts_with("ab\n"));
    assert!(first.stderr.starts_with("xy\n"));
    assert!(first.stdout_truncated);
    assert!(first.stderr_truncated);
    for (artifact, prefix, path) in [
        (
            first.stdout_artifact.as_ref().unwrap(),
            b"ab",
            first.stdout_path.as_ref(),
        ),
        (
            first.stderr_artifact.as_ref().unwrap(),
            b"xy",
            first.stderr_path.as_ref(),
        ),
    ] {
        assert_eq!(artifact.source_bytes, 3);
        assert_eq!(artifact.stored_bytes, 2);
        assert!(artifact.artifact_truncated);
        assert_eq!(artifact.blake3, blake3::hash(prefix).to_hex().to_string());
        assert_eq!(path, Some(&tool_result_path(artifact)));
        let lease = artifacts
            .acquire_lease(&artifact.handle, artifact.expires_at_ms)
            .unwrap();
        assert_eq!(std::fs::read(&lease.data_path).unwrap(), prefix);
        artifacts.release_lease(&lease.lease_id).unwrap();
    }
    assert_eq!(
        first.artifact_warnings.as_deref().unwrap(),
        [
            "stdout artifact contains only the retained prefix: Process Host capture limit reached",
            "stderr artifact contains only the retained prefix: Process Host capture limit reached",
        ]
    );
    let cursor = TaskCursor::decode_for(first.cursor.as_deref().unwrap(), task).unwrap();
    let repeated = poll(boundary(2, 3), cursor).unwrap();
    assert_eq!((repeated.stdout_bytes, repeated.stderr_bytes), (0, 0));
    assert_eq!((cursor.seq, cursor.stdout, cursor.stderr), (2, 3, 3));
    assert_eq!(repeated.cursor, first.cursor);
    assert!(repeated.stdout.is_empty());
    assert!(repeated.stderr.is_empty());
    assert!(!repeated.stdout_truncated);
    assert!(!repeated.stderr_truncated);
    assert!(repeated.artifact_warnings.is_none());

    let next = poll(boundary(3, 4), cursor).unwrap();
    assert_eq!((next.stdout_bytes, next.stderr_bytes), (1, 0));
    assert!(next.stdout.is_empty());
    assert!(next.stdout_truncated);
    assert!(next.stdout_artifact.is_none());
    assert!(next.stdout_path.is_none());
    assert!(!next.stderr_truncated);
    assert_eq!(
        next.artifact_warnings.unwrap(),
        ["stdout artifact unavailable: Process Host capture limit reached",]
    );
    let cursor = TaskCursor::decode_for(next.cursor.as_deref().unwrap(), task).unwrap();
    assert_eq!((cursor.seq, cursor.stdout, cursor.stderr), (3, 4, 3));

    let error = poll(
        boundary(3, 4),
        TaskCursor {
            stdout: 5,
            ..cursor
        },
    )
    .unwrap_err();
    assert_eq!(error.code, "process.captureFailed");
}
