use std::fs;

use crate::ToolCancellation;

use super::{PatchApplication, parse};
use crate::ToolError;
use crate::file::edit::patch::stream::StreamingPatchPlan;

fn apply(base: &str, source: &str) -> Result<PatchApplication, ToolError> {
    super::apply(base, &parse(&source.split('\n').collect::<Vec<_>>(), true)?)
}

fn plan_streaming(
    file: fs::File,
    source: &str,
    cancellation: &ToolCancellation,
) -> Result<StreamingPatchPlan, ToolError> {
    super::stream::plan_streaming(
        file,
        &parse(&source.split('\n').collect::<Vec<_>>(), true)?,
        cancellation,
    )
}

#[test]
fn canonical_hunks_match_in_both_snapshot_paths() {
    let cases = [
        (
            "same\nBOF\nsame\n",
            "@@ BOF\n-same\n+updated",
            "same\nBOF\nupdated\n",
        ),
        (
            "same\nEOF\nsame\n",
            "@@ EOF\n-same\n+updated",
            "same\nEOF\nupdated\n",
        ),
        ("old\n", "-old\n+new", "new\n"),
        ("old\n", "@@\n+tail", "old\ntail\n"),
        ("old\n", "@@\n+head\n*** Beginning of File", "head\nold\n"),
        (
            "same\nmiddle\nsame\n",
            "@@\n-same\n+tail\n*** End of File\n\n",
            "same\nmiddle\ntail\n",
        ),
        (
            "same\nmiddle\nsame\n",
            "@@\n-same\n+head\n*** Beginning of File",
            "head\nmiddle\nsame\n",
        ),
    ];
    let directory = devshell_worker_core::testing::temp_dir();
    let path = directory.path().join("document.txt");
    let cancellation = ToolCancellation::default();
    for (base, source, expected) in cases {
        let patch = parse(&source.split('\n').collect::<Vec<_>>(), false).unwrap();
        let full = super::apply(base, &patch).unwrap();
        assert_eq!(full.normalized, expected, "{source}");
        fs::write(&path, base).unwrap();
        let plan = super::stream::plan_streaming(
            fs::File::open(&path).unwrap(),
            &patch,
            &cancellation,
        )
        .unwrap();
        let mut output = Vec::new();
        plan.write(fs::File::open(&path).unwrap(), &mut output, &cancellation)
            .unwrap();
        assert_eq!(String::from_utf8(output).unwrap(), expected, "{source}");
        assert_eq!(
            plan.unanchored_required_lines, full.unanchored_required_lines,
            "{source}"
        );
    }
}

