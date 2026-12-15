use std::collections::{BTreeSet, HashSet};
use std::fs::{self, File};
use std::io::{Read, Seek, SeekFrom};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::Path;
use std::process::Stdio;
use std::time::{Duration, Instant};

use lopdf::{Dictionary, Document, Object, ObjectId};

use crate::instance::sandbox::path::FilesystemCapability;
use crate::tool::file::model::{
    FileReadImageAttachment, FileReadOutput, FileReadRequest, FileReadResolvedView, FileReadView,
};
use crate::tool::file::read::image::{
    BatchImageBudget, MAX_IMAGE_EDGE_PX, MAX_IMAGE_INPUT_BYTES, PresentedImage,
    process_image_bytes,
};
use crate::tool::{ToolCall, ToolError};

pub const MAX_PDF_INPUT_BYTES: u64 = 50 * 1024 * 1024;
const DEFAULT_PDF_TEXT_PAGES: u32 = 5;
const DEFAULT_PDF_SCANNED_PAGES: u32 = 2;
const MAX_PDF_SCANNED_PAGES: usize = 3;
const MAX_PDF_TEXT_BYTES: usize = 128 * 1024;
const MAX_PDF_OUTLINE_ENTRIES: usize = 200;
const MAX_PDF_OUTLINE_DEPTH: usize = 12;
const RASTER_TIMEOUT: Duration = Duration::from_secs(15);

const MIN_SIGNIFICANT_IMAGE_DIM: i64 = 128;

