use std::path::Path;

use super::{ContextSnapshotStore, TextFile, TextMetadata};

fn text(revision: &str, line: String) -> TextFile {
    TextFile {
        bom: false,
        final_newline: false,
        line_ending: "\n",
        lines: vec![line],
        revision: revision.to_string(),
        total_bytes: 0,
    }
}

#[test]
fn streaming_metadata_and_selected_reads_honor_cancellation() {
    let directory = devshell_worker_core::testing::temp_dir();
    let path = directory.path().join("document.txt");
    std::fs::write(&path, "line one\nline two\n").unwrap();
    let cancellation = crate::ToolCancellation::default();
    cancellation.cancel();

    let metadata_error =
        TextMetadata::inspect_file(std::fs::File::open(&path).unwrap(), &cancellation)
            .unwrap_err();
    assert_eq!(metadata_error.code, "tool.cancelled");

    let selected_error = TextMetadata::read_selected_file(
        std::fs::File::open(&path).unwrap(),
        &[(1, 2)],
        1024,
        &cancellation,
    )
    .unwrap_err();
    assert_eq!(selected_error.code, "tool.cancelled");
}

#[test]
fn newer_sparse_observation_preserves_full_content_for_same_revision() {
    let mut store = ContextSnapshotStore::default();
    let path = Path::new("/workspace/known.txt");
    let text = text("revision-1", "known content".to_string());
    let metadata = TextMetadata {
        revision: text.revision.clone(),
        total_bytes: text.total_bytes,
        total_lines: 1,
    };
    store.remember_full("ctx", path, &text, [1], 1);
    store.remember_sparse("ctx", path, &metadata, [1], 2);
    let snapshot = store.latest_for_path("ctx", path).unwrap();
    assert!(matches!(snapshot.content, super::SnapshotContent::Full(_)));
    assert!(snapshot.seen_lines.contains(&1));
}

#[test]
fn context_snapshot_store_uses_ordinals_and_isolates_contexts() {
    let mut store = ContextSnapshotStore::default();
    let path = Path::new("/workspace/document.txt");
    let newer = text("newer", "newer content".to_string());
    let older = text("older", "older content".to_string());

    store.remember_full("ctx-a", path, &newer, [1], 2);
    store.remember_full("ctx-a", path, &older, [1], 1);
    store.remember_full("ctx-b", path, &older, [1], 3);

    assert_eq!(
        store.latest_for_path("ctx-a", path).unwrap().revision,
        "newer"
    );
    assert_eq!(
        store.latest_for_path("ctx-b", path).unwrap().revision,
        "older"
    );
}