#[test]
fn canonical_nonoverlapping_hunks_preserve_content_and_exact_coverage() {
    use std::collections::BTreeSet;

    // Finite model: unique 4-line source, every pair of distinct nonoverlapping
    // single-line edits or boundary insertions, both input orders, all 16
    // original coverage sets. The oracle constructs output from the source
    // in forward order, independently of the production splice/remap code.
    let source = ["a", "b", "c", "d"];
    let base = source.join("\n") + "\n";
    let mut edits = vec![(0, 0, 1), (0, 0, 2), (4, 0, 1), (4, 0, 2)];
    for pos in 0..source.len() {
        for new_len in 0..=2 {
            edits.push((pos, 1, new_len));
        }
    }
    let directory = devshell_worker_core::testing::temp_dir();
    let path = directory.path().join("document.txt");
    fs::write(&path, &base).unwrap();
    let cancellation = ToolCancellation::default();

    for &(p1, old1, new1) in &edits {
        for &(p2, old2, new2) in &edits {
            if p1 == p2 || (p1 < p2 && p1 + old1 > p2) || (p2 < p1 && p2 + old2 > p1) {
                continue;
            }
            let input = [(p1, old1, new1, "x"), (p2, old2, new2, "y")];
            let mut patch_lines = Vec::new();
            let mut unanchored_required = BTreeSet::new();
            for (pos, old_len, new_len, label) in input {
                patch_lines.push("@@".to_string());
                if old_len == 1 {
                    patch_lines.push(format!("-{}", source[pos]));
                } else {
                    unanchored_required.insert(if pos == 0 { 1 } else { source.len() });
                }
                for n in 0..new_len {
                    patch_lines.push(format!("+{label}{n}"));
                }
                if old_len == 0 && pos == 0 {
                    patch_lines.push("*** Beginning of File".to_string());
                }
            }
            let patch = parse(
                &patch_lines.iter().map(String::as_str).collect::<Vec<_>>(),
                false,
            )
            .unwrap();
            let full = super::apply(&base, &patch).unwrap();
            let plan = super::stream::plan_streaming(
                fs::File::open(&path).unwrap(),
                &patch,
                &cancellation,
            )
            .unwrap();
            let mut output = Vec::new();
            plan.write(fs::File::open(&path).unwrap(), &mut output, &cancellation)
                .unwrap();

            // Each output row carries its original source line (if any).
            let mut rows = Vec::new();
            let mut pos = 0;
            while pos <= source.len() {
                if let Some(&(_, old_len, new_len, label)) =
                    input.iter().find(|edit| edit.0 == pos)
                {
                    for n in 0..new_len {
                        rows.push((format!("{label}{n}"), None));
                    }
                    if old_len > 0 {
                        pos += old_len;
                        continue;
                    }
                }
                if pos < source.len() {
                    rows.push((source[pos].to_string(), Some(pos + 1)));
                }
                pos += 1;
            }
            let expected = rows
                .iter()
                .map(|(line, _)| line.as_str())
                .collect::<Vec<_>>()
                .join("\n")
                + "\n";
            assert_eq!(full.normalized, expected, "{patch_lines:?}");
            assert_eq!(
                String::from_utf8(output).unwrap(),
                expected,
                "{patch_lines:?}"
            );
            assert_eq!(full.unanchored_required_lines, unanchored_required);
            assert_eq!(plan.unanchored_required_lines, unanchored_required);
            let generated = rows
                .iter()
                .enumerate()
                .filter_map(|(i, (_, original))| original.is_none().then_some(i + 1))
                .collect::<BTreeSet<_>>();
            assert_eq!(full.resulting_known_lines, generated);
            assert_eq!(plan.resulting_known_lines, generated);
            for mask in 0..16 {
                let seen = (1..=source.len())
                    .filter(|i| mask & (1 << (i - 1)) != 0)
                    .collect::<BTreeSet<_>>();
                if !unanchored_required.is_subset(&seen) {
                    continue;
                }
                let expected_seen = rows
                    .iter()
                    .enumerate()
                    .filter_map(|(i, (_, original))| {
                        original
                            .is_none_or(|line| seen.contains(&line))
                            .then_some(i + 1)
                    })
                    .collect::<BTreeSet<_>>();
                assert_eq!(
                    full.remap_seen_lines(&seen),
                    expected_seen,
                    "{patch_lines:?} {seen:?}"
                );
                assert_eq!(
                    plan.remap_seen_lines(&seen),
                    expected_seen,
                    "{patch_lines:?} {seen:?}"
                );
            }
        }
    }
}

#[test]
fn canonical_anchor_and_boundary_errors_agree_in_both_snapshot_paths() {
    let directory = devshell_worker_core::testing::temp_dir();
    let path = directory.path().join("document.txt");
    let cancellation = ToolCancellation::default();
    for (base, source, code) in [
        (
            "anchor\nsame\nanchor\nsame\n",
            "@@ anchor\n-same\n+new",
            "file.patchAmbiguous",
        ),
        (
            "anchor\nsame\nsame\n",
            "@@ anchor\n-same\n+new",
            "file.patchAmbiguous",
        ),
        (
            "same\nanchor\n",
            "@@ anchor\n-same\n+new",
            "file.patchNotFound",
        ),
        (
            "one\ntwo\n",
            "@@\n-one\n+new\n*** End of File",
            "file.patchNotFound",
        ),
        (
            "one\ntwo\n",
            "@@\n-two\n+new\n*** Beginning of File",
            "file.patchNotFound",
        ),
    ] {
        let patch = parse(&source.split('\n').collect::<Vec<_>>(), false).unwrap();
        assert_eq!(
            super::apply(base, &patch).unwrap_err().code,
            code,
            "{source}"
        );
        fs::write(&path, base).unwrap();
        assert_eq!(
            super::stream::plan_streaming(
                fs::File::open(&path).unwrap(),
                &patch,
                &cancellation
            )
            .unwrap_err()
            .code,
            code,
            "{source}"
        );
    }
}

#[test]
fn applies_multiple_hunks_against_original_coordinates() {
    let result = apply(
        "one\ntwo\nthree\nfour\n",
        "@@\n one\n-two\n+second\n@@\n three\n-four\n+fourth",
    )
    .unwrap();
    assert_eq!(result.normalized, "one\nsecond\nthree\nfourth\n");
}

#[test]
fn rejects_ambiguous_context() {
    let error = apply("same\nsame\n", "@@\n-same\n+changed").unwrap_err();
    assert_eq!(error.code, "file.patchAmbiguous");
}

