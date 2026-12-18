use std::sync::Arc;

use crate::file::FileToolState;
use crate::file::model::{FileEntryType, FileGlobEntry, FileGlobInput, FileGlobOutput, GlobType};
use crate::file::search::{DiscoveredEntry, DiscoveryCursor};
use crate::{ToolCall, ToolCapability, ToolCatalogEntry, ToolError, ToolHandler, ToolName};

const PAGE_SIZE: usize = 200;
// A model-facing page must not force MCP to discard entries after the
// continuation cursor has advanced past them.
const PAGE_BYTES: usize = 5 * 1024;
const PATTERN_HINT_BYTES: usize = 1024;

#[derive(Clone)]
pub(crate) struct GlobContinuation {
    discovery: DiscoveryCursor,
    pending: Option<DiscoveredEntry>,
    kind: GlobType,
}

pub struct FileGlobTool {
    name: ToolName,
    state: Arc<FileToolState>,
}
impl FileGlobTool {
    pub fn new(state: Arc<FileToolState>) -> Self {
        Self {
            name: ToolName::parse("file_glob").unwrap(),
            state,
        }
    }
}
impl ToolHandler for FileGlobTool {
    fn name(&self) -> &ToolName {
        &self.name
    }
    fn catalog_entry(&self) -> ToolCatalogEntry {
        crate::contract::catalog_entry_with_meta::<FileGlobInput, FileGlobOutput>(
            &self.name,
            "Locate files and directories by exact path or glob. Use it for path discovery, not text matching; continue a paged traversal by calling file_glob again with cursor alone.".to_string(),
            [ToolCapability::Read],
            serde_json::json!({
                "devshell": { "mcp": {
                    "annotations": {
                        "destructiveHint": false,
                        "idempotentHint": true,
                        "openWorldHint": false,
                        "readOnlyHint": true
                    },
                    "inputHints": {
                        "cursor": "Continuation cursor; when set, omit query fields.",
                        "gitignore": "Respect .gitignore/.ignore rules (defaults to true).",
                        "hidden": "Include hidden entries (defaults to true).",
                        "patterns": "Exact paths or globs; required without cursor."
                    },
                    "title": "Glob files"
                }}
            }),
        )
    }
    fn call(&self, call: ToolCall) -> Result<serde_json::Value, ToolError> {
        call.check_cancelled()?;
        if call.stateless {
            crate::file::authorize(
                &call,
                devshell_worker_core::instance::sandbox::path::PathNamespace::Absolute,
                false,
            )?;
        }
        let input: FileGlobInput = call.parse_params()?;
        let (mut continuation, source_cursor) =
            if let Some(cursor) = input.cursor.filter(|cursor| !cursor.is_empty()) {
                if input.patterns.is_some()
                    || input.entry_type.is_some()
                    || input.hidden.is_some()
                    || input.gitignore.is_some()
                    || input.max_depth.is_some()
                {
                    return Err(ToolError::new(
                        "tool.invalidArguments",
                        "cursor must be provided alone when continuing file_glob",
                    ));
                }
                let continuation = self
                    .state
                    .glob_cursors
                    .lock()
                    .unwrap()
                    .resolve(&call, &cursor)?;
                (continuation, Some(cursor))
            } else {
                let patterns = input.patterns.ok_or_else(|| {
                    ToolError::new(
                        "tool.invalidArguments",
                        "patterns is required when starting file_glob",
                    )
                })?;
                if patterns.is_empty() {
                    return Err(ToolError::new(
                        "tool.invalidArguments",
                        "patterns cannot be empty",
                    ));
                }
                (
                    GlobContinuation {
                        discovery: DiscoveryCursor::bounded(
                            &call,
                            &patterns,
                            input.hidden.unwrap_or(true),
                            input.gitignore.unwrap_or(true),
                            input.max_depth,
                        )?,
                        pending: None,
                        kind: input.entry_type.unwrap_or(GlobType::Any),
                    },
                    None,
                )
            };

        let mut entries = Vec::with_capacity(PAGE_SIZE);
        let mut serialized_bytes =
            br#"{"entries":[],"nextCursor":"00000000-0000-0000-0000-000000000000"}"#.len();
        let entry_budget = PAGE_BYTES
            - if continuation.discovery.pending_len() > 1 {
                PATTERN_HINT_BYTES
            } else {
                0
            };
        let mut pending_from_new_source = false;
        while entries.len() < PAGE_SIZE {
            call.check_cancelled()?;
            let pending_before = continuation.discovery.pending_len();
            let Some(entry) = next_matching(&call, &mut continuation)? else {
                break;
            };
            let rendered = render_entry(entry.clone());
            let item_bytes = serde_json::to_vec(&rendered)
                .map_err(|error| ToolError::new("tool.internalError", error.to_string()))?
                .len()
                + usize::from(!entries.is_empty());
            if !entries.is_empty() && serialized_bytes.saturating_add(item_bytes) > entry_budget {
                pending_from_new_source = continuation.discovery.pending_len() < pending_before;
                continuation.pending = Some(entry);
                break;
            }
            serialized_bytes = serialized_bytes.saturating_add(item_bytes);
            entries.push(rendered);
        }

        if entries.len() == PAGE_SIZE && continuation.pending.is_none() {
            let pending_before = continuation.discovery.pending_len();
            continuation.pending = next_matching(&call, &mut continuation)?;
            pending_from_new_source = continuation.pending.is_some()
                && continuation.discovery.pending_len() < pending_before;
        }
        let (unreached_patterns, omitted_unreached_patterns) = if continuation.pending.is_some() {
            page_pattern_hints(
                continuation
                    .discovery
                    .unreached_specs(pending_from_new_source),
                PAGE_BYTES
                    .saturating_sub(serialized_bytes)
                    .min(PATTERN_HINT_BYTES),
            )?
        } else {
            (None, None)
        };
        let next_cursor = continuation.pending.is_some().then(|| {
            self.state.glob_cursors.lock().unwrap().issue(
                &call,
                continuation,
                source_cursor.clone(),
            )
        });
        crate::contract::serialize(FileGlobOutput {
            entries,
            next_cursor,
            unreached_patterns,
            omitted_unreached_patterns,
        })
    }
}

