use std::collections::{BTreeMap, HashSet, VecDeque};
use std::fs::File;
use std::io::{BufRead, BufReader};
use std::path::PathBuf;
use std::sync::Arc;

use regex::RegexBuilder;

use crate::instance::sandbox::path::ResolvedPath;
use crate::tool::file::FileToolState;
use crate::tool::file::model::{
    FileGrepFile, FileGrepInput, FileGrepOutput, GrepOutputMode, SearchSyntax,
};
use crate::tool::file::resolve_existing;
use crate::tool::file::search::DiscoveryCursor;
use crate::tool::file::state::{FULL_SNAPSHOT_LIMIT, TextFile, TextMetadata};
use crate::tool::{ToolCall, ToolCapability, ToolCatalogEntry, ToolError, ToolHandler, ToolName};

const FILES_PER_PAGE: usize = 20;
const SUMMARY_FILES_PER_PAGE: usize = 200;
const DEFAULT_SUMMARY_PAGE_BYTES: usize = 5 * 1024;
const MATCHES_PER_FILE: usize = 20;
const SINGLE_FILE_MATCHES: usize = 200;
const MAX_MATCHES_PER_FILE: usize = 500;
const MAX_RENDERED_LINE_BYTES: usize = 4096;
const MAX_SERIALIZED_OUTPUT_BYTES: usize = 1024 * 1024;

pub struct FileGrepTool {
    name: ToolName,
    state: Arc<FileToolState>,
}

#[derive(Clone)]
struct MatchedFile {
    output: FileGrepFile,
    resolved: ResolvedPath,
    metadata: Option<TextMetadata>,
    seen: Vec<usize>,
    ordinal: u64,
}

#[derive(Clone)]
struct PendingFile {
    path: String,
    resolved: ResolvedPath,
}

#[derive(Clone)]
struct SearchGroup {
    discovery: DiscoveryCursor,
    exhausted: bool,
}

#[derive(Clone)]
pub(crate) struct GrepContinuation {
    groups: Vec<SearchGroup>,
    next_group: usize,
    seen_candidates: HashSet<PathBuf>,
    pending: Option<PendingFile>,
    strict_single_file: bool,
    output_mode: GrepOutputMode,
    per_file: usize,
    matcher: regex::Regex,
    context: Option<usize>,
    start_line: usize,
}

enum PreparedSearchSnapshot {
    Full {
        path: PathBuf,
        text: TextFile,
        seen: Vec<usize>,
        ordinal: u64,
    },
    Sparse {
        path: PathBuf,
        metadata: TextMetadata,
        seen: Vec<usize>,
        ordinal: u64,
    },
}