#[derive(Clone, Debug)]
pub struct PdfMetadataProbe {
    pub page_count: u32,
    pub title: Option<String>,
    pub has_text_layer: bool,
    pub has_embedded_images: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Rasterizer {
    Pdftoppm,
    Mutool,
}

pub fn is_pdf_magic(header: &[u8]) -> bool {
    let trimmed = header.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(header);
    trimmed.starts_with(b"%PDF-")
}

pub fn probe_pdf_file(file: &mut File, file_len: u64) -> Result<Option<PdfMetadataProbe>, ToolError> {
    if file_len == 0 || file_len > MAX_PDF_INPUT_BYTES {
        return Ok(None);
    }
    let bytes = read_bounded_bytes(file, file_len)?;
    if !is_pdf_magic(&bytes) {
        return Ok(None);
    }
    let doc = load_pdf_document(&bytes)?;
    Ok(Some(inspect_document(&doc)))
}

pub fn read_pdf_file(
    call: &ToolCall,
    input: &FileReadRequest,
    file: &mut File,
    file_len: u64,
    image_budget: &mut BatchImageBudget,
) -> Result<(FileReadOutput, Vec<PresentedImage>), ToolError> {
    call.check_cancelled()?;
    if input.view == FileReadView::Raw {
        return Err(ToolError::new(
            "file.notText",
            "view=raw is only supported for text files",
        ));
    }
    if file_len == 0 {
        return Err(ToolError::new("file.pdfParseFailed", "PDF file is empty"));
    }
    if file_len > MAX_PDF_INPUT_BYTES {
        return Err(ToolError::new(
            "file.pdfTooLarge",
            format!(
                "PDF file ({file_len} bytes) exceeds the {MAX_PDF_INPUT_BYTES}-byte limit"
            ),
        )
        .with_details(serde_json::json!({
            "bytes": file_len,
            "maxBytes": MAX_PDF_INPUT_BYTES,
        })));
    }

    let bytes = read_bounded_bytes(file, file_len)?;
    call.check_cancelled()?;
    let doc = load_pdf_document(&bytes)?;
    let page_map = doc.get_pages();
    let page_count = page_map.len() as u32;

    if input.view == FileReadView::Outline {
        return Ok((read_pdf_outline(&doc, page_count), Vec::new()));
    }

    if page_count == 0 {
        return Ok((
            FileReadOutput {
                view: FileReadResolvedView::Content,
                content: Some("PDF contains 0 pages.".to_string()),
                metadata: None,
                truncated: None,
                next_selector: None,
                raw_window_selector: None,
                language: None,
                parse_status: None,
                media_type: Some("application/pdf".to_string()),
                images: None,
                page_count: Some(0),
                pages: None,
                has_text_layer: Some(false),
            },
            Vec::new(),
        ));
    }

    if input.view == FileReadView::Image {
        return read_pdf_visual_pages(call, input, &doc, &bytes, page_count, image_budget);
    }

    let text_probe_pages = (1..=page_count.min(3)).collect::<Vec<_>>();
    let doc_has_text = text_probe_pages
        .iter()
        .any(|page| extract_page_text(&doc, *page).is_some_and(|t| has_meaningful_text(&t)));

    let selected = parse_page_selector(
        input.selector.as_deref(),
        page_count,
        if doc_has_text {
            DEFAULT_PDF_TEXT_PAGES
        } else {
            DEFAULT_PDF_SCANNED_PAGES
        },
    )?;

    let mut extracted_pages: Vec<ExtractedPdfPage> = Vec::with_capacity(selected.pages.len());
    let mut any_meaningful = false;
    let mut blank_pages: Vec<u32> = Vec::new();
    for &page_num in &selected.pages {
        call.check_cancelled()?;
        let text = extract_page_text(&doc, page_num).unwrap_or_default();
        let meaningful = has_meaningful_text(&text);
        if meaningful {
            any_meaningful = true;
        } else {
            blank_pages.push(page_num);
        }
        let has_images = page_map
            .get(&page_num)
            .is_some_and(|page_id| page_has_embedded_images(&doc, *page_id));
        extracted_pages.push(ExtractedPdfPage {
            page_num,
            text,
            has_text: meaningful,
            has_images,
        });
    }

    if any_meaningful {
        // Determine which pages fit in the text budget first so we never rasterize
        // or reserve BatchImageBudget for blank pages that get paginated away.
        let empty_raster_map = std::collections::HashMap::new();
        let preview_output = render_text_pages(
            &extracted_pages,
            page_count,
            selected.next_selector.clone(),
            &empty_raster_map,
            &[],
        );
        let included_set: HashSet<u32> = preview_output
            .pages
            .as_deref()
            .and_then(|spec| parse_page_selector(Some(spec), page_count, 1).ok())
            .map(|parsed| parsed.pages.into_iter().collect())
            .unwrap_or_default();
        let visible_blank_pages: Vec<u32> = blank_pages
            .into_iter()
            .filter(|p| included_set.contains(p))
            .collect();

        if visible_blank_pages.is_empty() {
            return Ok((preview_output, Vec::new()));
        }

        // Hybrid PDF: rasterize visible blank/scanned pages alongside the extracted text pages.
        let mut raster_map: std::collections::HashMap<u32, usize> =
            std::collections::HashMap::new();
        let mut attachments: Vec<FileReadImageAttachment> = Vec::new();
        let mut presented: Vec<PresentedImage> = Vec::new();
        let mut raster_omitted_pages: Vec<u32> = Vec::new();

        if call
            .policy
            .check_capability(FilesystemCapability::ProcessExecute)
            .is_ok()
        {
            if let Some(rasterizer) = detect_rasterizer() {
                let to_raster = visible_blank_pages
                    .iter()
                    .copied()
                    .take(MAX_PDF_SCANNED_PAGES)
                    .collect::<Vec<_>>();
                if visible_blank_pages.len() > MAX_PDF_SCANNED_PAGES {
                    raster_omitted_pages
                        .extend_from_slice(&visible_blank_pages[MAX_PDF_SCANNED_PAGES..]);
                }
                match rasterize_pdf_pages(call, &bytes, &to_raster, rasterizer, image_budget) {
                    Ok((imgs, pres)) => {
                        for (idx, att) in imgs.into_iter().enumerate() {
                            if let Some(p) = att.page {
                                raster_map.insert(p, idx + 1);
                            }
                            attachments.push(att);
                        }
                        presented = pres;
                    }
                    Err(error)
                        if error.code == "file.imageBatchLimitExceeded"
                            || error.code == "tool.cancelled" =>
                    {
                        return Err(error);
                    }
                    Err(_) => {}
                }
            }
        }

        let mut output = render_text_pages(
            &extracted_pages,
            page_count,
            selected.next_selector,
            &raster_map,
            &raster_omitted_pages,
        );
        if !attachments.is_empty() {
            output.images = Some(attachments);
        }
        return Ok((output, presented));
    }

    // No extractable text layer in the selected pages — try rasterizing scanned pages if permitted.
    let raster_pages = selected
        .pages
        .iter()
        .copied()
        .take(MAX_PDF_SCANNED_PAGES)
        .collect::<Vec<_>>();
    let next_after_raster = if selected.pages.len() > MAX_PDF_SCANNED_PAGES {
        combine_page_continuation(
            &selected.pages[MAX_PDF_SCANNED_PAGES..],
            selected.next_selector.as_deref(),
            page_count,
        )
    } else {
        selected.next_selector
    };

    if call
        .policy
        .check_capability(FilesystemCapability::ProcessExecute)
        .is_ok()
    {
        if let Some(rasterizer) = detect_rasterizer() {
            match rasterize_pdf_pages(call, &bytes, &raster_pages, rasterizer, image_budget) {
                Ok((attachments, presented)) if !attachments.is_empty() => {
                    return Ok((
                        FileReadOutput {
                            view: FileReadResolvedView::Image,
                            content: None,
                            metadata: None,
                            truncated: next_after_raster.is_some().then_some(true),
                            next_selector: next_after_raster,
                            raw_window_selector: None,
                            language: None,
                            parse_status: None,
                            media_type: Some("application/pdf".to_string()),
                            images: Some(attachments),
                            page_count: Some(page_count),
                            pages: Some(format_page_list(&raster_pages)),
                            has_text_layer: Some(false),
                        },
                        presented,
                    ));
                }
                Ok(_) => {}
                Err(error)
                    if error.code == "file.imageBatchLimitExceeded"
                        || error.code == "tool.cancelled" =>
                {
                    return Err(error);
                }
                Err(_) => {}
            }
        }
    }

    let pages_label = format_page_list(&selected.pages);
    let hint = format!(
        "PDF has {page_count} page(s) and no extractable text layer on page(s) {pages_label} (likely scanned/image-only). Install `pdftoppm` or `mutool` on the Worker host to rasterize scanned PDF pages as images."
    );
    Ok((
        FileReadOutput {
            view: FileReadResolvedView::Content,
            content: Some(hint),
            metadata: None,
            truncated: None,
            next_selector: None,
            raw_window_selector: None,
            language: None,
            parse_status: None,
            media_type: Some("application/pdf".to_string()),
            images: None,
            page_count: Some(page_count),
            pages: Some(pages_label),
            has_text_layer: Some(false),
        },
        Vec::new(),
    ))
}

struct ExtractedPdfPage {
    page_num: u32,
    text: String,
    has_text: bool,
    has_images: bool,
}

fn read_pdf_visual_pages(
    call: &ToolCall,
    input: &FileReadRequest,
    doc: &Document,
    pdf_bytes: &[u8],
    page_count: u32,
    image_budget: &mut BatchImageBudget,
) -> Result<(FileReadOutput, Vec<PresentedImage>), ToolError> {
    call.policy
        .check_capability(FilesystemCapability::ProcessExecute)
        .map_err(|_| {
            ToolError::new(
                "file.pdfRasterFailed",
                "view=image on PDF requires process execution permission on the Worker host",
            )
        })?;
    let rasterizer = detect_rasterizer().ok_or_else(|| {
        ToolError::new(
            "file.pdfRasterFailed",
            "view=image on PDF requires `pdftoppm` or `mutool` installed on the Worker host",
        )
    })?;

    let selected = parse_page_selector(
        input.selector.as_deref(),
        page_count,
        DEFAULT_PDF_SCANNED_PAGES,
    )?;
    let raster_pages = selected
        .pages
        .iter()
        .copied()
        .take(MAX_PDF_SCANNED_PAGES)
        .collect::<Vec<_>>();
    let next_selector = if selected.pages.len() > MAX_PDF_SCANNED_PAGES {
        combine_page_continuation(
            &selected.pages[MAX_PDF_SCANNED_PAGES..],
            selected.next_selector.as_deref(),
            page_count,
        )
    } else {
        selected.next_selector
    };

    let (attachments, presented) =
        rasterize_pdf_pages(call, pdf_bytes, &raster_pages, rasterizer, image_budget)?;

    // Also include extracted text layer alongside rendered page images when present.
    let mut text_sections = Vec::new();
    let mut any_text = false;
    for &page_num in &raster_pages {
        call.check_cancelled()?;
        let raw_text = extract_page_text(doc, page_num).unwrap_or_default();
        if has_meaningful_text(&raw_text) {
            any_text = true;
            let cleaned = normalize_extracted_text(&raw_text);
            text_sections.push(format!("--- Page {page_num} / {page_count} ---\n{cleaned}"));
        }
    }
    let content = if any_text {
        let joined = text_sections.join("\n\n");
        if joined.len() > MAX_PDF_TEXT_BYTES {
            let mut end = MAX_PDF_TEXT_BYTES;
            while end > 0 && !joined.is_char_boundary(end) {
                end -= 1;
            }
            Some(format!("{}\n... [page text truncated]", &joined[..end]))
        } else {
            Some(joined)
        }
    } else {
        None
    };

    Ok((
        FileReadOutput {
            view: FileReadResolvedView::Image,
            content,
            metadata: None,
            truncated: next_selector.is_some().then_some(true),
            next_selector,
            raw_window_selector: None,
            language: None,
            parse_status: None,
            media_type: Some("application/pdf".to_string()),
            images: Some(attachments),
            page_count: Some(page_count),
            pages: Some(format_page_list(&raster_pages)),
            has_text_layer: Some(any_text),
        },
        presented,
    ))
}

fn render_text_pages(
    pages: &[ExtractedPdfPage],
    page_count: u32,
    default_next: Option<String>,
    raster_map: &std::collections::HashMap<u32, usize>,
    raster_omitted_pages: &[u32],
) -> FileReadOutput {
    let mut content = String::new();
    let mut included_pages = Vec::new();
    let mut truncated = false;
    let mut next_selector = default_next;

    for (idx, page) in pages.iter().enumerate() {
        let page_num = page.page_num;
        let section = if page.has_text {
            let cleaned = normalize_extracted_text(&page.text);
            let header = if page.has_images {
                format!(
                    "--- Page {page_num} / {page_count} [contains embedded images; re-read with view=\"image\" to inspect visuals] ---"
                )
            } else {
                format!("--- Page {page_num} / {page_count} ---")
            };
            format!("{header}\n{cleaned}")
        } else if let Some(&img_ordinal) = raster_map.get(&page_num) {
            format!(
                "--- Page {page_num} / {page_count} ---\n[scanned page rendered as image#{img_ordinal}]"
            )
        } else if raster_omitted_pages.contains(&page_num) {
            format!(
                "--- Page {page_num} / {page_count} ---\n(no extractable text; re-read with selector=\"{page_num}\" and view=\"image\" to render)"
            )
        } else {
            format!(
                "--- Page {page_num} / {page_count} ---\n(no extractable text on this page; install pdftoppm/mutool or re-read with view=\"image\" to inspect visuals)"
            )
        };
        let extra = if content.is_empty() { 0 } else { 2 };
        if !content.is_empty() && content.len() + extra + section.len() > MAX_PDF_TEXT_BYTES {
            truncated = true;
            let remaining = pages[idx..].iter().map(|p| p.page_num).collect::<Vec<_>>();
            next_selector =
                combine_page_continuation(&remaining, next_selector.as_deref(), page_count);
            break;
        }
        if !content.is_empty() {
            content.push_str("\n\n");
        }
        if section.len() > MAX_PDF_TEXT_BYTES {
            let mut end = MAX_PDF_TEXT_BYTES;
            while end > 0 && !section.is_char_boundary(end) {
                end -= 1;
            }
            content.push_str(&section[..end]);
            content.push_str("\n... [page text truncated]");
            included_pages.push(page_num);
            truncated = true;
            if idx + 1 < pages.len() {
                let remaining = pages[idx + 1..].iter().map(|p| p.page_num).collect::<Vec<_>>();
                next_selector =
                    combine_page_continuation(&remaining, next_selector.as_deref(), page_count);
            }
            break;
        }
        content.push_str(&section);
        included_pages.push(page_num);
    }

    if next_selector.is_some() {
        truncated = true;
    }

    FileReadOutput {
        view: FileReadResolvedView::Content,
        content: Some(content),
        metadata: None,
        truncated: truncated.then_some(true),
        next_selector,
        raw_window_selector: None,
        language: None,
        parse_status: None,
        media_type: Some("application/pdf".to_string()),
        images: None,
        page_count: Some(page_count),
        pages: (!included_pages.is_empty()).then(|| format_page_list(&included_pages)),
        has_text_layer: Some(true),
    }
}

fn read_pdf_outline(doc: &Document, page_count: u32) -> FileReadOutput {
    let title = extract_title(doc);
    let page_map = doc.get_pages();
    let mut id_to_page: std::collections::HashMap<ObjectId, u32> = std::collections::HashMap::new();
    for (page_num, obj_id) in page_map {
        id_to_page.insert(obj_id, page_num);
    }

    let mut entries = Vec::new();
    let mut visited = HashSet::new();
    let mut truncated = false;
    if let Ok(catalog) = doc.catalog() {
        if let Ok(outlines_ref) = catalog.get(b"Outlines") {
            if let Some(outlines_dict) = resolve_dict(doc, outlines_ref) {
                if let Ok(first) = outlines_dict.get(b"First") {
                    collect_outline_items(
                        doc,
                        first,
                        0,
                        &id_to_page,
                        &mut visited,
                        &mut entries,
                        &mut truncated,
                    );
                }
            }
        }
    }

    let mut lines = Vec::new();
    let header = match title {
        Some(ref t) => format!("pages={page_count} title={t:?}"),
        None => format!("pages={page_count}"),
    };
    lines.push(header);
    if entries.is_empty() {
        lines.push("(no bookmarks/outlines embedded in this PDF)".to_string());
    } else {
        lines.extend(entries);
    }

    FileReadOutput {
        view: FileReadResolvedView::Outline,
        content: Some(lines.join("\n")),
        metadata: None,
        truncated: truncated.then_some(true),
        next_selector: None,
        raw_window_selector: None,
        language: None,
        parse_status: None,
        media_type: Some("application/pdf".to_string()),
        images: None,
        page_count: Some(page_count),
        pages: None,
        has_text_layer: None,
    }
}

fn collect_outline_items(
    doc: &Document,
    first_obj: &Object,
    depth: usize,
    id_to_page: &std::collections::HashMap<ObjectId, u32>,
    visited: &mut HashSet<ObjectId>,
    entries: &mut Vec<String>,
    truncated: &mut bool,
) {
    if depth > MAX_PDF_OUTLINE_DEPTH {
        return;
    }
    let mut current = first_obj.as_reference().ok();
    while let Some(obj_id) = current {
        if !visited.insert(obj_id) {
            break;
        }
        if entries.len() >= MAX_PDF_OUTLINE_ENTRIES {
            *truncated = true;
            return;
        }
        let Ok(dict) = doc.get_dictionary(obj_id) else {
            break;
        };
        let title = dict
            .get(b"Title")
            .ok()
            .and_then(|obj| decode_pdf_string(doc, obj))
            .map(|s| s.trim().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| "(untitled)".to_string());
        let page = resolve_outline_page(doc, dict, id_to_page);
        let indent = "  ".repeat(depth);
        match page {
            Some(p) => entries.push(format!("{indent}p.{p} {title}")),
            None => entries.push(format!("{indent}- {title}")),
        }
        if let Ok(child) = dict.get(b"First") {
            collect_outline_items(
                doc,
                child,
                depth + 1,
                id_to_page,
                visited,
                entries,
                truncated,
            );
            if *truncated {
                return;
            }
        }
        current = dict.get(b"Next").ok().and_then(|obj| obj.as_reference().ok());
    }
}

fn resolve_outline_page(
    doc: &Document,
    dict: &Dictionary,
    id_to_page: &std::collections::HashMap<ObjectId, u32>,
) -> Option<u32> {
    if let Ok(dest) = dict.get(b"Dest") {
        if let Some(page) = page_from_dest(doc, dest, id_to_page) {
            return Some(page);
        }
    }
    if let Ok(action) = dict.get(b"A") {
        if let Some(action_dict) = resolve_dict(doc, action) {
            if let Ok(dest) = action_dict.get(b"D") {
                return page_from_dest(doc, dest, id_to_page);
            }
        }
    }
    None
}

fn page_from_dest(
    doc: &Document,
    dest: &Object,
    id_to_page: &std::collections::HashMap<ObjectId, u32>,
) -> Option<u32> {
    let resolved = match dest {
        Object::Reference(id) => doc.get_object(*id).ok()?,
        other => other,
    };
    if let Object::Array(items) = resolved {
        if let Some(Object::Reference(page_id)) = items.first() {
            return id_to_page.get(page_id).copied();
        }
    }
    None
}

fn inspect_document(doc: &Document) -> PdfMetadataProbe {
    let page_map = doc.get_pages();
    let page_count = page_map.len() as u32;
    let title = extract_title(doc);
    let has_text_layer = (1..=page_count.min(3))
        .any(|p| extract_page_text(doc, p).is_some_and(|text| has_meaningful_text(&text)));
    let has_embedded_images = (1..=page_count.min(10))
        .any(|p| page_map.get(&p).is_some_and(|id| page_has_embedded_images(doc, *id)));
    PdfMetadataProbe {
        page_count,
        title,
        has_text_layer,
        has_embedded_images,
    }
}

fn page_has_embedded_images(doc: &Document, page_id: ObjectId) -> bool {
    let mut visited = HashSet::new();
    // Walk page dictionary and up to 8 inherited Parent dictionaries for /Resources.
    let mut current_id = Some(page_id);
    for _ in 0..8 {
        let Some(id) = current_id else {
            break;
        };
        let Ok(dict) = doc.get_dictionary(id) else {
            break;
        };
        if let Ok(res_obj) = dict.get(b"Resources") {
            if let Some(res_dict) = resolve_dict(doc, res_obj) {
                if resources_have_significant_image(doc, res_dict, 0, &mut visited) {
                    return true;
                }
            }
        }
        current_id = dict.get(b"Parent").ok().and_then(|p| p.as_reference().ok());
    }
    false
}

fn resources_have_significant_image(
    doc: &Document,
    resources: &Dictionary,
    depth: usize,
    visited: &mut HashSet<ObjectId>,
) -> bool {
    if depth > 3 {
        return false;
    }
    let Ok(xobj_entry) = resources.get(b"XObject") else {
        return false;
    };
    let Some(xobjects) = resolve_dict(doc, xobj_entry) else {
        return false;
    };
    for (_, val) in xobjects.iter() {
        let stream_dict = match val {
            Object::Reference(id) => {
                if !visited.insert(*id) {
                    continue;
                }
                match doc.get_object(*id) {
                    Ok(Object::Stream(stream)) => &stream.dict,
                    _ => continue,
                }
            }
            Object::Stream(stream) => &stream.dict,
            _ => continue,
        };
        let subtype = stream_dict
            .get(b"Subtype")
            .ok()
            .and_then(|o| resolve_object(doc, o))
            .and_then(|o| o.as_name().ok());
        match subtype {
            Some(b"Image") => {
                let width = stream_dict
                    .get(b"Width")
                    .ok()
                    .and_then(|o| resolve_object(doc, o))
                    .and_then(|o| o.as_i64().ok())
                    .unwrap_or(0);
                let height = stream_dict
                    .get(b"Height")
                    .ok()
                    .and_then(|o| resolve_object(doc, o))
                    .and_then(|o| o.as_i64().ok())
                    .unwrap_or(0);
                if width >= MIN_SIGNIFICANT_IMAGE_DIM && height >= MIN_SIGNIFICANT_IMAGE_DIM {
                    return true;
                }
            }
            Some(b"Form") => {
                if let Ok(inner_res) = stream_dict.get(b"Resources") {
                    if let Some(inner_dict) = resolve_dict(doc, inner_res) {
                        if resources_have_significant_image(doc, inner_dict, depth + 1, visited) {
                            return true;
                        }
                    }
                }
            }
            _ => {}
        }
    }
    false
}

fn extract_title(doc: &Document) -> Option<String> {
    let info_obj = doc.trailer.get(b"Info").ok()?;
    let info_dict = resolve_dict(doc, info_obj)?;
    let title_obj = info_dict.get(b"Title").ok()?;
    let decoded = decode_pdf_string(doc, title_obj)?;
    let trimmed = decoded.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_string())
}

