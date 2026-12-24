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
        TextMetadata::inspect_file(std::fs::File::open(&path).unwrap(), &cancellation).unwrap_err();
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

#[test]
fn cr_only_line_counting_matches_text_file_across_inspect_selected_and_scan() {
    let directory = devshell_worker_core::testing::temp_dir();
    let cancellation = crate::ToolCancellation::default();
    let cases = [
        ("", 0usize, false),
        ("\u{FEFF}", 0, false),
        ("\r", 1, true),
        ("a\rb\rc", 3, false),
        ("a\rb\rc\r", 3, true),
        ("a\r\nb\r\n", 2, true),
        ("a\r\n\r", 2, true),
        ("\u{FEFF}first\rsecond\r\nthird", 3, false),
    ];

    for (idx, (content, expected_lines, expected_final_newline)) in cases.iter().enumerate() {
        let path = directory.path().join(format!("cr-{idx}.txt"));
        std::fs::write(&path, content.as_bytes()).unwrap();

        let text = TextFile::read_file(std::fs::File::open(&path).unwrap(), &cancellation).unwrap();
        let inspected =
            super::TextInspection::inspect_file(std::fs::File::open(&path).unwrap(), &cancellation)
                .unwrap();
        let mut scanned = Vec::new();
        let scan_info = super::scan_text_lines(
            std::fs::File::open(&path).unwrap(),
            &cancellation,
            |n, s| {
                scanned.push((n, s.to_string()));
                Ok(())
            },
        )
        .unwrap();
        let selected = TextMetadata::read_selected_file(
            std::fs::File::open(&path).unwrap(),
            &[(1, (*expected_lines).max(1))],
            1024,
            &cancellation,
        )
        .unwrap();

        assert_eq!(text.lines.len(), *expected_lines, "case {idx}");
        assert_eq!(
            inspected.metadata.total_lines,
            text.lines.len(),
            "case {idx}"
        );
        assert_eq!(inspected.metadata.revision, text.revision, "case {idx}");
        assert_eq!(
            inspected.format.final_newline, *expected_final_newline,
            "case {idx}"
        );
        assert_eq!(text.final_newline, *expected_final_newline, "case {idx}");
        assert_eq!(
            scan_info.metadata.total_lines,
            text.lines.len(),
            "case {idx}"
        );
        assert_eq!(
            selected.metadata.total_lines,
            text.lines.len(),
            "case {idx}"
        );
        assert_eq!(
            scanned.iter().map(|(_, s)| s.as_str()).collect::<Vec<_>>(),
            text.lines.iter().map(String::as_str).collect::<Vec<_>>(),
            "case {idx}"
        );
        assert_eq!(
            selected
                .lines
                .iter()
                .map(|(_, s)| s.as_str())
                .collect::<Vec<_>>(),
            text.lines.iter().map(String::as_str).collect::<Vec<_>>(),
            "case {idx}"
        );
    }
}

#[test]
fn oversized_single_line_is_streamed_in_inspect_and_bounded_in_scan_and_select() {
    let directory = devshell_worker_core::testing::temp_dir();
    let path = directory.path().join("huge-line.txt");
    let cancellation = crate::ToolCancellation::default();

    // Line 1 is small; line 2 exceeds MAX_SCANNED_LINE_BYTES (4 MiB).
    let oversized_len = super::MAX_SCANNED_LINE_BYTES + 128 * 1024;
    let mut content = Vec::with_capacity(oversized_len + 16);
    content.extend_from_slice(b"first-line\n");
    content.resize(content.len() + oversized_len, b'a');
    content.push(b'\n');
    std::fs::write(&path, &content).unwrap();

    // inspect_file streams in constant memory and succeeds.
    let meta = TextMetadata::inspect_file(std::fs::File::open(&path).unwrap(), &cancellation)
        .expect("inspect_file should stream oversized single lines safely");
    assert_eq!(meta.total_lines, 2);
    assert_eq!(meta.total_bytes, content.len());

    // read_selected_file for line 1 streams past oversized unselected line 2 without OOMing.
    let selected_first = TextMetadata::read_selected_file(
        std::fs::File::open(&path).unwrap(),
        &[(1, 1)],
        1024,
        &cancellation,
    )
    .expect("selecting small line 1 should succeed");
    assert_eq!(selected_first.lines, vec![(1, "first-line".to_string())]);
    assert_eq!(selected_first.metadata.total_lines, 2);

    // Selecting the oversized line fails fast with file.lineTooLarge without allocating the whole line.
    let err = TextMetadata::read_selected_file(
        std::fs::File::open(&path).unwrap(),
        &[(2, 2)],
        1024,
        &cancellation,
    )
    .unwrap_err();
    assert_eq!(err.code, "file.lineTooLarge");

    // scan_text_lines enforces MAX_SCANNED_LINE_BYTES cap.
    let scan_err = super::scan_text_lines(
        std::fs::File::open(&path).unwrap(),
        &cancellation,
        |_, _| Ok(()),
    )
    .unwrap_err();
    assert_eq!(scan_err.code, "file.lineTooLarge");
}
