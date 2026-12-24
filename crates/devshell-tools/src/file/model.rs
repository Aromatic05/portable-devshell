use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Default, Deserialize, JsonSchema, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FileReadView {
    #[default]
    Auto,
    Content,
    /// Visual page rendering for PDFs (returns rendered page images alongside any extracted text layer) or direct image reading.
    Image,
    Metadata,
    Outline,
    /// Exact unnumbered text lines without `N:` prefixes (ideal for JSON/JSONL or programmatic parsing).
    Raw,
}

#[derive(Clone, Copy, Debug, JsonSchema, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FileReadResolvedView {
    Content,
    Image,
    Metadata,
    Outline,
    Raw,
}

#[derive(Clone, Copy, Debug, JsonSchema, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FileEntryType {
    File,
    Directory,
    Symlink,
    Other,
}

#[derive(Clone, Debug, Default, JsonSchema, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileReadMetadata {
    pub exists: bool,
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    pub entry_type: Option<FileEntryType>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub size_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub modified_at_ms: Option<u128>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub mode: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_type: Option<FileEntryType>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub height: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page_count: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub has_text_layer: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub has_embedded_images: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cell_count: Option<u32>,
}

#[derive(Clone, Debug, Default, JsonSchema, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileReadImageAttachment {
    pub media_type: String,
    pub bytes: u64,
    pub width: u32,
    pub height: u32,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub original_bytes: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub original_width: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub original_height: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub resized: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blake3: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image_ref: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
}

#[derive(Clone, Copy, Debug, JsonSchema, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FileParseStatus {
    Complete,
    Partial,
}

#[derive(Clone, Debug, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FileReadRequest {
    #[schemars(length(min = 1))]
    pub path: String,
    #[serde(default)]
    pub view: FileReadView,
    /// Content selector using N, N-M, N+count, or comma-separated ranges. Ranges are sorted and merged when unambiguous. Append :raw to disable editing-context expansion; a single N still opens the default window, so use N-N:raw for exactly one line. Without :raw, each range includes one preceding line and up to three following lines. Cannot be combined with view=outline.
    #[schemars(length(min = 1))]
    pub selector: Option<String>,
}

#[derive(Debug, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FileReadBatchInput {
    #[schemars(length(min = 1))]
    pub files: Vec<FileReadRequest>,
}

#[derive(Debug, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FileReadOutput {
    pub view: FileReadResolvedView,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<FileReadMetadata>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_selector: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_window_selector: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parse_status: Option<FileParseStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub images: Option<Vec<FileReadImageAttachment>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page_count: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pages: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub has_text_layer: Option<bool>,
}

impl FileReadOutput {
    pub fn with_view(view: FileReadResolvedView) -> Self {
        Self {
            view,
            content: None,
            metadata: None,
            truncated: None,
            next_selector: None,
            raw_window_selector: None,
            language: None,
            parse_status: None,
            media_type: None,
            images: None,
            page_count: None,
            pages: None,
            has_text_layer: None,
        }
    }
}

#[derive(Debug, Default, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FileReadBatchEntry {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub view: Option<FileReadResolvedView>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub metadata: Option<FileReadMetadata>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_selector: Option<String>,
    /// Exact line ranges as a `:raw` selector before byte pagination, including any following window.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub raw_window_selector: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub language: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub parse_status: Option<FileParseStatus>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub media_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub images: Option<Vec<FileReadImageAttachment>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub page_count: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pages: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub has_text_layer: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<FileReadBatchError>,
}

#[derive(Debug, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FileReadBatchError {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retryable: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<serde_json::Value>,
}

impl FileReadBatchEntry {
    pub fn from_output(path: String, output: FileReadOutput) -> Self {
        Self {
            path,
            view: Some(output.view),
            content: output.content,
            metadata: output.metadata,
            truncated: output.truncated,
            next_selector: output.next_selector,
            raw_window_selector: output.raw_window_selector,
            language: output.language,
            parse_status: output.parse_status,
            media_type: output.media_type,
            images: output.images,
            page_count: output.page_count,
            pages: output.pages,
            has_text_layer: output.has_text_layer,
            error: None,
        }
    }

    pub fn from_error(path: String, error: crate::ToolError) -> Self {
        Self {
            path,
            error: Some(FileReadBatchError {
                code: error.code,
                message: error.message,
                retryable: error.retryable.then_some(true),
                details: error.details,
            }),
            ..Self::default()
        }
    }
}

#[derive(Debug, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FileReadBatchOutput {
    pub files: Vec<FileReadBatchEntry>,
}

