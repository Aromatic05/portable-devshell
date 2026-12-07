use crate::tool::ToolError;
use crate::tool::file::edit::patch::diff;
use crate::tool::file::edit::plan::PreparedOperation;
use crate::tool::file::model::{
    FileChangeAction, FileChangeError, FileChangeOperationOutput, FileChangeSetOutput,
    FileChangeStatus,
};

const MAX_RENDERED_DETAIL_BYTES: usize = 64 * 1024;
const MAX_SERIALIZED_OUTPUT_BYTES: usize = 1024 * 1024;

pub(super) fn applied_text_output(
    action: FileChangeAction,
    path: String,
    before: &str,
    after: &str,
) -> FileChangeOperationOutput {
    let (added_lines, removed_lines) = line_delta(before, after);
    let diff = limit_detail(diff::render(before, after));
    FileChangeOperationOutput {
        added_lines: (added_lines > 0).then_some(added_lines),
        removed_lines: (removed_lines > 0).then_some(removed_lines),
        diff: Some(diff.0),
        truncated: diff.1.then_some(true),
        ..base_output(action, path, None, FileChangeStatus::Applied)
    }
}

pub(super) fn base_output(
    action: FileChangeAction,
    path: String,
    moved_from: Option<String>,
    status: FileChangeStatus,
) -> FileChangeOperationOutput {
    FileChangeOperationOutput {
        action,
        path,
        moved_from,
        status,
        added_lines: None,
        removed_lines: None,
        diff: None,
        error: None,
        truncated: None,
    }
}

pub(super) fn line_delta(before: &str, after: &str) -> (usize, usize) {
    let before_lines = normalized_lines(before);
    let after_lines = normalized_lines(after);
    let prefix = before_lines
        .iter()
        .zip(&after_lines)
        .take_while(|(left, right)| left == right)
        .count();
    if before_lines == after_lines {
        return (0, 0);
    }
    let suffix = before_lines
        .iter()
        .rev()
        .zip(after_lines.iter().rev())
        .take_while(|(left, right)| left == right)
        .count()
        .min(before_lines.len().saturating_sub(prefix))
        .min(after_lines.len().saturating_sub(prefix));
    (
        after_lines.len().saturating_sub(prefix + suffix),
        before_lines.len().saturating_sub(prefix + suffix),
    )
}

fn normalized_lines(value: &str) -> Vec<&str> {
    let body = value.strip_suffix('\n').unwrap_or(value);
    if value.is_empty() {
        Vec::new()
    } else {
        body.split('\n').collect()
    }
}

pub(super) fn limit_detail(mut value: String) -> (String, bool) {
    if value.len() <= MAX_RENDERED_DETAIL_BYTES {
        return (value, false);
    }
    let mut end = MAX_RENDERED_DETAIL_BYTES;
    while !value.is_char_boundary(end) {
        end -= 1;
    }
    value.truncate(end);
    value.push('…');
    (value, true)
}

fn serialized_item_len<T: serde::Serialize>(value: &T) -> Result<usize, ToolError> {
    serde_json::to_vec(value)
        .map(|serialized| serialized.len())
        .map_err(|error| ToolError::new("tool.internalError", error.to_string()))
}

fn total_serialized_len(
    ops_bytes: usize,
    ops_count: usize,
    omitted_operations: Option<usize>,
) -> Result<usize, ToolError> {
    let shell = serialized_item_len(&FileChangeSetOutput {
        operations: Vec::new(),
        omitted_operations,
    })?;
    Ok(shell + ops_bytes + ops_count.saturating_sub(1))
}

pub(super) fn enforce_output_budget(output: &mut FileChangeSetOutput) -> Result<(), ToolError> {
    enforce_output_budget_with_limit(output, MAX_SERIALIZED_OUTPUT_BYTES)
}

fn enforce_output_budget_with_limit(
    output: &mut FileChangeSetOutput,
    max_bytes: usize,
) -> Result<(), ToolError> {
    let mut op_sizes = Vec::with_capacity(output.operations.len());
    let mut ops_bytes = 0usize;
    for operation in &output.operations {
        let size = serialized_item_len(operation)?;
        op_sizes.push(size);
        ops_bytes += size;
    }

    if total_serialized_len(ops_bytes, op_sizes.len(), output.omitted_operations)? <= max_bytes {
        return Ok(());
    }

    for index in (0..output.operations.len()).rev() {
        let operation = &mut output.operations[index];
        if operation.diff.take().is_some() {
            operation.truncated = Some(true);
            let new_size = serialized_item_len(operation)?;
            ops_bytes = ops_bytes - op_sizes[index] + new_size;
            op_sizes[index] = new_size;
        }
        if total_serialized_len(ops_bytes, op_sizes.len(), output.omitted_operations)? <= max_bytes
        {
            return Ok(());
        }
    }

    let total = output.operations.len();
    while total_serialized_len(ops_bytes, op_sizes.len(), output.omitted_operations)? > max_bytes {
        let Some(removed_size) = op_sizes.pop() else {
            return Err(ToolError::new(
                "file.outputTooLarge",
                "file_edit response metadata exceeds the serialized output budget",
            ));
        };
        output.operations.pop();
        ops_bytes -= removed_size;
        output.omitted_operations = Some(total - output.operations.len());
    }
    Ok(())
}

pub(super) fn failed_output(
    operation: &PreparedOperation,
    error: ToolError,
) -> FileChangeOperationOutput {
    let (action, path, moved_from) = operation_identity(operation);
    FileChangeOperationOutput {
        error: Some(FileChangeError {
            code: error.code,
            message: error.message,
            retryable: error.retryable.then_some(true),
            details: error.details,
        }),
        ..base_output(action, path, moved_from, FileChangeStatus::Failed)
    }
}

pub(super) fn not_executed(operation: &PreparedOperation) -> FileChangeOperationOutput {
    let (action, path, moved_from) = operation_identity(operation);
    base_output(action, path, moved_from, FileChangeStatus::NotExecuted)
}

fn operation_identity(operation: &PreparedOperation) -> (FileChangeAction, String, Option<String>) {
    match operation {
        PreparedOperation::Write { display, .. } => {
            (FileChangeAction::Write, display.clone(), None)
        }
        PreparedOperation::Patch { display, .. } => {
            (FileChangeAction::Patch, display.clone(), None)
        }
        PreparedOperation::Rewrite { display, .. } => {
            (FileChangeAction::Rewrite, display.clone(), None)
        }
        PreparedOperation::Delete { display, .. } => {
            (FileChangeAction::Delete, display.clone(), None)
        }
        PreparedOperation::Move {
            source_display,
            target_display,
            ..
        } => (
            FileChangeAction::Move,
            target_display.clone(),
            Some(source_display.clone()),
        ),
    }
}

#[cfg(test)]
mod tests {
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
}
