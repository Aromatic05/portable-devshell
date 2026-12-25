use std::collections::{BTreeSet, HashMap};
use std::fs;
use std::io::Read;
use std::ops::ControlFlow;
use std::path::Path;

use crate::ToolError;
use crate::unix_time_millis;

pub const FULL_SNAPSHOT_LIMIT: usize = 4 * 1024 * 1024;
pub const MAX_SCANNED_LINE_BYTES: usize = FULL_SNAPSHOT_LIMIT;
const STREAM_CHUNK_BYTES: usize = 64 * 1024;

#[derive(Clone)]
pub struct TextFile {
    pub bom: bool,
    pub final_newline: bool,
    pub line_ending: &'static str,
    pub lines: Vec<String>,
    pub revision: String,
    pub total_bytes: usize,
}

#[derive(Clone, Debug)]
pub struct TextMetadata {
    pub revision: String,
    pub total_bytes: usize,
    pub total_lines: usize,
}

#[derive(Clone, Copy, Debug)]
pub struct TextFormat {
    pub bom: bool,
    pub final_newline: bool,
    pub line_ending: &'static str,
}

#[derive(Clone, Debug)]
pub struct TextInspection {
    pub metadata: TextMetadata,
    pub format: TextFormat,
}

#[derive(Debug)]
pub struct SelectedLines {
    pub lines: Vec<(usize, String)>,
    pub next_line: Option<usize>,
    pub metadata: TextMetadata,
}

#[derive(Clone, Debug)]
pub enum SnapshotContent {
    Full(String),
    Sparse,
}

#[derive(Clone, Debug)]
pub struct ContextFileSnapshot {
    pub canonical_path: String,
    pub revision: String,
    pub seen_lines: BTreeSet<usize>,
    pub total_lines: usize,
    pub content: SnapshotContent,
    pub ordinal: u64,
    pub last_accessed_at_ms: u128,
}

#[derive(Default)]
pub struct ContextSnapshotStore {
    latest: HashMap<(String, String), ContextFileSnapshot>,
}

impl ContextSnapshotStore {
    pub fn remember_full(
        &mut self,
        ctx_id: &str,
        path: &Path,
        text: &TextFile,
        seen_lines: impl IntoIterator<Item = usize>,
        ordinal: u64,
    ) {
        self.remember(
            ctx_id,
            path,
            text.revision.clone(),
            text.lines.len(),
            SnapshotContent::Full(text.normalized()),
            seen_lines,
            ordinal,
        );
    }

    pub fn remember_sparse(
        &mut self,
        ctx_id: &str,
        path: &Path,
        metadata: &TextMetadata,
        seen_lines: impl IntoIterator<Item = usize>,
        ordinal: u64,
    ) {
        self.remember(
            ctx_id,
            path,
            metadata.revision.clone(),
            metadata.total_lines,
            SnapshotContent::Sparse,
            seen_lines,
            ordinal,
        );
    }

    #[allow(clippy::too_many_arguments)]
    fn remember(
        &mut self,
        ctx_id: &str,
        path: &Path,
        revision: String,
        total_lines: usize,
        content: SnapshotContent,
        seen_lines: impl IntoIterator<Item = usize>,
        ordinal: u64,
    ) {
        let canonical_path = path.display().to_string();
        let key = (ctx_id.to_string(), canonical_path.clone());
        let seen_lines = seen_lines.into_iter().collect::<BTreeSet<_>>();
        let now = unix_time_millis();

        if let Some(current) = self.latest.get_mut(&key) {
            if current.revision == revision {
                current.seen_lines.extend(seen_lines);
                current.last_accessed_at_ms = now;
                if ordinal >= current.ordinal {
                    current.ordinal = ordinal;
                    current.total_lines = total_lines;
                    // A sparse shell observation of the same revision may
                    // add coverage, but must not discard a fuller file_read.
                    if matches!(content, SnapshotContent::Full(_))
                        || matches!(current.content, SnapshotContent::Sparse)
                    {
                        current.content = content;
                    }
                }
                return;
            }
            if ordinal < current.ordinal {
                return;
            }
        }

        self.latest.insert(
            key,
            ContextFileSnapshot {
                canonical_path,
                revision,
                seen_lines,
                total_lines,
                content,
                ordinal,
                last_accessed_at_ms: now,
            },
        );
        self.evict();
    }

