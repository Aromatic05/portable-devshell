use std::fs::File;
use std::io::{Read, Seek, SeekFrom};
use std::path::Path;

use base64::{Engine as _, engine::general_purpose::STANDARD};
use serde_json::Value;

use crate::tool::file::model::{
    FileReadImageAttachment, FileReadOutput, FileReadRequest, FileReadResolvedView, FileReadView,
};
use crate::tool::file::read::image::{BatchImageBudget, PresentedImage, process_image_bytes};
use crate::tool::file::read::view::{parse_selector, remaining_selector};
use crate::tool::{ToolCall, ToolError};

const MAX_NOTEBOOK_INPUT_BYTES: u64 = 32 * 1024 * 1024;
const MAX_CELL_OUTPUT_CHARS: usize = 4_000;
const MAX_NOTEBOOK_CONTENT_BYTES: usize = 256 * 1024;

pub fn is_ipynb_path(path: &Path) -> bool {
    path.extension()
        .and_then(|ext| ext.to_str())
        .is_some_and(|ext| ext.eq_ignore_ascii_case("ipynb"))
}

pub fn probe_ipynb_file(file: &mut File, file_len: u64) -> Option<u32> {
    if file_len == 0 || file_len > MAX_NOTEBOOK_INPUT_BYTES {
        return None;
    }
    let bytes = read_bounded(file, file_len).ok()?;
    let value: Value = serde_json::from_slice(&bytes).ok()?;
    if !is_valid_notebook(&value) {
        return None;
    }
    value
        .get("cells")
        .and_then(Value::as_array)
        .map(|cells| cells.len() as u32)
}

struct PendingCellImage {
    line_index: usize,
    label: String,
    mime: &'static str,
    b64: String,
}

