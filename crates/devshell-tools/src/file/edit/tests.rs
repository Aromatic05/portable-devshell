use super::grammar::{ParsedOperation, parse_change_set};

#[test]
fn parses_all_change_set_operations() {
    let operations = parse_change_set(concat!(
        "*** Begin Edit\n",
        "*** Write File: ./new.txt\n",
        "new\n",
        "*** Patch File: ./old.txt\n",
        "@@\n",
        "-old\n",
        "+updated\n",
        "*** Rewrite File: ./generated.txt\n",
        "generated\n",
        "*** Move File: ./from.txt\n",
        "*** To: ./to.txt\n",
        "*** Delete File: ./unused.txt\n",
        "*** End Edit"
    ))
    .unwrap();
    assert_eq!(operations.len(), 5);
    assert!(matches!(operations[0], ParsedOperation::Write { .. }));
    assert!(matches!(operations[1], ParsedOperation::Patch { .. }));
    assert!(matches!(operations[2], ParsedOperation::Rewrite { .. }));
    assert!(matches!(operations[3], ParsedOperation::Move { .. }));
    assert!(matches!(operations[4], ParsedOperation::Delete { .. }));
}

#[test]
fn patch_dialect_accepts_raw_and_prefixed_add_and_rewrite_bodies() {
    let operations = parse_change_set(concat!(
        "*** Begin Patch\n",
        "*** Add File: ./raw.txt\n",
        "plain\n",
        "-body\n",
        "*** Rewrite File: ./prefixed.txt\n",
        "+new\n",
        "+content\n",
        "*** Add File: ./prefixed-add.txt\n",
        "+added\n",
        "*** Rewrite File: ./raw-rewrite.txt\n",
        "rewritten\n",
        "*** Add File: ./raw-with-plus.md\n",
        "# Notes\n",
        "intro line\n",
        "+ a markdown bullet\n",
        "outro line\n",
        "*** Add File: ./raw-minus-list.md\n",
        "- item one\n",
        "- item two\n",
        "*** Add File: ./empty.txt\n",
        "*** Rewrite File: ./raw-trailing-blank.txt\n",
        "line\n",
        "\n",
        "*** End Patch"
    ))
    .unwrap();

    let ParsedOperation::Write { content, .. } = &operations[0] else {
        panic!("expected raw add");
    };
    assert_eq!(content, "plain\n-body\n");
    let ParsedOperation::Rewrite { content, .. } = &operations[1] else {
        panic!("expected prefixed rewrite");
    };
    assert_eq!(content, "new\ncontent\n");
    let ParsedOperation::Write { content, .. } = &operations[2] else {
        panic!("expected prefixed add");
    };
    assert_eq!(content, "added\n");
    let ParsedOperation::Rewrite { content, .. } = &operations[3] else {
        panic!("expected raw rewrite");
    };
    assert_eq!(content, "rewritten\n");
    let ParsedOperation::Write { content, .. } = &operations[4] else {
        panic!("expected raw add with occasional plus line");
    };
    assert_eq!(
        content,
        "# Notes\nintro line\n+ a markdown bullet\noutro line\n"
    );
    let ParsedOperation::Write { content, .. } = &operations[5] else {
        panic!("expected raw add with minus bullet list");
    };
    assert_eq!(content, "- item one\n- item two\n");
    let ParsedOperation::Write { content, .. } = &operations[6] else {
        panic!("expected empty raw add");
    };
    assert_eq!(content, "");
    let ParsedOperation::Rewrite { content, .. } = &operations[7] else {
        panic!("expected raw rewrite with trailing blank line");
    };
    assert_eq!(content, "line\n\n");
}

#[test]
fn patch_dialect_rejects_mixed_prefixed_and_raw_literal_bodies() {
    for invalid in [
        concat!(
            "*** Begin Patch\n",
            "*** Rewrite File: ./mixed.txt\n",
            "+prefixed\n",
            "raw\n",
            "*** End Patch"
        ),
        concat!(
            "*** Begin Patch\n",
            "*** Add File: ./unprefixed-blank.txt\n",
            "+first\n",
            "\n",
            "+second\n",
            "*** End Patch"
        ),
        concat!(
            "*** Begin Patch\n",
            "*** Rewrite File: ./pasted-diff.txt\n",
            "-old\n",
            "+new\n",
            "*** End Patch"
        ),
        concat!(
            "*** Add File: ./missing-begin.txt\n",
            "plain\n",
            "*** End Patch"
        ),
        concat!(
            "*** Begin Patch\n",
            "*** Add File: ./missing-end.txt\n",
            "plain\n"
        ),
    ] {
        let error = parse_change_set(invalid).unwrap_err();
        assert_eq!(error.code, "file.invalidEdit", "{invalid}");
    }
}