impl FileGrepTool {
    pub fn new(state: Arc<FileToolState>) -> Self {
        Self {
            name: ToolName::parse("file_grep").unwrap(),
            state,
        }
    }
}
impl ToolHandler for FileGrepTool {
    fn name(&self) -> &ToolName {
        &self.name
    }
    fn catalog_entry(&self) -> ToolCatalogEntry {
        crate::tool::contract::catalog_entry_with_meta::<FileGrepInput, FileGrepOutput>(
            &self.name,
            "Search text across files, directories, or globs. Returned lines establish file_edit coverage. Continue per-file truncation with startLine and traversal pages with cursor alone.".to_string(),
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
                        "caseSensitive": "Case-sensitive matching (defaults to true).",
                        "cursor": "Continuation cursor; when set, omit query fields.",
                        "gitignore": "Respect .gitignore/.ignore rules (defaults to true).",
                        "hidden": "Include hidden files (defaults to true).",
                        "maxMatchesPerFile": "Max matches per file in content mode (1-500).",
                        "outputMode": "content (default, matching lines), files (file paths only), or count (file paths with match counts).",
                        "pattern": "Required without cursor.",
                        "startLine": "Single exact file only.",
                        "syntax": "Defaults to regex."
                    },
                    "title": "Grep files"
                }}
            }),
        )
    }
    fn call(&self, call: ToolCall) -> Result<serde_json::Value, ToolError> {
        call.check_cancelled()?;
        if call.stateless {
            crate::tool::file::authorize(
                &call,
                crate::instance::sandbox::path::PathNamespace::Absolute,
                false,
            )?;
        }
        let input: FileGrepInput = call.parse_params()?;
        let (mut continuation, source_cursor) =
            if let Some(cursor) = input.cursor.filter(|cursor| !cursor.is_empty()) {
                if input.pattern.is_some()
                    || input.paths.is_some()
                    || input.syntax.is_some()
                    || input.case_sensitive.is_some()
                    || input.hidden.is_some()
                    || input.gitignore.is_some()
                    || input.context.is_some()
                    || input.output_mode.is_some()
                    || input.max_matches_per_file.is_some()
                    || input.start_line.is_some()
                {
                    return Err(ToolError::new(
                        "tool.invalidArguments",
                        "cursor must be provided alone when continuing file_grep",
                    ));
                }
                let continuation = self
                    .state
                    .grep_cursors
                    .lock()
                    .unwrap()
                    .resolve(&call, &cursor)?;
                (continuation, Some(cursor))
            } else {
                let pattern = input.pattern.ok_or_else(|| {
                    ToolError::new(
                        "tool.invalidArguments",
                        "pattern is required when starting file_grep",
                    )
                })?;
                if pattern.is_empty() {
                    return Err(ToolError::new(
                        "tool.invalidArguments",
                        "pattern cannot be empty",
                    ));
                }
                if call.stateless && input.paths.is_none() {
                    return Err(ToolError::new(
                        "tool.invalidArguments",
                        "absolute paths are required when starting stateless file_grep",
                    ));
                }
                let paths = input.paths.unwrap_or_else(|| vec!["./".to_string()]);
                if paths.is_empty() {
                    return Err(ToolError::new(
                        "tool.invalidArguments",
                        "paths must contain at least one path when provided",
                    ));
                }
                let case_sensitive = input.case_sensitive.unwrap_or(true);
                let (expression, fallback_literal) = match input.syntax {
                    Some(SearchSyntax::Literal) => (regex::escape(&pattern), false),
                    Some(SearchSyntax::Regex) => (pattern.clone(), false),
                    None => (pattern.clone(), true),
                };
                let matcher = match RegexBuilder::new(&expression)
                    .case_insensitive(!case_sensitive)
                    .build()
                {
                    Ok(matcher) => matcher,
                    Err(_) if fallback_literal => RegexBuilder::new(&regex::escape(&pattern))
                        .case_insensitive(!case_sensitive)
                        .build()
                        .map_err(|error| ToolError::new("file.invalidRegex", error.to_string()))?,
                    Err(error) => {
                        return Err(ToolError::new("file.invalidRegex", error.to_string()));
                    }
                };
                let hidden = input.hidden.unwrap_or(true);
                let gitignore = input.gitignore.unwrap_or(true);
                let context = input.context;
                if context.is_some_and(|value| value > 20) {
                    return Err(ToolError::new(
                        "tool.invalidArguments",
                        "context cannot exceed 20",
                    ));
                }
                let single_exact_file = is_single_exact_file(&call, &paths)?;
                let start_line = input.start_line.unwrap_or(1);
                if start_line > 1 && !single_exact_file {
                    return Err(ToolError::new(
                        "tool.invalidArguments",
                        "startLine is only valid when paths contains one exact file",
                    ));
                }
                let output_mode = input.output_mode.unwrap_or_default();
                if let Some(max_matches) = input.max_matches_per_file
                    && (max_matches == 0 || max_matches > MAX_MATCHES_PER_FILE)
                {
                    return Err(ToolError::new(
                        "tool.invalidArguments",
                        "maxMatchesPerFile must be between 1 and 500",
                    ));
                }
                let groups = paths
                    .iter()
                    .map(|path| {
                        DiscoveryCursor::new(&call, std::slice::from_ref(path), hidden, gitignore)
                            .map(|discovery| SearchGroup {
                                discovery,
                                exhausted: false,
                            })
                    })
                    .collect::<Result<Vec<_>, _>>()?;
                let per_file = input.max_matches_per_file.unwrap_or(if single_exact_file {
                    SINGLE_FILE_MATCHES
                } else {
                    MATCHES_PER_FILE
                });
                (
                    GrepContinuation {
                        groups,
                        next_group: 0,
                        seen_candidates: HashSet::new(),
                        pending: None,
                        strict_single_file: single_exact_file,
                        output_mode,
                        per_file,
                        matcher,
                        context,
                        start_line,
                    },
                    None,
                )
            };

        // Apply the model budget before advancing the cursor past a summary entry.
        let (files_per_page, page_limit) = match continuation.output_mode {
            GrepOutputMode::Content => (FILES_PER_PAGE, MAX_SERIALIZED_OUTPUT_BYTES),
            GrepOutputMode::Files | GrepOutputMode::Count => (
                SUMMARY_FILES_PER_PAGE,
                call.grep_page_bytes.unwrap_or(DEFAULT_SUMMARY_PAGE_BYTES).min(MAX_SERIALIZED_OUTPUT_BYTES),
            ),
        };
        let output_mode_field =
            (continuation.output_mode != GrepOutputMode::Content).then_some(continuation.output_mode);

        // Reserve a UUID for the continuation cursor even on the final page.
        let empty_page = FileGrepOutput {
            files: Vec::new(),
            output_mode: output_mode_field,
            next_cursor: Some(uuid::Uuid::nil().to_string()),
        };
        let mut page_bytes = serde_json::to_vec(&empty_page)
            .map_err(|error| ToolError::new("tool.internalError", error.to_string()))?
            .len();
        let mut page = Vec::<MatchedFile>::new();
        while page.len() < files_per_page {
            call.check_cancelled()?;
            let matched = next_page_file(&call, &mut continuation, &self.state)?;
            let Some(file) = matched else {
                break;
            };
            let item_bytes = serde_json::to_vec(&file.output)
                .map_err(|error| ToolError::new("tool.internalError", error.to_string()))?
                .len();
            let candidate_bytes = page_bytes + usize::from(!page.is_empty()) + item_bytes;
            if candidate_bytes > page_limit {
                if page.is_empty() {
                    return Err(ToolError::new(
                        "file.outputTooLarge",
                        "one search result file exceeds the serialized output budget",
                    ));
                }
                continuation.pending = Some(pending_file(file));
                break;
            }
            page_bytes = candidate_bytes;
            page.push(file);
        }

        if page.len() == files_per_page && continuation.pending.is_none() {
            continuation.pending =
                next_matched_file(&call, &mut continuation, &self.state)?.map(pending_file);
        }

        let has_more = continuation.pending.is_some()
            || continuation.groups.iter().any(|group| !group.exhausted);
        let mut returned = Vec::with_capacity(page.len());
        let mut prepared_snapshots = Vec::with_capacity(page.len());
        for matched in page {
            call.check_cancelled()?;
            let Some(matched_metadata) = matched.metadata else {
                returned.push(matched.output);
                continue;
            };
            if call.stateless {
                returned.push(matched.output);
                continue;
            }
            if matched_metadata.total_bytes <= FULL_SNAPSHOT_LIMIT {
                let text = TextFile::read_file(
                    matched
                        .resolved
                        .open_file()
                        .map_err(|error| ToolError::new("file.notFound", error.to_string()))?,
                    &call.cancellation,
                )?;
                if text.revision != matched_metadata.revision {
                    return Err(ToolError::retryable(
                        "file.revisionMismatch",
                        "file changed while search results were being prepared",
                    ));
                }
                prepared_snapshots.push(PreparedSearchSnapshot::Full {
                    path: matched.resolved.canonical.clone(),
                    text,
                    seen: matched.seen,
                    ordinal: matched.ordinal,
                });
            } else {
                let metadata = TextMetadata::inspect_file(
                    matched
                        .resolved
                        .open_file()
                        .map_err(|error| ToolError::new("file.notFound", error.to_string()))?,
                    &call.cancellation,
                )?;
                if metadata.revision != matched_metadata.revision {
                    return Err(ToolError::retryable(
                        "file.revisionMismatch",
                        "file changed while search results were being prepared",
                    ));
                }
                prepared_snapshots.push(PreparedSearchSnapshot::Sparse {
                    path: matched.resolved.canonical.clone(),
                    metadata,
                    seen: matched.seen,
                    ordinal: matched.ordinal,
                });
            }
            returned.push(matched.output);
        }
        if !call.stateless && !prepared_snapshots.is_empty() {
            let mut snapshots = self.state.context_snapshots.lock().unwrap();
            for snapshot in prepared_snapshots {
                match snapshot {
                    PreparedSearchSnapshot::Full {
                        path,
                        text,
                        seen,
                        ordinal,
                    } => snapshots.remember_full(&call.ctx_id, &path, &text, seen, ordinal),
                    PreparedSearchSnapshot::Sparse {
                        path,
                        metadata,
                        seen,
                        ordinal,
                    } => snapshots.remember_sparse(&call.ctx_id, &path, &metadata, seen, ordinal),
                }
            }
        }
        let next_cursor = has_more.then(|| {
            self.state.grep_cursors.lock().unwrap().issue(
                &call,
                continuation,
                source_cursor.clone(),
            )
        });
        crate::tool::contract::serialize(FileGrepOutput {
            files: returned,
            output_mode: output_mode_field,
            next_cursor,
        })
    }
}