fn resolve_object<'a>(doc: &'a Document, obj: &'a Object) -> Option<&'a Object> {
    match obj {
        Object::Reference(id) => doc.get_object(*id).ok(),
        other => Some(other),
    }
}

fn resolve_dict<'a>(doc: &'a Document, obj: &'a Object) -> Option<&'a Dictionary> {
    match obj {
        Object::Reference(id) => doc.get_dictionary(*id).ok(),
        Object::Dictionary(dict) => Some(dict),
        _ => None,
    }
}

fn decode_pdf_string(doc: &Document, obj: &Object) -> Option<String> {
    let resolved = match obj {
        Object::Reference(id) => doc.get_object(*id).ok()?,
        other => other,
    };
    let bytes = match resolved {
        Object::String(bytes, _) => bytes.as_slice(),
        _ => return None,
    };
    // lopdf has already decoded the PDF hex syntax. Any angle brackets left
    // in the string bytes are title text, not a second layer of PDF syntax.
    if bytes.starts_with(&[0xfe, 0xff]) && bytes.len() >= 2 {
        let utf16: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|pair| u16::from_be_bytes([pair[0], pair[1]]))
            .collect();
        return Some(String::from_utf16_lossy(&utf16));
    }
    if bytes.starts_with(&[0xff, 0xfe]) && bytes.len() >= 2 {
        let utf16: Vec<u16> = bytes[2..]
            .chunks_exact(2)
            .map(|pair| u16::from_le_bytes([pair[0], pair[1]]))
            .collect();
        return Some(String::from_utf16_lossy(&utf16));
    }
    let utf8_candidate = bytes.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(bytes);
    if let Ok(utf8) = std::str::from_utf8(utf8_candidate) {
        return Some(utf8.to_string());
    }
    if let Some(decoded) = encoding_rs::GB18030.decode_without_bom_handling_and_without_replacement(bytes) {
        return Some(decoded.into_owned());
    }
    Some(encoding_rs::WINDOWS_1252.decode_without_bom_handling(bytes).0.into_owned())
}