    pub fn latest_for_path(
        &mut self,
        ctx_id: &str,
        path: &Path,
    ) -> Result<ContextFileSnapshot, ToolError> {
        let key = (ctx_id.to_string(), path.display().to_string());
        let snapshot = self.latest.get_mut(&key).ok_or_else(|| {
            ToolError::retryable(
                "file.snapshotRequired",
                "file must be read or searched in this context before editing",
            )
            .with_details(serde_json::json!({ "path": path.display().to_string() }))
        })?;
        snapshot.last_accessed_at_ms = unix_time_millis();
        Ok(snapshot.clone())
    }

    pub fn migrate_path(&mut self, ctx_id: &str, source: &Path, target: &Path) {
        let source_key = (ctx_id.to_string(), source.display().to_string());
        let target_key = (ctx_id.to_string(), target.display().to_string());
        self.latest.remove(&target_key);
        if let Some(mut snapshot) = self.latest.remove(&source_key) {
            snapshot.canonical_path = target.display().to_string();
            snapshot.last_accessed_at_ms = unix_time_millis();
            self.latest.insert(target_key, snapshot);
        }
    }

    pub fn remove_path(&mut self, ctx_id: &str, path: &Path) {
        self.latest
            .remove(&(ctx_id.to_string(), path.display().to_string()));
    }

    fn evict(&mut self) {
        const MAX_CONTEXT_SNAPSHOTS: usize = 512;
        while self.latest.len() > MAX_CONTEXT_SNAPSHOTS {
            let Some(oldest) = self
                .latest
                .iter()
                .min_by_key(|(_, snapshot)| snapshot.last_accessed_at_ms)
                .map(|(key, _)| key.clone())
            else {
                break;
            };
            self.latest.remove(&oldest);
        }
    }
}

#[derive(Default)]
struct Utf8StreamValidator {
    pending: [u8; 4],
    pending_len: usize,
}

impl Utf8StreamValidator {
    fn push(&mut self, mut bytes: &[u8]) -> Result<(), ToolError> {
        if bytes.is_empty() {
            return Ok(());
        }
        if self.pending_len > 0 {
            let need = 4 - self.pending_len;
            let take = need.min(bytes.len());
            self.pending[self.pending_len..self.pending_len + take].copy_from_slice(&bytes[..take]);
            let combined_len = self.pending_len + take;
            match std::str::from_utf8(&self.pending[..combined_len]) {
                Ok(_) => {
                    bytes = &bytes[take..];
                    self.pending_len = 0;
                }
                Err(error) => {
                    if error.valid_up_to() >= self.pending_len {
                        let consumed_from_bytes = error.valid_up_to() - self.pending_len;
                        bytes = &bytes[consumed_from_bytes..];
                        self.pending_len = 0;
                    } else if error.error_len().is_some() {
                        return Err(ToolError::new("file.notText", "file is not valid UTF-8"));
                    } else {
                        self.pending_len = combined_len;
                        return Ok(());
                    }
                }
            }
        }
        match std::str::from_utf8(bytes) {
            Ok(_) => Ok(()),
            Err(error) => {
                if error.error_len().is_some() {
                    return Err(ToolError::new("file.notText", "file is not valid UTF-8"));
                }
                let rem = &bytes[error.valid_up_to()..];
                self.pending[..rem.len()].copy_from_slice(rem);
                self.pending_len = rem.len();
                Ok(())
            }
        }
    }

    fn finish(&self) -> Result<(), ToolError> {
        if self.pending_len != 0 {
            return Err(ToolError::new("file.notText", "file is not valid UTF-8"));
        }
        Ok(())
    }
}

struct BomFilter {
    buf: [u8; 3],
    len: usize,
    done: bool,
    bom: bool,
}

impl BomFilter {
    fn new() -> Self {
        Self {
            buf: [0; 3],
            len: 0,
            done: false,
            bom: false,
        }
    }