fn page_pattern_hints<'a>(
    specs: impl ExactSizeIterator<Item = &'a str>,
    budget: usize,
) -> Result<(Option<Vec<String>>, Option<usize>), ToolError> {
    let count = specs.len();
    let count_bytes = br#","omittedUnreachedPatterns":"#.len() + count.to_string().len();
    if count == 0 || budget < count_bytes {
        return Ok((None, None));
    }

    let mut used = count_bytes + br#","unreachedPatterns":[]"#.len();
    let mut kept = Vec::new();
    for pattern in specs {
        let bytes = serde_json::to_vec(pattern)
            .map_err(|error| ToolError::new("tool.internalError", error.to_string()))?
            .len()
            + usize::from(!kept.is_empty());
        if used + bytes > budget {
            break;
        }
        used += bytes;
        kept.push(pattern.to_string());
    }
    let omitted = count - kept.len();
    Ok((
        (!kept.is_empty()).then_some(kept),
        (omitted > 0).then_some(omitted),
    ))
}

fn next_matching(
    call: &ToolCall,
    continuation: &mut GlobContinuation,
) -> Result<Option<DiscoveredEntry>, ToolError> {
    if continuation.pending.is_some() {
        return Ok(continuation.pending.take());
    }
    while let Some(entry) = continuation.discovery.next(call)? {
        let matches = match continuation.kind {
            GlobType::Any => entry.entry_type != "other",
            GlobType::File => entry.entry_type == "file",
            GlobType::Directory => entry.entry_type == "directory",
        };
        if matches {
            return Ok(Some(entry));
        }
    }
    Ok(None)
}

fn render_entry(entry: DiscoveredEntry) -> FileGlobEntry {
    FileGlobEntry {
        path: entry.display,
        entry_type: match entry.entry_type {
            "file" => FileEntryType::File,
            "directory" => FileEntryType::Directory,
            "symlink" => FileEntryType::Symlink,
            _ => FileEntryType::Other,
        },
    }
}