fn load_pdf_document(bytes: &[u8]) -> Result<Document, ToolError> {
    match catch_unwind(AssertUnwindSafe(|| Document::load_mem(bytes))) {
        Ok(Ok(doc)) => Ok(doc),
        Ok(Err(error)) => Err(ToolError::new(
            "file.pdfParseFailed",
            format!("failed to parse PDF document: {error}"),
        )),
        Err(_) => Err(ToolError::new(
            "file.pdfParseFailed",
            "PDF parser encountered malformed input",
        )),
    }
}

fn extract_page_text(doc: &Document, page_num: u32) -> Option<String> {
    match catch_unwind(AssertUnwindSafe(|| doc.extract_text(&[page_num]))) {
        Ok(Ok(text)) => Some(text),
        _ => None,
    }
}

fn has_meaningful_text(text: &str) -> bool {
    let mut visible = 0usize;
    let mut alnum_or_cjk = 0usize;
    for ch in text.chars() {
        if ch.is_whitespace() || ch.is_control() {
            continue;
        }
        visible += 1;
        if ch.is_alphanumeric() && ch != '\u{FFFD}' {
            alnum_or_cjk += 1;
        }
    }
    visible >= 4 && alnum_or_cjk >= 3 && alnum_or_cjk * 2 >= visible
}