    fn feed<'a>(&mut self, chunk: &'a [u8]) -> (Option<[u8; 3]>, usize, &'a [u8]) {
        if self.done {
            return (None, 0, chunk);
        }
        let need = 3 - self.len;
        let take = need.min(chunk.len());
        self.buf[self.len..self.len + take].copy_from_slice(&chunk[..take]);
        self.len += take;
        if self.len < 3 {
            return (None, 0, &[]);
        }
        self.done = true;
        if self.buf == [0xEF, 0xBB, 0xBF] {
            self.bom = true;
            (None, 0, &chunk[take..])
        } else {
            (Some(self.buf), 3, &chunk[take..])
        }
    }

    fn finish(&mut self) -> Option<([u8; 3], usize)> {
        if self.done || self.len == 0 {
            self.done = true;
            return None;
        }
        self.done = true;
        Some((self.buf, self.len))
    }
}

fn stream_text_chunks(
    mut file: impl Read,
    cancellation: &crate::ToolCancellation,
    mut on_event: impl FnMut(Option<&[u8]>) -> Result<ControlFlow<()>, ToolError>,
) -> Result<(String, usize, bool), ToolError> {
    let mut hasher = blake3::Hasher::new();
    let mut utf8 = Utf8StreamValidator::default();
    let mut bom_filter = BomFilter::new();
    let mut total_bytes = 0usize;
    let mut chunk = [0u8; STREAM_CHUNK_BYTES];
    let mut stopped_early = false;

    loop {
        cancellation.check()?;
        let count = file
            .read(&mut chunk)
            .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?;
        if count == 0 {
            break;
        }
        let raw = &chunk[..count];
        hasher.update(raw);
        total_bytes = total_bytes.saturating_add(count);
        if raw.contains(&0) {
            return Err(ToolError::new("file.notText", "file contains NUL bytes"));
        }
        let (prefix, prefix_len, rest) = bom_filter.feed(raw);
        if let Some(prefix) = prefix {
            let slice = &prefix[..prefix_len];
            utf8.push(slice)?;
            if matches!(on_event(Some(slice))?, ControlFlow::Break(())) {
                stopped_early = true;
                break;
            }
        }
        if !rest.is_empty() {
            utf8.push(rest)?;
            if matches!(on_event(Some(rest))?, ControlFlow::Break(())) {
                stopped_early = true;
                break;
            }
        }
    }

    if !stopped_early {
        if let Some((prefix, prefix_len)) = bom_filter.finish() {
            let slice = &prefix[..prefix_len];
            utf8.push(slice)?;
            if matches!(on_event(Some(slice))?, ControlFlow::Break(())) {
                stopped_early = true;
            }
        }
        if !stopped_early {
            utf8.finish()?;
            let _ = on_event(None)?;
        }
    }

    Ok((
        hasher.finalize().to_hex().to_string(),
        total_bytes,
        bom_filter.bom,
    ))
}

impl TextMetadata {
    pub fn inspect_file(
        file: impl Read,
        cancellation: &crate::ToolCancellation,
    ) -> Result<Self, ToolError> {
        Ok(TextInspection::inspect_file(file, cancellation)?.metadata)
    }