fn next_page_file(
    call: &ToolCall,
    continuation: &mut GrepContinuation,
    state: &FileToolState,
) -> Result<Option<MatchedFile>, ToolError> {
    if let Some(pending) = continuation.pending.take()
        && let Some(matched) = refresh_pending_file(call, continuation, pending, state)?
    {
        return Ok(Some(matched));
    }
    next_matched_file(call, continuation, state)
}

fn match_file_entry(
    call: &ToolCall,
    continuation: &GrepContinuation,
    path: String,
    resolved: ResolvedPath,
    state: &FileToolState,
) -> Result<Option<MatchedFile>, ToolError> {
    let opened = resolved
        .open_file()
        .map_err(|error| ToolError::new("file.notFound", error.to_string()))?;
    match continuation.output_mode {
        GrepOutputMode::Files | GrepOutputMode::Count => {
            let stop_after_first = continuation.output_mode == GrepOutputMode::Files;
            let count = match search_stream_count(
                opened,
                &continuation.matcher,
                continuation.start_line,
                stop_after_first,
                &call.cancellation,
            ) {
                Ok(count) => count,
                Err(error)
                    if !continuation.strict_single_file && skippable_search_error(&error) =>
                {
                    return Ok(None);
                }
                Err(error) => return Err(error),
            };
            if count == 0 {
                return Ok(None);
            }
            Ok(Some(MatchedFile {
                output: FileGrepFile {
                    path,
                    content: None,
                    match_count: (continuation.output_mode == GrepOutputMode::Count)
                        .then_some(count),
                    truncated: None,
                    next_line: None,
                },
                resolved,
                metadata: None,
                seen: Vec::new(),
                ordinal: 0,
            }))
        }
        GrepOutputMode::Content => {
            let ordinal = if call.stateless {
                0
            } else {
                state.next_snapshot_ordinal()
            };
            let searched = search_stream(
                opened,
                &continuation.matcher,
                continuation.per_file,
                continuation.context,
                continuation.start_line,
                &call.cancellation,
            );
            let (metadata, matches, shown, next_line) = match searched {
                Ok(result) => result,
                Err(error)
                    if !continuation.strict_single_file && skippable_search_error(&error) =>
                {
                    return Ok(None);
                }
                Err(error) => return Err(error),
            };
            if matches.is_empty() {
                return Ok(None);
            }
            let (body, seen) = format_streamed_content(&matches, &shown);
            Ok(Some(MatchedFile {
                output: FileGrepFile {
                    path,
                    content: Some(body),
                    match_count: None,
                    truncated: next_line.is_some().then_some(true),
                    next_line,
                },
                resolved,
                metadata: Some(metadata),
                seen,
                ordinal,
            }))
        }
    }
}