fn normalize_extracted_text(text: &str) -> String {
    let normalized = text.replace("\r\n", "\n").replace('\r', "\n");
    let mut lines = Vec::new();
    let mut blank_run = 0usize;
    for line in normalized.lines() {
        let trimmed = line.trim_end();
        if trimmed.is_empty() {
            blank_run += 1;
            if blank_run <= 1 && !lines.is_empty() {
                lines.push("");
            }
        } else {
            blank_run = 0;
            lines.push(trimmed);
        }
    }
    while lines.last() == Some(&"") {
        lines.pop();
    }
    lines.join("\n")
}

#[derive(Debug)]
struct ParsedPageSelector {
    pages: Vec<u32>,
    next_selector: Option<String>,
}

fn continuation_from(next_page: u32, total_pages: u32) -> String {
    if next_page >= total_pages {
        total_pages.to_string()
    } else {
        format!("{next_page}-")
    }
}

fn combine_page_continuation(
    remaining: &[u32],
    tail: Option<&str>,
    total_pages: u32,
) -> Option<String> {
    if remaining.is_empty() {
        return tail.map(ToOwned::to_owned);
    }
    if let Some(tail_str) = tail {
        let trimmed = tail_str.trim();
        let tail_start = trimmed
            .strip_suffix('-')
            .and_then(|s| s.parse::<u32>().ok())
            .or_else(|| trimmed.parse::<u32>().ok());
        let contiguous = remaining.windows(2).all(|w| w[1] == w[0] + 1);
        if contiguous
            && tail_start.is_some_and(|ts| {
                (trimmed.ends_with('-') || ts == total_pages)
                    && remaining.last().is_some_and(|&last| last + 1 == ts)
            })
        {
            return Some(continuation_from(remaining[0], total_pages));
        }
        return Some(format!("{},{trimmed}", format_page_list(remaining)));
    }
    Some(format_page_list(remaining))
}