    pub fn read_selected_file(
        file: impl Read,
        ranges: &[(usize, usize)],
        max_rendered_bytes: usize,
        cancellation: &crate::ToolCancellation,
    ) -> Result<SelectedLines, ToolError> {
        let mut line_buf = Vec::<u8>::new();
        let mut range_index = 0usize;
        let mut rendered_bytes = 0usize;
        let mut lines = Vec::<(usize, String)>::new();
        let mut next_line: Option<usize> = None;
        let mut total_lines = 0usize;
        let mut pending_cr = false;
        let mut line_has_content = false;
        let mut line_overflowed = false;

        let is_selected = |line_no: usize, range_index: &mut usize, next_line: Option<usize>| {
            while *range_index < ranges.len() && line_no > ranges[*range_index].1 {
                *range_index += 1;
            }
            if next_line.is_some() || *range_index >= ranges.len() {
                return false;
            }
            let (start, end) = ranges[*range_index];
            line_no >= start && line_no <= end
        };

        let finish_line = |line_buf: &mut Vec<u8>,
                           line_has_content: &mut bool,
                           line_overflowed: &mut bool,
                           total_lines: &mut usize,
                           range_index: &mut usize,
                           rendered_bytes: &mut usize,
                           lines: &mut Vec<(usize, String)>,
                           next_line: &mut Option<usize>|
         -> Result<(), ToolError> {
            *total_lines += 1;
            let line_no = *total_lines;
            let selected = is_selected(line_no, range_index, *next_line);
            if selected {
                if *line_overflowed {
                    if lines.is_empty() {
                        return Err(ToolError::new(
                            "file.lineTooLarge",
                            "one selected line exceeds the file_read output byte limit",
                        ));
                    }
                    *next_line = Some(line_no);
                } else {
                    let text = std::str::from_utf8(line_buf)
                        .map_err(|_| ToolError::new("file.notText", "file is not valid UTF-8"))?;
                    let line_bytes =
                        line_no.to_string().len() + 1 + text.len() + usize::from(!lines.is_empty());
                    if *rendered_bytes + line_bytes > max_rendered_bytes {
                        if lines.is_empty() {
                            return Err(ToolError::new(
                                "file.lineTooLarge",
                                "one selected line exceeds the file_read output byte limit",
                            ));
                        }
                        *next_line = Some(line_no);
                    } else {
                        *rendered_bytes += line_bytes;
                        lines.push((line_no, text.to_string()));
                    }
                }
            }
            line_buf.clear();
            *line_has_content = false;
            *line_overflowed = false;
            Ok(())
        };

        let (revision, total_bytes, _) = stream_text_chunks(file, cancellation, |event| {
            let Some(bytes) = event else {
                if pending_cr || line_has_content {
                    pending_cr = false;
                    finish_line(
                        &mut line_buf,
                        &mut line_has_content,
                        &mut line_overflowed,
                        &mut total_lines,
                        &mut range_index,
                        &mut rendered_bytes,
                        &mut lines,
                        &mut next_line,
                    )?;
                }
                return Ok(ControlFlow::Continue(()));
            };
            let mut offset = 0usize;
            while offset < bytes.len() {
                if pending_cr {
                    pending_cr = false;
                    if bytes[offset] == b'\n' {
                        offset += 1;
                        finish_line(
                            &mut line_buf,
                            &mut line_has_content,
                            &mut line_overflowed,
                            &mut total_lines,
                            &mut range_index,
                            &mut rendered_bytes,
                            &mut lines,
                            &mut next_line,
                        )?;
                        continue;
                    }
                    finish_line(
                        &mut line_buf,
                        &mut line_has_content,
                        &mut line_overflowed,
                        &mut total_lines,
                        &mut range_index,
                        &mut rendered_bytes,
                        &mut lines,
                        &mut next_line,
                    )?;
                }
                let rest = &bytes[offset..];
                let eol_pos = rest.iter().position(|b| *b == b'\n' || *b == b'\r');
                let segment_end = eol_pos.unwrap_or(rest.len());
                if segment_end > 0 {
                    let segment = &rest[..segment_end];
                    line_has_content = true;
                    let current_line_no = total_lines + 1;
                    if is_selected(current_line_no, &mut range_index, next_line) && !line_overflowed
                    {
                        if line_buf.len().saturating_add(segment.len()) > max_rendered_bytes {
                            line_buf.clear();
                            line_overflowed = true;
                            if lines.is_empty() {
                                return Err(ToolError::new(
                                    "file.lineTooLarge",
                                    "one selected line exceeds the file_read output byte limit",
                                ));
                            }
                        } else {
                            line_buf.extend_from_slice(segment);
                        }
                    }
                    offset += segment_end;
                }
                if let Some(pos) = eol_pos {
                    let delim = rest[pos];
                    offset += 1;
                    if delim == b'\r' {
                        pending_cr = true;
                    } else {
                        finish_line(
                            &mut line_buf,
                            &mut line_has_content,
                            &mut line_overflowed,
                            &mut total_lines,
                            &mut range_index,
                            &mut rendered_bytes,
                            &mut lines,
                            &mut next_line,
                        )?;
                    }
                }
            }
            Ok(ControlFlow::Continue(()))
        })?;

        Ok(SelectedLines {
            lines,
            next_line,
            metadata: TextMetadata {
                revision,
                total_bytes,
                total_lines,
            },
        })
    }
}