pub fn try_read_ipynb_file(
    call: &ToolCall,
    input: &FileReadRequest,
    file: &mut File,
    file_len: u64,
    image_budget: &mut BatchImageBudget,
) -> Result<Option<(FileReadOutput, Vec<PresentedImage>)>, ToolError> {
    // Allow view=raw to fall through to exact unnumbered JSON reading.
    if input.view == FileReadView::Raw || file_len == 0 || file_len > MAX_NOTEBOOK_INPUT_BYTES {
        return Ok(None);
    }
    let bytes = read_bounded(file, file_len)?;
    let Ok(value) = serde_json::from_slice::<Value>(&bytes) else {
        return Ok(None);
    };
    if !is_valid_notebook(&value) {
        return Ok(None);
    }
    let cells = value["cells"].as_array().unwrap();
    let kernel_lang = value
        .pointer("/metadata/kernelspec/language")
        .or_else(|| value.pointer("/metadata/language_info/name"))
        .and_then(Value::as_str)
        .unwrap_or("python");

    if input.view == FileReadView::Outline {
        let content = render_notebook_outline(cells);
        return Ok(Some((
            FileReadOutput {
                view: FileReadResolvedView::Outline,
                content: Some(content),
                metadata: None,
                truncated: None,
                next_selector: None,
                raw_window_selector: None,
                language: Some(kernel_lang.to_string()),
                parse_status: None,
                media_type: Some("application/x-ipynb+json".to_string()),
                images: None,
                page_count: None,
                pages: None,
                has_text_layer: None,
            },
            Vec::new(),
        )));
    }

    let mut rendered_lines: Vec<String> = Vec::new();
    let mut pending_images: Vec<PendingCellImage> = Vec::new();

    for (cell_index, cell) in cells.iter().enumerate() {
        call.check_cancelled()?;
        let cell_no = cell_index + 1;
        let cell_type = cell
            .get("cell_type")
            .and_then(Value::as_str)
            .unwrap_or("unknown");
        let exec_count = cell
            .get("execution_count")
            .and_then(Value::as_u64)
            .map(|n| format!(" [{n}]"))
            .unwrap_or_default();

        if !rendered_lines.is_empty() {
            rendered_lines.push(String::new());
        }
        rendered_lines.push(format!("## Cell {cell_no} ({cell_type}){exec_count}"));

        let source = join_notebook_text(cell.get("source"));
        if cell_type == "code" {
            rendered_lines.push(format!("```{kernel_lang}"));
            for line in source.lines() {
                rendered_lines.push(line.to_string());
            }
            rendered_lines.push("```".to_string());
        } else {
            for line in source.lines() {
                rendered_lines.push(line.to_string());
            }
        }

        if let Some(outputs) = cell.get("outputs").and_then(Value::as_array) {
            for (out_index, out) in outputs.iter().enumerate() {
                render_cell_output(
                    cell_no,
                    out_index,
                    out,
                    &mut rendered_lines,
                    &mut pending_images,
                );
            }
        }
    }

    let total_lines = rendered_lines.len();
    let mut selector = parse_selector(input.selector.as_deref(), total_lines)?;
    let mut selected_line_numbers: Vec<usize> = Vec::new();
    let mut approx_bytes = 0usize;
    let mut next_line_overflow = None;

    'outer: for &(start, end) in &selector.ranges {
        for line_no in start..=end {
            let line = &rendered_lines[line_no - 1];
            let extra = usize::from(!selected_line_numbers.is_empty());
            let formatted_len = line_no.to_string().len() + 1 + line.len();
            if !selected_line_numbers.is_empty()
                && approx_bytes + extra + formatted_len > MAX_NOTEBOOK_CONTENT_BYTES
            {
                next_line_overflow = Some(line_no);
                break 'outer;
            }
            approx_bytes += extra + formatted_len;
            selected_line_numbers.push(line_no);
        }
    }

    if let Some(next_line) = next_line_overflow {
        selector.truncated = true;
        selector.next_selector = remaining_selector(
            &selector.ranges,
            next_line,
            selector.next_selector.as_deref(),
        );
    }

    // Decode and attach only images whose placeholder line is within the selected slice.
    let selected_set: std::collections::HashSet<usize> =
        selected_line_numbers.iter().copied().collect();
    let mut attachments: Vec<FileReadImageAttachment> = Vec::new();
    let mut presented: Vec<PresentedImage> = Vec::new();
    for candidate in pending_images {
        if !selected_set.contains(&(candidate.line_index + 1)) {
            continue;
        }
        call.check_cancelled()?;
        rendered_lines[candidate.line_index] = match STANDARD.decode(&candidate.b64) {
            Ok(raw_bytes) => {
                match process_image_bytes(&raw_bytes, None, Some(candidate.label.clone())) {
                    Ok(processed) => {
                        if image_budget.reserve(processed.presented.bytes).is_ok() {
                            let ordinal = attachments.len() + 1;
                            let line = format!(
                                "[output image#{ordinal}: {} ({}, {}x{}, {}B)]",
                                candidate.label,
                                processed.attachment.media_type,
                                processed.attachment.width,
                                processed.attachment.height,
                                processed.attachment.bytes
                            );
                            attachments.push(processed.attachment);
                            presented.push(processed.presented);
                            line
                        } else {
                            format!(
                                "[output image omitted: {} ({}, batch image limit reached)]",
                                candidate.label, candidate.mime
                            )
                        }
                    }
                    Err(_) => format!(
                        "[output image unreadable: {} ({})]",
                        candidate.label, candidate.mime
                    ),
                }
            }
            Err(_) => format!(
                "[output image invalid base64: {} ({})]",
                candidate.label, candidate.mime
            ),
        };
    }

    let mut content = String::new();
    for (idx, line_no) in selected_line_numbers.iter().enumerate() {
        if idx > 0 {
            content.push('\n');
        }
        content.push_str(&format!("{line_no}:{}", rendered_lines[line_no - 1]));
    }

    Ok(Some((
        FileReadOutput {
            view: FileReadResolvedView::Content,
            content: Some(content),
            metadata: None,
            truncated: selector.truncated.then_some(true),
            next_selector: selector.next_selector,
            raw_window_selector: None,
            language: Some("markdown".to_string()),
            parse_status: None,
            media_type: Some("application/x-ipynb+json".to_string()),
            images: (!attachments.is_empty()).then_some(attachments),
            page_count: None,
            pages: None,
            has_text_layer: None,
        },
        presented,
    )))
}