#[test]
fn supports_boundary_insertions() {
    assert_eq!(
        apply("middle\n", "@@ BOF\n+head\n@@ EOF\n+tail")
            .unwrap()
            .normalized,
        "head\nmiddle\ntail\n"
    );
}

#[test]
fn rejects_insertion_and_replacement_at_the_same_source_position() {
    for patch in [
        "@@ BOF\n+inserted\n@@\n-original\n+replacement",
        "@@\n-original\n+replacement\n@@ BOF\n+inserted",
    ] {
        let error = apply("original\n", patch).unwrap_err();
        assert_eq!(error.code, "file.patchOverlap");
    }
}

#[test]
fn streaming_patch_matches_materialized_patch() {
    let base = "one\ntwo\nthree\nfour\n";
    let patch = "@@\n one\n-two\n+second\n@@\n three\n-four\n+fourth";
    let directory = devshell_worker_core::testing::temp_dir();
    let path = directory.path().join("document.txt");
    fs::write(&path, base).unwrap();
    let cancellation = ToolCancellation::default();
    let plan = plan_streaming(fs::File::open(&path).unwrap(), patch, &cancellation).unwrap();
    let mut output = Vec::new();
    let metadata = plan
        .write(fs::File::open(&path).unwrap(), &mut output, &cancellation)
        .unwrap();

    let expected = apply(base, patch).unwrap().normalized;
    assert_eq!(String::from_utf8(output.clone()).unwrap(), expected);
    assert_eq!(
        metadata.revision,
        blake3::hash(&output).to_hex().to_string()
    );
    assert_eq!(metadata.total_lines, 4);
}

#[test]
fn streaming_patch_preserves_bom_crlf_and_final_newline() {
    let directory = devshell_worker_core::testing::temp_dir();
    let path = directory.path().join("document.txt");
    fs::write(&path, b"\xef\xbb\xbfone\r\ntwo\r\n").unwrap();
    let cancellation = ToolCancellation::default();
    let plan = plan_streaming(
        fs::File::open(&path).unwrap(),
        "@@\n one\n-two\n+second",
        &cancellation,
    )
    .unwrap();
    let mut output = Vec::new();
    plan.write(fs::File::open(&path).unwrap(), &mut output, &cancellation)
        .unwrap();

    assert_eq!(output, b"\xef\xbb\xbfone\r\nsecond\r\n");
}

#[test]
fn anchor_mismatch_diagnostics_report_anchor_line_in_both_paths() {
    let base = "alpha\nbeta\ngamma\n";
    let source = "@@ beta\n-beta\n+BETA";
    let patch = parse(&source.split('\n').collect::<Vec<_>>(), false).unwrap();
    let directory = devshell_worker_core::testing::temp_dir();
    let path = directory.path().join("document.txt");
    fs::write(&path, base).unwrap();
    let cancellation = ToolCancellation::default();

    for error in [
        super::apply(base, &patch).unwrap_err(),
        super::stream::plan_streaming(fs::File::open(&path).unwrap(), &patch, &cancellation)
            .unwrap_err(),
    ] {
        assert_eq!(error.code, "file.patchNotFound");
        assert!(
            error.message.contains("after anchor line 2"),
            "{}",
            error.message
        );
        assert!(
            error.message.contains("strictly after"),
            "{}",
            error.message
        );
        let details = error.details.expect("details");
        assert_eq!(details["anchorLine"], 2);
        assert_eq!(details["candidateLines"], serde_json::json!([]));
    }

    let missing = parse(&["@@ missing", "-beta", "+BETA"], false).unwrap();
    let missing_err = super::apply(base, &missing).unwrap_err();
    assert_eq!(missing_err.code, "file.patchNotFound");
    assert!(
        missing_err.message.contains("full line"),
        "{}",
        missing_err.message
    );
}

#[test]
fn patch_not_found_includes_nearest_line_and_actual_snippet() {
    let base = "fn alpha() {}\nfn sync_size() {\n    // Ignore fit errors when container is hidden.\n    resize();\n}\n";
    let patch = parse(
        &[
            "@@",
            " fn sync_size() {",
            "     // Ignore fit errors when hidden.",
            "-    resize();",
            "+    report_resize();",
        ],
        false,
    )
    .unwrap();
    let err = super::apply(base, &patch).unwrap_err();
    assert_eq!(err.code, "file.patchNotFound");
    let details = err.details.expect("details");
    assert_eq!(details["candidateLines"], serde_json::json!([]));
    assert_eq!(details["nearestLine"], 2);
    let snippet = details["actualSnippet"].as_str().expect("actualSnippet");
    assert!(snippet.contains("container is hidden"), "{snippet}");
}