impl TextInspection {
    pub fn inspect_file(
        file: impl Read,
        cancellation: &crate::ToolCancellation,
    ) -> Result<Self, ToolError> {
        let mut total_lines = 0usize;
        let mut line_ending: Option<&'static str> = None;
        let mut pending_cr = false;
        let mut line_has_content = false;
        let mut final_newline = false;

        let (revision, total_bytes, bom) = stream_text_chunks(file, cancellation, |event| {
            let Some(bytes) = event else {
                if pending_cr {
                    total_lines += 1;
                    final_newline = true;
                } else if line_has_content {
                    total_lines += 1;
                    final_newline = false;
                } else {
                    final_newline = total_lines > 0;
                }
                return Ok(ControlFlow::Continue(()));
            };
            for &byte in bytes {
                match byte {
                    b'\r' => {
                        if pending_cr {
                            total_lines += 1;
                            line_has_content = false;
                        }
                        pending_cr = true;
                    }
                    b'\n' => {
                        if pending_cr {
                            if line_ending.is_none() {
                                line_ending = Some("\r\n");
                            }
                            pending_cr = false;
                        } else if line_ending.is_none() {
                            line_ending = Some("\n");
                        }
                        total_lines += 1;
                        line_has_content = false;
                    }
                    _ => {
                        if pending_cr {
                            pending_cr = false;
                            total_lines += 1;
                        }
                        line_has_content = true;
                    }
                }
            }
            Ok(ControlFlow::Continue(()))
        })?;

        Ok(Self {
            metadata: TextMetadata {
                revision,
                total_bytes,
                total_lines,
            },
            format: TextFormat {
                bom,
                final_newline,
                line_ending: line_ending.unwrap_or("\n"),
            },
        })
    }
}

pub fn scan_text_lines_with_limit(
    file: fs::File,
    max_line_bytes: usize,
    cancellation: &crate::ToolCancellation,
    mut visit: impl FnMut(usize, &str) -> Result<ControlFlow<()>, ToolError>,
) -> Result<TextInspection, ToolError> {
    let mut line_buf = Vec::<u8>::new();
    let mut total_lines = 0usize;
    let mut line_ending: Option<&'static str> = None;
    let mut pending_cr = false;
    let mut line_has_content = false;
    let mut final_newline = false;

    let mut emit_line = |line_buf: &mut Vec<u8>,
                         line_has_content: &mut bool,
                         total_lines: &mut usize|
     -> Result<ControlFlow<()>, ToolError> {
        *total_lines += 1;
        let text = std::str::from_utf8(line_buf)
            .map_err(|_| ToolError::new("file.notText", "file is not valid UTF-8"))?;
        let flow = visit(*total_lines, text)?;
        line_buf.clear();
        *line_has_content = false;
        Ok(flow)
    };

    let (revision, total_bytes, bom) = stream_text_chunks(file, cancellation, |event| {
        let Some(bytes) = event else {
            if pending_cr {
                pending_cr = false;
                final_newline = true;
                let _ = emit_line(&mut line_buf, &mut line_has_content, &mut total_lines)?;
            } else if line_has_content {
                final_newline = false;
                let _ = emit_line(&mut line_buf, &mut line_has_content, &mut total_lines)?;
            } else {
                final_newline = total_lines > 0;
            }
            return Ok(ControlFlow::Continue(()));
        };
        let mut offset = 0usize;
        while offset < bytes.len() {
            if pending_cr {
                pending_cr = false;
                if bytes[offset] == b'\n' {
                    if line_ending.is_none() {
                        line_ending = Some("\r\n");
                    }
                    offset += 1;
                }
                if matches!(
                    emit_line(&mut line_buf, &mut line_has_content, &mut total_lines)?,
                    ControlFlow::Break(())
                ) {
                    return Ok(ControlFlow::Break(()));
                }
                continue;
            }
            let rest = &bytes[offset..];
            let eol_pos = rest.iter().position(|b| *b == b'\n' || *b == b'\r');
            let segment_end = eol_pos.unwrap_or(rest.len());
            if segment_end > 0 {
                let segment = &rest[..segment_end];
                line_has_content = true;
                if line_buf.len().saturating_add(segment.len()) > max_line_bytes {
                    return Err(ToolError::new(
                        "file.lineTooLarge",
                        format!(
                            "file contains a line exceeding the maximum scanned line size of {max_line_bytes} bytes"
                        ),
                    ));
                }
                line_buf.extend_from_slice(segment);
                offset += segment_end;
            }
            if let Some(pos) = eol_pos {
                let delim = rest[pos];
                offset += 1;
                if delim == b'\r' {
                    pending_cr = true;
                } else {
                    if line_ending.is_none() {
                        line_ending = Some("\n");
                    }
                    if matches!(
                        emit_line(&mut line_buf, &mut line_has_content, &mut total_lines)?,
                        ControlFlow::Break(())
                    ) {
                        return Ok(ControlFlow::Break(()));
                    }
                }
            }
        }
        Ok(ControlFlow::Continue(()))
    })?;

    Ok(TextInspection {
        metadata: TextMetadata {
            revision,
            total_bytes,
            total_lines,
        },
        format: TextFormat {
            bom,
            final_newline,
            line_ending: line_ending.unwrap_or("\n"),
        },
    })
}