#[derive(Debug, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FileChangeSetInput {
    /// One *** Begin Patch / *** End Patch change set. Use *** Add File:, *** Update File:, *** Delete File:, or *** Rewrite File:. Add/Rewrite bodies accept either + on every line (required when content contains *** headers or every line starts with +) or plain literal text. Update accepts optional *** Move to: followed by optional hunks (a move alone is valid). Hunks use @@ or @@ <exact full preceding line anchor> (context must appear strictly after the anchor line), space/-/+ lines, optional *** Beginning of File or *** End of File; a pure insertion without context appends. The first @@ may be omitted.
    #[schemars(length(min = 1))]
    pub changes: String,
    /// Result detail. Defaults to summary.
    pub result_detail: Option<FileChangeResultDetail>,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, JsonSchema, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub enum FileChangeResultDetail {
    #[default]
    Summary,
    Diff,
}

#[derive(Clone, Copy, Debug, JsonSchema, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FileChangeAction {
    Write,
    Patch,
    Rewrite,
    Delete,
    Move,
}

#[derive(Clone, Copy, Debug, JsonSchema, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum FileChangeStatus {
    Applied,
    Failed,
    NotExecuted,
}

#[derive(Debug, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FileChangeError {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retryable: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub details: Option<serde_json::Value>,
}

#[derive(Debug, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FileChangeOperationOutput {
    pub action: FileChangeAction,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub moved_from: Option<String>,
    pub status: FileChangeStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub added_lines: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub removed_lines: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub diff: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<FileChangeError>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub truncated: Option<bool>,
}

#[derive(Debug, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FileChangeSetOutput {
    pub operations: Vec<FileChangeOperationOutput>,
    /// Operations omitted from the response after execution.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub omitted_operations: Option<usize>,
}

#[derive(Debug, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FileGlobInput {
    #[schemars(length(min = 1))]
    /// Exact paths or glob patterns. Required when cursor is absent.
    pub patterns: Option<Vec<String>>,
    #[serde(rename = "type")]
    /// Entry type filter. Defaults to any.
    pub entry_type: Option<GlobType>,
    /// Include hidden entries. Defaults to true.
    pub hidden: Option<bool>,
    /// Respect ignore files. Defaults to true.
    pub gitignore: Option<bool>,
    /// Maximum traversal depth from each search root. Defaults to unlimited.
    #[schemars(range(min = 1))]
    pub max_depth: Option<usize>,
    /// Continue a previous page. When present, omit all other fields.
    #[schemars(length(min = 1))]
    pub cursor: Option<String>,
}
#[derive(Clone, Debug, Deserialize, JsonSchema, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum GlobType {
    File,
    Directory,
    Any,
}
#[derive(Debug, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FileGlobOutput {
    pub entries: Vec<FileGlobEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unreached_patterns: Option<Vec<String>>,
    /// Unreached patterns not listed due to the response budget.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub omitted_unreached_patterns: Option<usize>,
}
#[derive(Clone, Debug, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FileGlobEntry {
    pub path: String,
    #[serde(rename = "type")]
    pub entry_type: FileEntryType,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, JsonSchema, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum GrepOutputMode {
    #[default]
    Content,
    Files,
    Count,
}

#[derive(Debug, Deserialize, JsonSchema)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct FileGrepInput {
    /// Search pattern. Required when cursor is absent.
    #[schemars(length(min = 1))]
    pub pattern: Option<String>,
    /// Paths to search. Defaults to ["./"].
    #[schemars(length(min = 1))]
    pub paths: Option<Vec<String>>,
    /// Pattern syntax. Defaults to regex.
    pub syntax: Option<SearchSyntax>,
    /// Case-sensitive matching. Defaults to true.
    pub case_sensitive: Option<bool>,
    /// Include hidden files. Defaults to true.
    pub hidden: Option<bool>,
    /// Respect ignore files. Defaults to true.
    pub gitignore: Option<bool>,
    #[schemars(range(min = 0, max = 20))]
    pub context: Option<usize>,
    /// Output mode: content (matching lines with context, default), files (matched file paths only), or count (matched file paths with match counts).
    pub output_mode: Option<GrepOutputMode>,
    /// Maximum matching lines rendered per file in content mode (default 20 across directories/globs, 200 for a single exact file; max 500).
    #[schemars(range(min = 1, max = 500))]
    pub max_matches_per_file: Option<usize>,
    /// First source line eligible to match. Only valid for one exact file and defaults to 1.
    #[schemars(range(min = 1))]
    pub start_line: Option<usize>,
    /// Continue a previous page. When present, omit all other fields.
    #[schemars(length(min = 1))]
    pub cursor: Option<String>,
}
#[derive(Debug, Deserialize, JsonSchema, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub enum SearchSyntax {
    Literal,
    Regex,
}
#[derive(Debug, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FileGrepOutput {
    pub files: Vec<FileGrepFile>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub output_mode: Option<GrepOutputMode>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub next_cursor: Option<String>,
}
#[derive(Clone, Debug, Serialize, JsonSchema)]
#[serde(rename_all = "camelCase")]
pub struct FileGrepFile {
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    /// Total matching lines in this file (present when outputMode="count").
    pub match_count: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    /// Present and true when additional matches existed in this file but were not rendered.
    pub truncated: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    /// First omitted matching line; valid as startLine in a subsequent exact-file request.
    pub next_line: Option<usize>,
}
