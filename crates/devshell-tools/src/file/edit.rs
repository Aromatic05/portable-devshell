mod execute;
mod grammar;
mod output;
pub mod patch;
mod plan;
pub mod publish;

use std::sync::Arc;

use crate::file::FileToolState;
use crate::file::edit::execute::EditExecutor;
use crate::file::edit::grammar::parse_change_set;
use crate::file::edit::output::{enforce_output_budget, failed_output, not_executed};
use crate::file::edit::plan::{preflight, validate_semantics};
use crate::file::model::{FileChangeResultDetail, FileChangeSetInput, FileChangeSetOutput};
use crate::{ToolCall, ToolCapability, ToolCatalogEntry, ToolError, ToolHandler, ToolName};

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
        crate::contract::catalog_entry_with_meta::<FileChangeSetInput, FileChangeSetOutput>(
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
            return crate::contract::serialize(output);
        }
        let mut output = EditExecutor::new(&self.state, &call, detail).execute(prepared);
        if detail == FileChangeResultDetail::Summary {
            for operation in &mut output.operations {
                operation.diff = None;
                operation.truncated = None;
            }
        }
        enforce_output_budget(&mut output)?;
        crate::contract::serialize(output)
    }
}

fn invalid_edit(message: impl Into<String>) -> ToolError {
    ToolError::new("file.invalidEdit", message.into())
}

#[cfg(test)]
mod tests;