pub fn scan_text_lines(
    file: fs::File,
    cancellation: &crate::ToolCancellation,
    mut visit: impl FnMut(usize, &str) -> Result<(), ToolError>,
) -> Result<TextInspection, ToolError> {
    scan_text_lines_with_limit(
        file,
        MAX_SCANNED_LINE_BYTES,
        cancellation,
        |line_no, text| {
            visit(line_no, text)?;
            Ok(ControlFlow::Continue(()))
        },
    )
}

impl TextFile {
    pub fn read_file(
        mut file: impl Read,
        cancellation: &crate::ToolCancellation,
    ) -> Result<Self, ToolError> {
        let mut bytes = Vec::new();
        let mut buffer = [0u8; 64 * 1024];
        loop {
            cancellation.check()?;
            let count = file
                .read(&mut buffer)
                .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?;
            if count == 0 {
                break;
            }
            bytes.extend_from_slice(&buffer[..count]);
        }
        Self::from_bytes(&bytes)
    }

    pub fn from_bytes(bytes: &[u8]) -> Result<Self, ToolError> {
        if bytes.contains(&0) {
            return Err(ToolError::new("file.notText", "file contains NUL bytes"));
        }
        let revision = blake3::hash(bytes).to_hex().to_string();
        let bom = bytes.starts_with(&[0xEF, 0xBB, 0xBF]);
        let content = std::str::from_utf8(if bom { &bytes[3..] } else { bytes })
            .map_err(|_| ToolError::new("file.notText", "file is not valid UTF-8"))?;
        let line_ending = content
            .find('\n')
            .map(|index| {
                if index > 0 && content.as_bytes()[index - 1] == b'\r' {
                    "\r\n"
                } else {
                    "\n"
                }
            })
            .unwrap_or("\n");
        let final_newline = content.ends_with('\n') || content.ends_with('\r');
        let normalized = content.replace("\r\n", "\n").replace('\r', "\n");
        let body = normalized.strip_suffix('\n').unwrap_or(&normalized);
        let lines = if normalized.is_empty() {
            Vec::new()
        } else {
            body.split('\n').map(ToOwned::to_owned).collect()
        };
        Ok(Self {
            bom,
            final_newline,
            line_ending,
            lines,
            revision,
            total_bytes: bytes.len(),
        })
    }

    pub fn metadata(&self) -> TextMetadata {
        TextMetadata {
            revision: self.revision.clone(),
            total_bytes: self.total_bytes,
            total_lines: self.lines.len(),
        }
    }