fn render_notebook_outline(cells: &[Value]) -> String {
    let mut lines = Vec::with_capacity(cells.len());
    for (idx, cell) in cells.iter().enumerate() {
        let cell_no = idx + 1;
        let cell_type = cell
            .get("cell_type")
            .and_then(Value::as_str)
            .unwrap_or("unknown");
        let source = join_notebook_text(cell.get("source"));
        let preview = source
            .lines()
            .map(str::trim)
            .find(|line| !line.is_empty())
            .unwrap_or("(empty)");
        let clipped = if preview.len() > 100 {
            let mut end = 100;
            while end > 0 && !preview.is_char_boundary(end) {
                end -= 1;
            }
            format!("{}...", &preview[..end])
        } else {
            preview.to_string()
        };
        let outputs = cell
            .get("outputs")
            .and_then(Value::as_array)
            .map(|arr| arr.len())
            .unwrap_or(0);
        if outputs > 0 {
            lines.push(format!(
                "cell {cell_no} [{cell_type}] ({outputs} outputs) :: {clipped}"
            ));
        } else {
            lines.push(format!("cell {cell_no} [{cell_type}] :: {clipped}"));
        }
    }
    lines.join("\n")
}

fn render_cell_output(
    cell_no: usize,
    out_index: usize,
    out: &Value,
    rendered_lines: &mut Vec<String>,
    pending_images: &mut Vec<PendingCellImage>,
) {
    let output_type = out.get("output_type").and_then(Value::as_str).unwrap_or("");
    match output_type {
        "stream" => {
            let stream_name = out.get("name").and_then(Value::as_str).unwrap_or("stdout");
            let text = clip_chars(&join_notebook_text(out.get("text")), MAX_CELL_OUTPUT_CHARS);
            if !text.trim().is_empty() {
                rendered_lines.push(format!("[output {out_index} {stream_name}]"));
                for line in text.lines() {
                    rendered_lines.push(line.to_string());
                }
            }
        }
        "error" => {
            let ename = out.get("ename").and_then(Value::as_str).unwrap_or("Error");
            let evalue = out.get("evalue").and_then(Value::as_str).unwrap_or("");
            rendered_lines.push(format!("[output {out_index} error] {ename}: {evalue}"));
        }
        "display_data" | "execute_result" => {
            let Some(data) = out.get("data").and_then(Value::as_object) else {
                return;
            };
            // Record raster images for deferred decoding after selector pagination.
            let mut extracted_image = false;
            for mime in ["image/png", "image/jpeg", "image/webp", "image/gif"] {
                let Some(raw_val) = data.get(mime) else {
                    continue;
                };
                let b64 = join_notebook_text(Some(raw_val))
                    .chars()
                    .filter(|c| !c.is_whitespace())
                    .collect::<String>();
                if b64.is_empty() {
                    continue;
                }
                let label = format!("cell {cell_no} output {out_index}");
                let line_index = rendered_lines.len();
                rendered_lines.push(format!("[output image: {label} ({mime})]"));
                pending_images.push(PendingCellImage {
                    line_index,
                    label,
                    mime,
                    b64,
                });
                extracted_image = true;
                break;
            }
            if let Some(plain) = data.get("text/plain") {
                let text = clip_chars(&join_notebook_text(Some(plain)), MAX_CELL_OUTPUT_CHARS);
                let trimmed = text.trim();
                // Skip trivial "<Figure size ...>" repr when we already extracted the actual plot image.
                if !trimmed.is_empty() && !(extracted_image && trimmed.starts_with("<Figure")) {
                    rendered_lines.push(format!("[output {out_index}]"));
                    for line in text.lines() {
                        rendered_lines.push(line.to_string());
                    }
                }
            }
        }
        _ => {}
    }
}

fn is_valid_notebook(value: &Value) -> bool {
    value.get("cells").and_then(Value::as_array).is_some()
        && value.get("nbformat").and_then(Value::as_u64).is_some()
}

fn join_notebook_text(value: Option<&Value>) -> String {
    match value {
        Some(Value::String(s)) => s.clone(),
        Some(Value::Array(items)) => items
            .iter()
            .filter_map(Value::as_str)
            .collect::<Vec<_>>()
            .join(""),
        _ => String::new(),
    }
}

fn clip_chars(text: &str, max_chars: usize) -> String {
    if text.chars().count() <= max_chars {
        return text.to_string();
    }
    let clipped: String = text.chars().take(max_chars).collect();
    format!("{clipped}\n... [output truncated]")
}

fn read_bounded(file: &mut File, file_len: u64) -> Result<Vec<u8>, ToolError> {
    file.seek(SeekFrom::Start(0))
        .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?;
    let mut bytes = Vec::with_capacity(file_len.min(MAX_NOTEBOOK_INPUT_BYTES) as usize);
    file.take(MAX_NOTEBOOK_INPUT_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?;
    Ok(bytes)
}