fn refresh_pending_file(
    call: &ToolCall,
    continuation: &GrepContinuation,
    pending: PendingFile,
    state: &FileToolState,
) -> Result<Option<MatchedFile>, ToolError> {
    match_file_entry(call, continuation, pending.path, pending.resolved, state)
}

fn pending_file(file: MatchedFile) -> PendingFile {
    PendingFile {
        path: file.output.path,
        resolved: file.resolved,
    }
}

fn is_single_exact_file(call: &ToolCall, paths: &[String]) -> Result<bool, ToolError> {
    if paths.len() != 1 || paths[0].contains(['*', '?', '[']) {
        return Ok(false);
    }
    let (_, resolved) = match resolve_existing(call, &paths[0], false) {
        Ok(resolved) => resolved,
        Err(error) if error.code == "file.notFound" => return Ok(false),
        Err(error) => return Err(error),
    };
    Ok(resolved
        .metadata()
        .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?
        .is_file())
}

fn next_matched_file(
    call: &ToolCall,
    continuation: &mut GrepContinuation,
    state: &FileToolState,
) -> Result<Option<MatchedFile>, ToolError> {
    if continuation.groups.is_empty() {
        return Ok(None);
    }
    loop {
        let mut progressed = false;
        for _ in 0..continuation.groups.len() {
            let index = continuation.next_group % continuation.groups.len();
            continuation.next_group = (index + 1) % continuation.groups.len();
            if continuation.groups[index].exhausted {
                continue;
            }
            let candidate = loop {
                match continuation.groups[index].discovery.next(call)? {
                    Some(entry) if entry.entry_type == "file" => break Some(entry),
                    Some(_) => continue,
                    None => {
                        continuation.groups[index].exhausted = true;
                        break None;
                    }
                }
            };
            let Some(entry) = candidate else {
                continue;
            };
            progressed = true;
            if !continuation
                .seen_candidates
                .insert(entry.resolved.canonical.clone())
            {
                continue;
            }
            call.check_cancelled()?;
            if let Some(matched) =
                match_file_entry(call, continuation, entry.display, entry.resolved, state)?
            {
                return Ok(Some(matched));
            }
        }
        if !progressed {
            return Ok(None);
        }
    }
}