#[test]
fn literal_body_preserves_trailing_blank_lines() {
    let operations = parse_change_set(concat!(
        "*** Begin Edit\n",
        "*** Write File: ./new.txt\n",
        "line\n",
        "\n",
        "*** End Edit"
    ))
    .unwrap();
    let ParsedOperation::Write { content, .. } = &operations[0] else {
        panic!("expected write");
    };
    assert_eq!(content, "line\n\n");
}

#[test]
fn literal_body_can_contain_non_control_triple_stars() {
    let operations = parse_change_set(concat!(
        "*** Begin Edit\n",
        "*** Write File: ./new.txt\n",
        "value = \"***\"\n",
        "*** End Edit"
    ))
    .unwrap();
    let ParsedOperation::Write { content, .. } = &operations[0] else {
        panic!("expected write");
    };
    assert_eq!(content, "value = \"***\"\n");
}

#[test]
fn write_rejects_all_plus_prefixed_patch_body() {
    let error = parse_change_set(concat!(
        "*** Begin Edit\n",
        "*** Write File: ./new.txt\n",
        "+line one\n",
        "+line two\n",
        "+line three\n",
        "*** End Edit"
    ))
    .unwrap_err();
    assert_eq!(error.code, "file.literalDiffBody");
}

#[test]
fn rewrite_rejects_mixed_plus_minus_patch_body() {
    let error = parse_change_set(concat!(
        "*** Begin Edit\n",
        "*** Rewrite File: ./existing.txt\n",
        "-old line\n",
        "+new line one\n",
        "+new line two\n",
        "*** End Edit"
    ))
    .unwrap_err();
    assert_eq!(error.code, "file.literalDiffBody");
}

#[test]
fn literal_body_with_few_plus_prefixed_lines_is_allowed() {
    let operations = parse_change_set(concat!(
        "*** Begin Edit\n",
        "*** Write File: ./new.md\n",
        "plain line\n",
        "another plain line\n",
        "+ a markdown bullet\n",
        "plain end\n",
        "*** End Edit"
    ))
    .unwrap();
    let ParsedOperation::Write { content, .. } = &operations[0] else {
        panic!("expected write");
    };
    assert_eq!(
        content,
        "plain line\nanother plain line\n+ a markdown bullet\nplain end\n"
    );
}

#[test]
fn execute_write_rejects_nul_bytes_before_creating_file_on_disk() {
    use super::execute::EditExecutor;
    use super::plan::PreparedOperation;
    use crate::file::FileToolState;
    use crate::file::model::{FileChangeResultDetail, FileChangeStatus};
    use crate::{ToolCall, ToolCancellation, ToolProgressEmitter};
    use devshell_worker_core::instance::sandbox::{SecurityMode, build_security_policy};
    use tempfile::tempdir;

    let dir = tempdir().unwrap();
    let target = dir.path().join("nested").join("nul.txt");
    let state = FileToolState::new();
    let call = ToolCall {
        workspace: dir.path().to_path_buf(),
        stateless: false,
        params: serde_json::Value::Null,
        ctx_id: "nul-write-test".into(),
        operation_id: "nul-write-op".into(),
        wait_handoff: false,
        grep_page_bytes: None,
        task_creation_id: None,
        source: None,
        policy: build_security_policy(SecurityMode::Workspace),
        cancellation: ToolCancellation::default(),
        progress: ToolProgressEmitter::new(|_| {}),
    };
    let output = EditExecutor::new(&state, &call, FileChangeResultDetail::Summary).execute(vec![
        PreparedOperation::Write {
            display: "./nested/nul.txt".into(),
            path: target.clone(),
            content: "hello\0world\n".into(),
        },
    ]);
    assert_eq!(output.operations.len(), 1);
    assert!(matches!(
        output.operations[0].status,
        FileChangeStatus::Failed
    ));
    assert_eq!(
        output.operations[0].error.as_ref().map(|e| e.code.as_str()),
        Some("file.notText")
    );
    assert!(
        !target.exists(),
        "NUL write must be rejected before writing target file to disk"
    );
    assert!(
        !dir.path().join("nested").exists(),
        "NUL write must be rejected before creating parent directories"
    );
}
