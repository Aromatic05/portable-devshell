mod execute;
mod grammar;
mod output;
pub mod patch;
mod plan;
pub mod publish;

use std::sync::Arc;

use crate::tool::file::FileToolState;
use crate::tool::file::edit::execute::EditExecutor;
use crate::tool::file::edit::grammar::parse_change_set;
use crate::tool::file::edit::output::{enforce_output_budget, failed_output, not_executed};
use crate::tool::file::edit::plan::{preflight, validate_semantics};
use crate::tool::file::model::{
    FileChangeResultDetail, FileChangeSetInput, FileChangeSetOutput,
};
use crate::tool::{ToolCall, ToolCapability, ToolCatalogEntry, ToolError, ToolHandler, ToolName};

const MAX_CHANGE_OPERATIONS: usize = 256;

pub struct FileEditTool {
    name: ToolName,
    state: Arc<FileToolState>,
}

impl FileEditTool {
    pub fn new(state: Arc<FileToolState>) -> Self {
        Self {
            name: ToolName::parse("file_edit").unwrap(),
            state,
        }
    }
}

impl ToolHandler for FileEditTool {
    fn name(&self) -> &ToolName {
        &self.name
    }

    fn catalog_entry(&self) -> ToolCatalogEntry {
        crate::tool::contract::catalog_entry_with_meta::<FileChangeSetInput, FileChangeSetOutput>(
            &self.name,
            "Apply one ordered multi-file change set. Context-anchored Update patches verify exact matches and guard against concurrent edits when read; Rewrite, Delete, Move, and unanchored inserts require prior read/grep coverage. Later operations do not execute after a failure; inspect results before retrying.".to_string(),
            [ToolCapability::Write],
            serde_json::json!({
                "devshell": { "mcp": {
                    "annotations": {
                        "destructiveHint": true,
                        "idempotentHint": false,
                        "openWorldHint": false,
                        "readOnlyHint": false
                    },
                    "preserveInputDescriptions": true,
                    "title": "Edit file"
                }}
            }),
        )
    }

    fn call(&self, call: ToolCall) -> Result<serde_json::Value, ToolError> {
        call.check_cancelled()?;
        let input: FileChangeSetInput = call.parse_params()?;
        let detail = input.result_detail.unwrap_or_default();
        let parsed = parse_change_set(&input.changes)?;
        call.check_cancelled()?;
        let prepared = preflight(&self.state, &call, parsed)?;
        if prepared.len() > 1
            && let Err((failed_index, error)) = validate_semantics(&call, &prepared)
        {
            let mut operations = Vec::with_capacity(prepared.len());
            for (offset, operation) in prepared.iter().enumerate() {
                let index = offset + 1;
                if index == failed_index {
                    operations.push(failed_output(operation, error.clone()));
                } else {
                    operations.push(not_executed(operation));
                }
            }
            let mut output = FileChangeSetOutput {
                operations,
                omitted_operations: None,
            };
            enforce_output_budget(&mut output)?;
            return crate::tool::contract::serialize(output);
        }
        let mut output = EditExecutor::new(&self.state, &call, detail).execute(prepared);
        if detail == FileChangeResultDetail::Summary {
            for operation in &mut output.operations {
                operation.diff = None;
                operation.truncated = None;
            }
        }
        enforce_output_budget(&mut output)?;
        crate::tool::contract::serialize(output)
    }
}

fn invalid_edit(message: impl Into<String>) -> ToolError {
    ToolError::new("file.invalidEdit", message.into())
}

#[cfg(test)]
mod tests {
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
}