fn search_stream_count(
    file: File,
    matcher: &regex::Regex,
    start_line: usize,
    stop_after_first: bool,
    cancellation: &crate::tool::ToolCancellation,
) -> Result<usize, ToolError> {
    let mut reader = BufReader::new(file);
    let mut buffer = Vec::new();
    let mut line_no = 0usize;
    let mut match_count = 0usize;
    let mut first = true;
    loop {
        cancellation.check()?;
        buffer.clear();
        let count = reader
            .read_until(b'\n', &mut buffer)
            .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?;
        if count == 0 {
            break;
        }
        if buffer.contains(&0) {
            return Err(ToolError::new("file.notText", "file contains NUL bytes"));
        }
        let mut content = buffer.as_slice();
        if first && content.starts_with(&[0xEF, 0xBB, 0xBF]) {
            content = &content[3..];
        }
        first = false;
        if content.is_empty() {
            continue;
        }
        line_no += 1;
        let without_lf = content.strip_suffix(b"\n").unwrap_or(content);
        let without_eol = without_lf.strip_suffix(b"\r").unwrap_or(without_lf);
        let line = std::str::from_utf8(without_eol)
            .map_err(|_| ToolError::new("file.notText", "file is not valid UTF-8"))?;
        if line_no >= start_line && matcher.is_match(line) {
            match_count += 1;
            if stop_after_first {
                break;
            }
        }
    }
    Ok(match_count)
}

type SearchStreamResult = (
    TextMetadata,
    Vec<usize>,
    BTreeMap<usize, String>,
    Option<usize>,
);