fn parse_page_selector(
    selector: Option<&str>,
    total_pages: u32,
    default_window: u32,
) -> Result<ParsedPageSelector, ToolError> {
    let window = default_window.max(1);
    let Some(raw) = selector else {
        let end = total_pages.min(window);
        let pages = (1..=end).collect();
        let next_selector = (end < total_pages).then(|| continuation_from(end + 1, total_pages));
        return Ok(ParsedPageSelector {
            pages,
            next_selector,
        });
    };

    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err(ToolError::new(
            "file.invalidRange",
            "PDF page selector cannot be empty",
        ));
    }

    let mut page_set = BTreeSet::new();
    let mut parts_count = 0usize;
    let mut next_selector: Option<String> = None;
    for part in trimmed.split(',') {
        parts_count += 1;
        if parts_count > 16 {
            return Err(ToolError::new(
                "file.invalidRange",
                "at most 16 page ranges are allowed",
            ));
        }
        let part = part.trim();
        let (start, end) = if let Some((left, right)) = part.split_once('-') {
            let start = parse_page_number(left)?;
            if right.trim().is_empty() {
                if start > total_pages {
                    return Err(ToolError::new(
                        "file.invalidRange",
                        format!("PDF page {start} is outside the document (1-{total_pages})"),
                    ));
                }
                let end = start.saturating_add(window - 1).min(total_pages);
                if end < total_pages {
                    next_selector = Some(continuation_from(end + 1, total_pages));
                }
                (start, end)
            } else {
                let end = parse_page_number(right)?;
                if start > end {
                    return Err(ToolError::new(
                        "file.invalidRange",
                        "PDF page range start cannot exceed end",
                    ));
                }
                (start, end.min(total_pages))
            }
        } else if let Some((left, right)) = part.split_once('+') {
            let start = parse_page_number(left)?;
            let count = parse_page_number(right)?;
            (start, start.saturating_add(count - 1).min(total_pages))
        } else {
            let page = parse_page_number(part)?;
            (page, page)
        };
        if start > total_pages {
            return Err(ToolError::new(
                "file.invalidRange",
                format!("PDF page {start} is outside the document (1-{total_pages})"),
            ));
        }
        for page in start..=end {
            page_set.insert(page);
            if page_set.len() > 50 {
                return Err(ToolError::new(
                    "file.invalidRange",
                    "at most 50 PDF pages can be requested in a single call",
                ));
            }
        }
    }

    let pages: Vec<u32> = page_set.into_iter().collect();
    Ok(ParsedPageSelector {
        pages,
        next_selector,
    })
}

fn parse_page_number(raw: &str) -> Result<u32, ToolError> {
    let trimmed = raw
        .trim()
        .strip_prefix('p')
        .or_else(|| raw.trim().strip_prefix('P'))
        .unwrap_or(raw.trim())
        .trim_start_matches('.');
    let value = trimmed.parse::<u32>().map_err(|_| {
        ToolError::new(
            "file.invalidRange",
            format!("invalid PDF page number: `{raw}`"),
        )
    })?;
    if value == 0 {
        return Err(ToolError::new(
            "file.invalidRange",
            "PDF page numbers are one-based",
        ));
    }
    Ok(value)
}

fn format_page_list(pages: &[u32]) -> String {
    if pages.is_empty() {
        return String::new();
    }
    let mut parts = Vec::new();
    let mut start = pages[0];
    let mut prev = pages[0];
    for &p in &pages[1..] {
        if p == prev + 1 {
            prev = p;
        } else {
            parts.push(if start == prev {
                start.to_string()
            } else {
                format!("{start}-{prev}")
            });
            start = p;
            prev = p;
        }
    }
    parts.push(if start == prev {
        start.to_string()
    } else {
        format!("{start}-{prev}")
    });
    parts.join(",")
}

fn detect_rasterizer() -> Option<Rasterizer> {
    if command_available("pdftoppm") {
        return Some(Rasterizer::Pdftoppm);
    }
    if command_available("mutool") {
        return Some(Rasterizer::Mutool);
    }
    None
}

fn command_available(binary: &str) -> bool {
    let Some(path_var) = std::env::var_os("PATH") else {
        return false;
    };
    for dir in std::env::split_paths(&path_var) {
        let candidate = dir.join(binary);
        if candidate.is_file() {
            return true;
        }
        #[cfg(windows)]
        {
            let exe = dir.join(format!("{binary}.exe"));
            if exe.is_file() {
                return true;
            }
        }
    }
    false
}

fn rasterize_pdf_pages(
    call: &ToolCall,
    pdf_bytes: &[u8],
    pages: &[u32],
    rasterizer: Rasterizer,
    image_budget: &mut BatchImageBudget,
) -> Result<(Vec<FileReadImageAttachment>, Vec<PresentedImage>), ToolError> {
    let temp = tempfile::tempdir()
        .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?;
    let input_path = temp.path().join("input.pdf");
    fs::write(&input_path, pdf_bytes)
        .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?;

    let saved_budget = *image_budget;
    let mut attachments = Vec::with_capacity(pages.len());
    let mut presented = Vec::with_capacity(pages.len());

    for &page_num in pages {
        if let Err(error) = call.check_cancelled() {
            *image_budget = saved_budget;
            return Err(error);
        }
        let out_png = match rasterize_single_page(call, &input_path, temp.path(), page_num, rasterizer) {
            Ok(png) => png,
            Err(error) => {
                *image_budget = saved_budget;
                return Err(error);
            }
        };
        let processed = match process_image_bytes(&out_png, Some(page_num), None) {
            Ok(processed) => processed,
            Err(error) => {
                *image_budget = saved_budget;
                return Err(error);
            }
        };
        if let Err(error) = image_budget.reserve(processed.presented.bytes) {
            *image_budget = saved_budget;
            return Err(error);
        }
        attachments.push(processed.attachment);
        presented.push(processed.presented);
    }

    Ok((attachments, presented))
}