    pub fn select_lines(
        &self,
        ranges: &[(usize, usize)],
        max_rendered_bytes: usize,
    ) -> Result<SelectedLines, ToolError> {
        let mut rendered_bytes = 0usize;
        let mut lines = Vec::<(usize, String)>::new();
        let mut next_line = None;
        'outer: for &(start, end) in ranges {
            for line_no in start..=end {
                let Some(text) = line_no.checked_sub(1).and_then(|idx| self.lines.get(idx)) else {
                    continue;
                };
                let line_bytes =
                    line_no.to_string().len() + 1 + text.len() + usize::from(!lines.is_empty());
                if rendered_bytes + line_bytes > max_rendered_bytes {
                    if lines.is_empty() {
                        return Err(ToolError::new(
                            "file.lineTooLarge",
                            "one selected line exceeds the file_read output byte limit",
                        ));
                    }
                    next_line = Some(line_no);
                    break 'outer;
                }
                rendered_bytes += line_bytes;
                lines.push((line_no, text.clone()));
            }
        }
        Ok(SelectedLines {
            lines,
            next_line,
            metadata: self.metadata(),
        })
    }

    pub fn from_normalized(source: &TextFile, normalized: &str) -> Result<Self, ToolError> {
        Self::from_normalized_format(
            TextFormat {
                bom: source.bom,
                final_newline: source.final_newline,
                line_ending: source.line_ending,
            },
            normalized,
        )
    }

    pub fn from_normalized_format(format: TextFormat, normalized: &str) -> Result<Self, ToolError> {
        if normalized.contains('\0') {
            return Err(ToolError::new(
                "file.notText",
                "content cannot contain NUL bytes",
            ));
        }
        let final_newline = normalized.ends_with('\n');
        let body = normalized.strip_suffix('\n').unwrap_or(normalized);
        let lines = if normalized.is_empty() {
            Vec::new()
        } else {
            body.split('\n').map(ToOwned::to_owned).collect()
        };
        let mut text = Self {
            bom: format.bom,
            final_newline,
            line_ending: format.line_ending,
            lines,
            revision: String::new(),
            total_bytes: 0,
        };
        let encoded = text.encoded();
        text.revision = blake3::hash(&encoded).to_hex().to_string();
        text.total_bytes = encoded.len();
        Ok(text)
    }

    pub fn normalized(&self) -> String {
        let mut result = self.lines.join("\n");
        if self.final_newline && !self.lines.is_empty() {
            result.push('\n');
        }
        result
    }

    pub fn encoded(&self) -> Vec<u8> {
        let mut text = self.normalized();
        if self.line_ending == "\r\n" {
            text = text.replace('\n', "\r\n");
        }
        let mut result = if self.bom {
            vec![0xEF, 0xBB, 0xBF]
        } else {
            Vec::new()
        };
        result.extend_from_slice(text.as_bytes());
        result
    }
}
#[cfg(test)]
#[path = "state_tests.rs"]
mod tests;

pub mod cursor {
    use std::num::NonZeroUsize;

    use lru::LruCache;
    use uuid::Uuid;

    use crate::ToolCall;
    use crate::ToolError;

    const MAX_CURSORS: usize = 128;

    #[derive(Clone)]
    struct Cursor<T> {
        state: T,
        ctx_id: String,
        workspace: std::path::PathBuf,
        parent: Option<String>,
    }

    pub struct CursorStore<T> {
        cursors: LruCache<String, Cursor<T>>,
    }

    impl<T> Default for CursorStore<T> {
        fn default() -> Self {
            Self {
                cursors: LruCache::new(NonZeroUsize::new(MAX_CURSORS).unwrap()),
            }
        }
    }

    impl<T: Clone> CursorStore<T> {
        pub fn issue(&mut self, call: &ToolCall, state: T, parent: Option<String>) -> String {
            let id = Uuid::new_v4().to_string();
            self.cursors.put(
                id.clone(),
                Cursor {
                    state,
                    ctx_id: call.ctx_id.clone(),
                    workspace: call.workspace.clone(),
                    parent,
                },
            );
            id
        }

        pub fn resolve(&mut self, call: &ToolCall, id: &str) -> Result<T, ToolError> {
            let (state, parent) = {
                let cursor = self.cursors.get(id).ok_or_else(|| {
                    ToolError::new(
                        "file.invalidCursor",
                        "cursor expired, was evicted, or belongs to an earlier worker process; rerun the original query",
                    )
                })?;
                if cursor.ctx_id != call.ctx_id || cursor.workspace != call.workspace {
                    return Err(ToolError::new(
                        "file.invalidCursor",
                        "cursor belongs to a different context or workspace",
                    ));
                }
                (cursor.state.clone(), cursor.parent.clone())
            };
            if let Some(parent) = parent {
                self.cursors.pop(&parent);
            }
            Ok(state)
        }
    }
}

pub use cursor::CursorStore;
