use super::*;

fn sample_op(path: &str, diff: Option<String>) -> FileChangeOperationOutput {
    FileChangeOperationOutput {
        diff,
        ..base_output(
            FileChangeAction::Patch,
            path.to_string(),
            None,
            FileChangeStatus::Applied,
        )
    }
}

#[test]
fn incremental_size_matches_exact_serde_json_serialization() {
    for (ops, omitted) in [
        (vec![], None),
        (vec![], Some(3)),
        (vec![sample_op("a.txt", None)], None),
        (
            vec![
                sample_op("a.txt", Some("@@\n-a\n+b\n".into())),
                sample_op("b.txt", Some("@@\n-x\n+y\n".into())),
            ],
            Some(12),
        ),
    ] {
        let output = FileChangeSetOutput {
            operations: ops,
            omitted_operations: omitted,
        };
        let ops_bytes: usize = output
            .operations
            .iter()
            .map(|op| serialized_item_len(op).unwrap())
            .sum();
        let estimated = total_serialized_len(
            ops_bytes,
            output.operations.len(),
            output.omitted_operations,
        )
        .unwrap();
        let actual = serde_json::to_vec(&output).unwrap().len();
        assert_eq!(estimated, actual);
    }
}

#[test]
fn enforce_output_budget_strips_diffs_in_reverse_then_omits_operations() {
    let mut output = FileChangeSetOutput {
        operations: vec![
            sample_op("first.txt", Some("a".repeat(200))),
            sample_op("second.txt", Some("b".repeat(200))),
            sample_op("third.txt", Some("c".repeat(200))),
        ],
        omitted_operations: None,
    };
    let limit = 480;
    enforce_output_budget_with_limit(&mut output, limit).unwrap();
    assert!(serde_json::to_vec(&output).unwrap().len() <= limit);
    assert!(output.operations[0].diff.is_some());
    assert!(output.operations[1].diff.is_none());
    assert_eq!(output.operations[1].truncated, Some(true));
    assert!(output.operations[2].diff.is_none());
    assert_eq!(output.operations[2].truncated, Some(true));
    assert_eq!(output.omitted_operations, None);

    // Tighter limit forces omitting trailing operations.
    let tighter = 180;
    enforce_output_budget_with_limit(&mut output, tighter).unwrap();
    assert!(serde_json::to_vec(&output).unwrap().len() <= tighter);
    assert!(output.omitted_operations.unwrap() >= 1);
}