fn rasterize_single_page(
    call: &ToolCall,
    input_path: &Path,
    out_dir: &Path,
    page_num: u32,
    rasterizer: Rasterizer,
) -> Result<Vec<u8>, ToolError> {
    let max_edge = MAX_IMAGE_EDGE_PX.to_string();
    let mut cmd = match rasterizer {
        Rasterizer::Pdftoppm => {
            let prefix = out_dir.join(format!("page-{page_num}"));
            let mut c = crate::daemon::process::platform::hidden_command("pdftoppm");
            c.arg("-png")
                .arg("-scale-to")
                .arg(&max_edge)
                .arg("-f")
                .arg(page_num.to_string())
                .arg("-l")
                .arg(page_num.to_string())
                .arg("-singlefile")
                .arg(input_path)
                .arg(&prefix);
            c
        }
        Rasterizer::Mutool => {
            let out_file = out_dir.join(format!("page-{page_num}.png"));
            let mut c = crate::daemon::process::platform::hidden_command("mutool");
            c.arg("draw")
                .arg("-F")
                .arg("png")
                .arg("-w")
                .arg(&max_edge)
                .arg("-h")
                .arg(&max_edge)
                .arg("-o")
                .arg(&out_file)
                .arg(input_path)
                .arg(page_num.to_string());
            c
        }
    };
    cmd.stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    let mut child = cmd
        .spawn()
        .map_err(|error| ToolError::new("file.pdfRasterFailed", error.to_string()))?;

    let deadline = Instant::now() + RASTER_TIMEOUT;
    loop {
        if call.cancellation.is_cancelled() {
            let _ = child.kill();
            let _ = child.wait();
            return Err(ToolError::new(
                "tool.cancelled",
                "Tool call was cancelled by the client.",
            ));
        }
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return Err(ToolError::new(
                        "file.pdfRasterFailed",
                        format!("PDF rasterizer exited with status {status}"),
                    ));
                }
                break;
            }
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(ToolError::new(
                        "file.pdfRasterFailed",
                        "PDF rasterization timed out",
                    ));
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(ToolError::new("file.pdfRasterFailed", error.to_string()));
            }
        }
    }

    let expected_png = out_dir.join(format!("page-{page_num}.png"));
    read_bounded_raster_png(&expected_png)
}

fn read_bounded_raster_png(path: &Path) -> Result<Vec<u8>, ToolError> {
    let file = File::open(path)
        .map_err(|error| ToolError::new("file.pdfRasterFailed", error.to_string()))?;
    let meta_len = file
        .metadata()
        .map_err(|error| ToolError::new("file.pdfRasterFailed", error.to_string()))?
        .len();
    if meta_len > MAX_IMAGE_INPUT_BYTES {
        return Err(ToolError::new(
            "file.imageTooLarge",
            format!(
                "rasterized PDF page ({meta_len} bytes) exceeds the {MAX_IMAGE_INPUT_BYTES}-byte limit"
            ),
        ));
    }
    let mut bytes = Vec::with_capacity(meta_len.min(MAX_IMAGE_INPUT_BYTES) as usize);
    file.take(MAX_IMAGE_INPUT_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| ToolError::new("file.pdfRasterFailed", error.to_string()))?;
    if bytes.len() as u64 > MAX_IMAGE_INPUT_BYTES {
        return Err(ToolError::new(
            "file.imageTooLarge",
            format!("rasterized PDF page exceeds the {MAX_IMAGE_INPUT_BYTES}-byte limit"),
        ));
    }
    Ok(bytes)
}