fn search_stream(
    file: File,
    matcher: &regex::Regex,
    limit: usize,
    context: Option<usize>,
    start_line: usize,
    cancellation: &crate::tool::ToolCancellation,
) -> Result<SearchStreamResult, ToolError> {
    let mut reader = BufReader::new(file);
    let (before, after) = context.map_or((1usize, 3usize), |value| (value, value));
    let mut previous = VecDeque::<(usize, String)>::new();
    let mut shown = BTreeMap::new();
    let mut matches = Vec::new();
    let mut next_line = None;
    let mut pending_after = 0usize;
    let mut buffer = Vec::new();
    let mut line_no = 0usize;
    let mut hasher = blake3::Hasher::new();
    let mut total_bytes = 0usize;
    let mut total_lines = 0usize;
    let mut first = true;
    loop {
        cancellation.check()?;
        buffer.clear();
        let count = reader
            .read_until(b'\n', &mut buffer)
            .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?;
        if count == 0 {
            break;
        }
        hasher.update(&buffer);
        total_bytes += count;
        if buffer.contains(&0) {
            return Err(ToolError::new("file.notText", "file contains NUL bytes"));
        }
        let had_newline = buffer.last() == Some(&b'\n');
        let mut content = buffer.as_slice();
        if first && content.starts_with(&[0xEF, 0xBB, 0xBF]) {
            content = &content[3..];
        }
        first = false;
        if content.is_empty() {
            continue;
        }
        line_no += 1;
        let without_lf = content.strip_suffix(b"\n").unwrap_or(content);
        let without_eol = without_lf.strip_suffix(b"\r").unwrap_or(without_lf);
        let line = std::str::from_utf8(without_eol)
            .map_err(|_| ToolError::new("file.notText", "file is not valid UTF-8"))?
            .to_string();
        if had_newline || !without_eol.is_empty() {
            total_lines += 1;
        }
        if matches.len() < limit {
            let is_match = line_no >= start_line && matcher.is_match(&line);
            if is_match {
                for (number, value) in &previous {
                    shown.entry(*number).or_insert_with(|| value.clone());
                }
                shown.insert(line_no, line.clone());
                matches.push(line_no);
                pending_after = after;
            } else if pending_after > 0 {
                shown.insert(line_no, line.clone());
                pending_after -= 1;
            }
            previous.push_back((line_no, line));
            while previous.len() > before {
                previous.pop_front();
            }
        } else {
            if line_no >= start_line && matcher.is_match(&line) {
                next_line.get_or_insert(line_no);
                pending_after = 0;
            } else if pending_after > 0 {
                shown.insert(line_no, line);
                pending_after -= 1;
            }
        }
    }
    let metadata = TextMetadata {
        revision: hasher.finalize().to_hex().to_string(),
        total_bytes,
        total_lines,
    };
    Ok((metadata, matches, shown, next_line))
}

fn skippable_search_error(error: &ToolError) -> bool {
    matches!(error.code.as_str(), "file.notText" | "file.readFailed")
}

fn format_streamed_content(
    matches: &[usize],
    shown: &BTreeMap<usize, String>,
) -> (String, Vec<usize>) {
    let mut output = Vec::new();
    let mut seen = Vec::new();
    let mut previous = 0usize;
    for (line, raw) in shown {
        if previous > 0 && *line > previous + 1 {
            output.push("...".to_string());
        }
        let (rendered, full) = truncate(raw);
        output.push(format!(
            "{}{line}:{rendered}",
            if matches.contains(line) { '*' } else { ' ' }
        ));
        if full {
            seen.push(*line);
        }
        previous = *line;
    }
    (output.join("\n"), seen)
}

fn truncate(value: &str) -> (String, bool) {
    if value.len() <= MAX_RENDERED_LINE_BYTES {
        return (value.to_string(), true);
    }
    let mut end = MAX_RENDERED_LINE_BYTES;
    while !value.is_char_boundary(end) {
        end -= 1;
    }
    (format!("{}…", &value[..end]), false)
}

#[cfg(test)]
mod tests {
    use super::skippable_search_error;
    use crate::tool::ToolError;

    #[test]
    fn directory_search_never_swallows_cancellation() {
        assert!(skippable_search_error(&ToolError::new(
            "file.notText",
            "binary"
        )));
        assert!(skippable_search_error(&ToolError::new(
            "file.readFailed",
            "unreadable"
        )));
        assert!(!skippable_search_error(&ToolError::new(
            "tool.cancelled",
            "cancelled"
        )));
    }
}