fn read_bounded_bytes(file: &mut File, file_len: u64) -> Result<Vec<u8>, ToolError> {
    file.seek(SeekFrom::Start(0))
        .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?;
    let mut bytes = Vec::with_capacity(file_len.min(MAX_PDF_INPUT_BYTES) as usize);
    file.take(MAX_PDF_INPUT_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?;
    if bytes.len() as u64 > MAX_PDF_INPUT_BYTES {
        return Err(ToolError::new(
            "file.pdfTooLarge",
            format!("PDF file exceeds the {MAX_PDF_INPUT_BYTES}-byte limit"),
        ));
    }
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;
    use lopdf::content::{Content, Operation};
    use lopdf::{Stream, dictionary};

    fn build_sample_pdf(page_texts: &[&str], title: Option<&str>) -> Vec<u8> {
        let mut doc = Document::with_version("1.5");
        let pages_id = doc.new_object_id();
        let font_id = doc.add_object(dictionary! {
            "Type" => "Font",
            "Subtype" => "Type1",
            "BaseFont" => "Helvetica",
        });
        let resources_id = doc.add_object(dictionary! {
            "Font" => dictionary! { "F1" => font_id },
        });

        let mut kids = Vec::new();
        for text in page_texts {
            let mut ops = Vec::new();
            if !text.is_empty() {
                ops.push(Operation::new("BT", vec![]));
                ops.push(Operation::new("Tf", vec!["F1".into(), 12.into()]));
                ops.push(Operation::new("Td", vec![72.into(), 720.into()]));
                ops.push(Operation::new("Tj", vec![Object::string_literal(*text)]));
                ops.push(Operation::new("ET", vec![]));
            }
            let content = Content { operations: ops };
            let content_id = doc.add_object(Stream::new(dictionary! {}, content.encode().unwrap()));
            let page_id = doc.add_object(dictionary! {
                "Type" => "Page",
                "Parent" => pages_id,
                "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
                "Contents" => content_id,
                "Resources" => resources_id,
            });
            kids.push(page_id.into());
        }

        let count = kids.len() as i64;
        doc.objects.insert(
            pages_id,
            Object::Dictionary(dictionary! {
                "Type" => "Pages",
                "Kids" => kids,
                "Count" => count,
            }),
        );
        let catalog_id = doc.add_object(dictionary! {
            "Type" => "Catalog",
            "Pages" => pages_id,
        });
        doc.trailer.set("Root", catalog_id);
        if let Some(title) = title {
            let info_id = doc.add_object(dictionary! {
                "Title" => Object::string_literal(title),
            });
            doc.trailer.set("Info", info_id);
        }
        let mut out = Vec::new();
        doc.save_to(&mut out).unwrap();
        out
    }

    #[test]
    fn pdf_probe_extracts_page_count_title_and_text_layer() {
        let pdf = build_sample_pdf(&["Hello Page One", "Second Page Text"], Some("Design Spec"));
        assert!(is_pdf_magic(&pdf));
        let doc = load_pdf_document(&pdf).unwrap();
        let probe = inspect_document(&doc);
        assert_eq!(probe.page_count, 2);
        assert_eq!(probe.title.as_deref(), Some("Design Spec"));
        assert!(probe.has_text_layer);
    }

    #[test]
    fn decode_pdf_string_handles_gbk_and_utf16_title_bytes() {
        let doc = Document::with_version("1.5");
        let title = "Microsoft PowerPoint - 1-计算机网络和因特网.pptx";
        let (gbk, _, had_errors) = encoding_rs::GBK.encode(title);
        assert!(!had_errors);
        let hex_gbk = Object::String(gbk.into_owned(), lopdf::StringFormat::Hexadecimal);
        assert_eq!(decode_pdf_string(&doc, &hex_gbk).as_deref(), Some(title));

        let utf16_be = Object::String(
            vec![0xfe, 0xff, 0x00, b'H', 0x00, b'i'],
            lopdf::StringFormat::Hexadecimal,
        );
        assert_eq!(decode_pdf_string(&doc, &utf16_be).as_deref(), Some("Hi"));
    }

    #[test]
    fn pdf_info_and_outline_distinguish_literal_titles_from_hex_syntax() {
        let mut doc = load_pdf_document(&build_sample_pdf(&["Page"], Some("<4142>"))).unwrap();
        let hex_bookmark = doc.add_object(dictionary! {
            "Title" => Object::String(b"AB".to_vec(), lopdf::StringFormat::Hexadecimal),
        });
        let literal_bookmark = doc.add_object(dictionary! {
            "Title" => Object::string_literal("<FEFF0041>"),
            "Next" => hex_bookmark,
        });
        let outlines = doc.add_object(dictionary! { "First" => literal_bookmark });
        doc.catalog_mut().unwrap().set("Outlines", outlines);
        let mut bytes = Vec::new();
        doc.save_to(&mut bytes).unwrap();

        let parsed = load_pdf_document(&bytes).unwrap();
        assert_eq!(inspect_document(&parsed).title.as_deref(), Some("<4142>"));
        assert_eq!(
            read_pdf_outline(&parsed, 1).content.as_deref(),
            Some("pages=1 title=\"<4142>\"\n- <FEFF0041>\n- AB")
        );
    }

    #[test]
    fn pdf_page_selector_parses_ranges_and_open_ended_continuations_to_eof() {
        // Walk a 12-page PDF with default window 5 via nextSelector until EOF
        let batch1 = parse_page_selector(None, 12, 5).unwrap();
        assert_eq!(batch1.pages, vec![1, 2, 3, 4, 5]);
        assert_eq!(batch1.next_selector.as_deref(), Some("6-"));

        let batch2 = parse_page_selector(batch1.next_selector.as_deref(), 12, 5).unwrap();
        assert_eq!(batch2.pages, vec![6, 7, 8, 9, 10]);
        assert_eq!(batch2.next_selector.as_deref(), Some("11-"));

        let batch3 = parse_page_selector(batch2.next_selector.as_deref(), 12, 5).unwrap();
        assert_eq!(batch3.pages, vec![11, 12]);
        assert_eq!(batch3.next_selector, None);

        // Walk a 7-page PDF with default window 2 (view=image) via nextSelector until EOF
        let mut cursor: Option<String> = None;
        let mut seen = Vec::new();
        loop {
            let parsed = parse_page_selector(cursor.as_deref(), 7, 2).unwrap();
            seen.extend(parsed.pages);
            cursor = parsed.next_selector;
            if cursor.is_none() {
                break;
            }
        }
        assert_eq!(seen, vec![1, 2, 3, 4, 5, 6, 7]);

        let explicit = parse_page_selector(Some("3,7-9"), 12, 5).unwrap();
        assert_eq!(explicit.pages, vec![3, 7, 8, 9]);
        assert_eq!(explicit.next_selector, None);
        assert_eq!(format_page_list(&explicit.pages), "3,7-9");

        let err = parse_page_selector(Some("15"), 12, 5).unwrap_err();
        assert_eq!(err.code, "file.invalidRange");
    }

    #[test]
    fn pdf_text_extraction_paginates_and_formats_pages() {
        let pdf = build_sample_pdf(
            &[
                "Alpha content page 1",
                "Beta content page 2",
                "Gamma content page 3",
                "Delta content page 4",
                "Epsilon content page 5",
                "Zeta content page 6",
            ],
            None,
        );
        let doc = load_pdf_document(&pdf).unwrap();
        let pages: Vec<_> = (1..=5)
            .map(|p| {
                let text = extract_page_text(&doc, p).unwrap_or_default();
                let has_text = has_meaningful_text(&text);
                ExtractedPdfPage {
                    page_num: p,
                    text,
                    has_text,
                    has_images: false,
                }
            })
            .collect();
        let output = render_text_pages(
            &pages,
            6,
            Some("6-6".to_string()),
            &std::collections::HashMap::new(),
            &[],
        );
        assert_eq!(output.page_count, Some(6));
        assert_eq!(output.pages.as_deref(), Some("1-5"));
        assert_eq!(output.next_selector.as_deref(), Some("6-6"));
        assert_eq!(output.truncated, Some(true));
        let content = output.content.unwrap();
        assert!(content.contains("--- Page 1 / 6 ---"));
        assert!(content.contains("Alpha content page 1"));
        assert!(content.contains("Epsilon content page 5"));
    }
}
