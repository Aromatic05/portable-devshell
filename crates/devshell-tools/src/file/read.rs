#[cfg(feature = "multimodal")]
pub mod image;
#[cfg(not(feature = "multimodal"))]
pub mod image {
    use crate::ToolError;
    use crate::file::model::FileReadImageAttachment;
    use std::fs::File;
    use std::io::{Read, Seek, SeekFrom};

    #[derive(Clone, Copy, Debug, PartialEq, Eq)]
    pub enum RasterImageFormat {
        Png,
        Jpeg,
        Gif,
        Webp,
    }

    impl RasterImageFormat {
        pub fn media_type(self) -> &'static str {
            match self {
                Self::Png => "image/png",
                Self::Jpeg => "image/jpeg",
                Self::Gif => "image/gif",
                Self::Webp => "image/webp",
            }
        }
    }

    #[derive(Clone, Debug)]
    pub struct ImageProbe {
        pub width: u32,
        pub height: u32,
    }

    #[derive(Clone, Debug)]
    pub struct PresentedImage {
        pub media_type: String,
        pub data_base64: String,
        pub bytes: usize,
    }

    #[derive(Clone, Debug)]
    pub struct ProcessedImage {
        pub attachment: FileReadImageAttachment,
        pub presented: PresentedImage,
        pub source_media_type: &'static str,
    }

    #[derive(Clone, Copy, Default)]
    pub struct BatchImageBudget {
        pub count: usize,
        pub total_bytes: usize,
    }

    impl BatchImageBudget {
        pub fn reserve(&mut self, _bytes: usize) -> Result<(), ToolError> {
            Err(multimodal_disabled())
        }
    }

    pub fn detect_raster_image_magic(header: &[u8]) -> Option<RasterImageFormat> {
        if header.len() >= 8 && header[..8] == [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a] {
            return Some(RasterImageFormat::Png);
        }
        if header.len() >= 3 && header[..3] == [0xff, 0xd8, 0xff] {
            return Some(RasterImageFormat::Jpeg);
        }
        if header.len() >= 6 && (&header[..6] == b"GIF87a" || &header[..6] == b"GIF89a") {
            return Some(RasterImageFormat::Gif);
        }
        if header.len() >= 12 && &header[..4] == b"RIFF" && &header[8..12] == b"WEBP" {
            return Some(RasterImageFormat::Webp);
        }
        None
    }

    pub fn sniff_file_header(file: &mut File) -> Result<Vec<u8>, ToolError> {
        file.seek(SeekFrom::Start(0))
            .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?;
        let mut header = vec![0u8; 32];
        let read = file
            .read(&mut header)
            .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?;
        header.truncate(read);
        file.seek(SeekFrom::Start(0))
            .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?;
        Ok(header)
    }

    pub fn probe_image_file(_file: &mut File) -> Result<Option<ImageProbe>, ToolError> {
        Ok(None)
    }

    pub fn read_and_process_image_file(
        _file: &mut File,
        _file_len: u64,
        _page: Option<u32>,
        _label: Option<String>,
    ) -> Result<ProcessedImage, ToolError> {
        Err(multimodal_disabled())
    }

    pub fn process_image_bytes(
        _raw_bytes: &[u8],
        _page: Option<u32>,
        _label: Option<String>,
    ) -> Result<ProcessedImage, ToolError> {
        Err(multimodal_disabled())
    }

    fn multimodal_disabled() -> ToolError {
        ToolError::new(
            "file.multimodalDisabled",
            "image reading requires devshell-tools built with the `multimodal` feature",
        )
    }
}
pub mod notebook;
#[cfg(feature = "multimodal")]
pub mod pdf;
#[cfg(not(feature = "multimodal"))]
pub mod pdf {
    use crate::file::model::{FileReadOutput, FileReadRequest};
    use crate::file::read::image::{BatchImageBudget, PresentedImage};
    use crate::{ToolCall, ToolError};
    use std::fs::File;

    #[derive(Clone, Debug)]
    pub struct PdfMetadataProbe {
        pub page_count: u32,
        pub title: Option<String>,
        pub has_text_layer: bool,
        pub has_embedded_images: bool,
    }

    pub fn is_pdf_magic(header: &[u8]) -> bool {
        let trimmed = header.strip_prefix(&[0xef, 0xbb, 0xbf]).unwrap_or(header);
        trimmed.starts_with(b"%PDF-")
    }

    pub fn probe_pdf_file(
        _file: &mut File,
        _file_len: u64,
    ) -> Result<Option<PdfMetadataProbe>, ToolError> {
        Ok(None)
    }

    pub fn read_pdf_file(
        _call: &ToolCall,
        _input: &FileReadRequest,
        _file: &mut File,
        _file_len: u64,
        _image_budget: &mut BatchImageBudget,
    ) -> Result<(FileReadOutput, Vec<PresentedImage>), ToolError> {
        Err(ToolError::new(
            "file.multimodalDisabled",
            "PDF reading requires devshell-tools built with the `multimodal` feature",
        ))
    }
}
pub mod structure;
mod view;

use image::{BatchImageBudget, PresentedImage};
use std::{fs, sync::Arc};
use view::{ParsedSelector, parse_selector, remaining_selector};

use crate::file::model::{
    FileEntryType, FileParseStatus, FileReadBatchEntry, FileReadBatchInput, FileReadBatchOutput,
    FileReadMetadata, FileReadOutput, FileReadRequest, FileReadResolvedView, FileReadView,
};
use crate::file::state::{FULL_SNAPSHOT_LIMIT, TextFile, TextMetadata};
use crate::file::{FileToolState, resolve_existing, resolve_info};
use crate::unix_time_millis;
use crate::{ToolCall, ToolCapability, ToolCatalogEntry, ToolError, ToolHandler, ToolName};
use devshell_worker_core::artifact::result_path::{ToolResultPath, parse_tool_result_path};
use devshell_worker_core::artifact::store::ArtifactStore;
use devshell_worker_core::instance::sandbox::path::normalize_requested_path;
use devshell_worker_core::instance::sandbox::path::{
    ResolvedEntry, ResolvedMetadata, ResolvedPath,
};

const DEFAULT_LINE_COUNT: usize = 200;
const AUTO_CONTENT_MAX_LINES: usize = 300;
const AUTO_CONTENT_MAX_BYTES: usize = 64 * 1024;
const MAX_RANGES: usize = 16;
const MAX_CONTENT_BYTES: usize = 1024 * 1024;
const MAX_BATCH_OUTPUT_BYTES: usize = 4 * 1024 * 1024;
const TOOL_RESULT_READ_LEASE_MS: u128 = 60_000;

pub struct FileReadTool {
    name: ToolName,
    state: Arc<FileToolState>,
    artifacts: Arc<ArtifactStore>,
}
impl FileReadTool {
    pub fn new(state: Arc<FileToolState>, artifacts: Arc<ArtifactStore>) -> Self {
        Self {
            name: ToolName::parse("file_read").unwrap(),
            state,
            artifacts,
        }
    }
}
impl ToolHandler for FileReadTool {
    fn name(&self) -> &ToolName {
        &self.name
    }
    fn catalog_entry(&self) -> ToolCatalogEntry {
        crate::contract::catalog_entry_with_meta::<FileReadBatchInput, FileReadBatchOutput>(
            &self.name,
            "Read text/code files, images (PNG/JPEG/WebP/GIF), PDFs, Jupyter notebooks (.ipynb), structural outlines, metadata, or retained tool outputs. Default text views prefix lines with 'N:' and establish file_edit coverage; use view=raw for exact unnumbered text, view=metadata for file/image/PDF metadata without payloads, view=image to render PDF pages visually alongside any text layer, and selectors/nextSelector to paginate large files or PDF pages.".to_string(),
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
                        "selector": "Text lines (N, N-M, N+count, comma ranges; :raw for exact ranges) or PDF pages (1-5, 3,7)."
                    },
                    "title": "Read file"
                }}
            }),
        )
    }
    fn call(&self, call: ToolCall) -> Result<serde_json::Value, ToolError> {
        call.check_cancelled()?;
        let input: FileReadBatchInput = call.parse_params()?;
        self.read_batch(&call, input)
    }
}

impl FileReadTool {
    fn read_batch(
        &self,
        call: &ToolCall,
        input: FileReadBatchInput,
    ) -> Result<serde_json::Value, ToolError> {
        if input.files.is_empty() {
            return Err(ToolError::new(
                "tool.invalidArguments",
                "files cannot be empty",
            ));
        }
        let mut files = Vec::with_capacity(input.files.len());
        let mut presented_images: Vec<PresentedImage> = Vec::new();
        let mut image_budget = BatchImageBudget::default();
        let mut serialized_bytes = br#"{"files":[]}"#.len();
        for input in input.files {
            call.check_cancelled()?;
            let path = batch_display_path(&input.path);
            let mut item_images = Vec::new();
            let entry = match self.read_one(call, &input, &mut image_budget) {
                Ok((output, images)) => {
                    item_images = images;
                    FileReadBatchEntry::from_output(path, output)
                }
                Err(error) if is_batch_item_error(&error) => {
                    FileReadBatchEntry::from_error(path, error)
                }
                Err(error) => return Err(error),
            };
            let entry_bytes = serde_json::to_vec(&entry)
                .map_err(|error| ToolError::new("tool.internalError", error.to_string()))?
                .len()
                .saturating_add(usize::from(!files.is_empty()));
            if serialized_bytes.saturating_add(entry_bytes) > MAX_BATCH_OUTPUT_BYTES {
                return Err(ToolError::new(
                    "file.outputTooLarge",
                    "file_read batch exceeds the serialized output budget; split files into smaller batches",
                ));
            }
            serialized_bytes = serialized_bytes.saturating_add(entry_bytes);
            presented_images.extend(item_images);
            files.push(entry);
        }
        let batch_value = crate::contract::serialize(FileReadBatchOutput { files })?;
        if presented_images.is_empty() {
            Ok(batch_value)
        } else {
            let content = presented_images
                .into_iter()
                .map(|img| {
                    serde_json::json!({
                        "type": "image",
                        "data": img.data_base64,
                        "mediaType": img.media_type,
                    })
                })
                .collect::<Vec<_>>();
            Ok(serde_json::json!({
                "type": "presented-tool-call-result",
                "result": batch_value,
                "presentation": {
                    "content": content,
                },
            }))
        }
    }

    fn read_one(
        &self,
        call: &ToolCall,
        input: &FileReadRequest,
        image_budget: &mut BatchImageBudget,
    ) -> Result<(FileReadOutput, Vec<PresentedImage>), ToolError> {
        if let Some(result_path) = parse_tool_result_path(&input.path)? {
            return self.read_tool_result(call, input, result_path, image_budget);
        }
        if matches!(input.view, FileReadView::Outline | FileReadView::Metadata)
            && input.selector.is_some()
        {
            return Err(ToolError::new(
                "tool.invalidArguments",
                "selector is only valid with view=content, view=raw, view=image, or view=auto",
            ));
        }
        if input.view == FileReadView::Metadata {
            return Ok((self.read_metadata(call, &input.path)?, Vec::new()));
        }
        let ordinal = if call.stateless {
            0
        } else {
            self.state.next_snapshot_ordinal()
        };
        let (_, resolved) = resolve_existing(call, &input.path, false)?;
        let file_meta = resolved
            .metadata()
            .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?;
        if !file_meta.is_file() {
            return Err(ToolError::new("file.notFile", "path is not a file"));
        }

        let mut sniff_file = resolved
            .open_file()
            .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?;
        let header = image::sniff_file_header(&mut sniff_file)?;
        if image::detect_raster_image_magic(&header).is_some() {
            return self.read_image_file(
                call,
                input,
                &mut sniff_file,
                file_meta.len(),
                image_budget,
            );
        }
        if pdf::is_pdf_magic(&header) {
            return pdf::read_pdf_file(call, input, &mut sniff_file, file_meta.len(), image_budget);
        }
        if notebook::is_ipynb_path(&resolved.canonical) {
            if let Some(nb) = notebook::try_read_ipynb_file(
                call,
                input,
                &mut sniff_file,
                file_meta.len(),
                image_budget,
            )? {
                return Ok(nb);
            }
        }
        drop(sniff_file);

        if input.view == FileReadView::Image {
            return Err(ToolError::new(
                "file.imageUnavailable",
                "view=image is only supported for images, PDFs, and Jupyter notebooks",
            ));
        }

        let metadata = TextMetadata::inspect_file(
            resolved
                .open_file()
                .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?,
            &call.cancellation,
        )?;
        let resolved_view = resolve_view(input, &resolved.canonical, &metadata);

        let output = match resolved_view {
            FileReadView::Outline => {
                self.read_outline(call, &resolved, &resolved.canonical, &metadata, ordinal)?
            }
            FileReadView::Metadata | FileReadView::Image => {
                unreachable!("metadata and image views are handled before text resolution")
            }
            FileReadView::Content | FileReadView::Auto | FileReadView::Raw => self.read_content(
                call,
                &resolved,
                &metadata,
                input,
                resolved_view == FileReadView::Raw,
                ordinal,
            )?,
        };
        Ok((output, Vec::new()))
    }

    fn read_image_file(
        &self,
        call: &ToolCall,
        input: &FileReadRequest,
        file: &mut fs::File,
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
        if input.view == FileReadView::Outline {
            return Err(ToolError::new(
                "file.outlineUnavailable",
                "outline view is not available for image files",
            ));
        }
        if input.selector.is_some() {
            return Err(ToolError::new(
                "tool.invalidArguments",
                "selector is not supported for image files",
            ));
        }
        let processed = image::read_and_process_image_file(file, file_len, None, None)?;
        call.check_cancelled()?;
        image_budget.reserve(processed.presented.bytes)?;
        Ok((
            FileReadOutput {
                view: FileReadResolvedView::Image,
                content: None,
                metadata: None,
                truncated: None,
                next_selector: None,
                raw_window_selector: None,
                language: None,
                parse_status: None,
                media_type: Some(processed.source_media_type.to_string()),
                images: Some(vec![processed.attachment]),
                page_count: None,
                pages: None,
                has_text_layer: None,
            },
            vec![processed.presented],
        ))
    }

    fn read_tool_result(
        &self,
        call: &ToolCall,
        input: &FileReadRequest,
        result_path: ToolResultPath,
        image_budget: &mut BatchImageBudget,
    ) -> Result<(FileReadOutput, Vec<PresentedImage>), ToolError> {
        if matches!(input.view, FileReadView::Outline | FileReadView::Metadata) {
            return Err(ToolError::new(
                "tool.invalidArguments",
                "tool result paths support only view=auto, view=content, view=raw, or view=image",
            ));
        }
        let raw_view = input.view == FileReadView::Raw;
        let lease = self
            .artifacts
            .acquire_lease(
                &result_path.handle,
                unix_time_millis().saturating_add(TOOL_RESULT_READ_LEASE_MS),
            )
            .map_err(map_tool_result_error)?;
        let read = (|| {
            if lease.stream != result_path.stream {
                return Err(ToolError::new(
                    "file.notFound",
                    "tool result path is unavailable",
                ));
            }
            let mut sniff_file = fs::File::open(&lease.data_path)
                .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?;
            let header = image::sniff_file_header(&mut sniff_file)?;
            if image::detect_raster_image_magic(&header).is_some() {
                let len = sniff_file
                    .metadata()
                    .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?
                    .len();
                return self.read_image_file(call, input, &mut sniff_file, len, image_budget);
            }
            if pdf::is_pdf_magic(&header) {
                let len = sniff_file
                    .metadata()
                    .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?
                    .len();
                return pdf::read_pdf_file(call, input, &mut sniff_file, len, image_budget);
            }
            drop(sniff_file);

            if input.view == FileReadView::Image {
                return Err(ToolError::new(
                    "file.imageUnavailable",
                    "view=image is only supported for images and PDFs",
                ));
            }

            let metadata = TextMetadata::inspect_file(
                fs::File::open(&lease.data_path)
                    .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?,
                &call.cancellation,
            )?;
            let mut selector = parse_selector(input.selector.as_deref(), metadata.total_lines)?;
            let raw_window_selector = selector.raw_window();
            let selected = TextMetadata::read_selected_file(
                fs::File::open(&lease.data_path)
                    .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?,
                &selector.ranges,
                MAX_CONTENT_BYTES,
                &call.cancellation,
            )?;
            if selected.metadata.revision != metadata.revision {
                return Err(ToolError::retryable(
                    "file.revisionMismatch",
                    "tool result changed while it was being read",
                ));
            }
            let mut content = String::new();
            for (offset, (line_no, line)) in selected.lines.iter().enumerate() {
                if offset % 256 == 0 {
                    call.check_cancelled()?;
                }
                if offset > 0 {
                    content.push('\n');
                }
                if raw_view {
                    content.push_str(line);
                } else {
                    content.push_str(&format!("{line_no}:{line}"));
                }
            }
            if let Some(next_line) = selected.next_line {
                selector.truncated = true;
                selector.next_selector = remaining_selector(
                    &selector.ranges,
                    next_line,
                    selector.next_selector.as_deref(),
                );
            }
            Ok((
                FileReadOutput {
                    view: if raw_view {
                        FileReadResolvedView::Raw
                    } else {
                        FileReadResolvedView::Content
                    },
                    content: Some(content),
                    metadata: None,
                    truncated: selector.truncated.then_some(true),
                    next_selector: selector.next_selector,
                    raw_window_selector,
                    language: None,
                    parse_status: None,
                    media_type: None,
                    images: None,
                    page_count: None,
                    pages: None,
                    has_text_layer: None,
                },
                Vec::new(),
            ))
        })();
        let _ = self.artifacts.release_lease(&lease.lease_id);
        read
    }

    fn read_outline(
        &self,
        call: &ToolCall,
        resolved: &ResolvedPath,
        canonical_path: &std::path::Path,
        metadata: &TextMetadata,
        ordinal: u64,
    ) -> Result<FileReadOutput, ToolError> {
        if metadata.total_bytes > FULL_SNAPSHOT_LIMIT {
            return Err(ToolError::new(
                "file.outlineTooLarge",
                "outline view is limited to files that fit in a full snapshot",
            ));
        }
        let text = TextFile::read_file(
            resolved
                .open_file()
                .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?,
            &call.cancellation,
        )?;
        call.check_cancelled()?;
        if text.revision != metadata.revision {
            return Err(ToolError::retryable(
                "file.revisionMismatch",
                "file changed while it was being read",
            ));
        }
        let outline = structure::outline(canonical_path, &text.normalized())?.ok_or_else(|| {
            ToolError::new(
                "file.outlineUnavailable",
                "no supported syntax outline is available for this file",
            )
        })?;
        call.check_cancelled()?;
        self.remember(
            call,
            canonical_path,
            &text,
            metadata,
            outline.seen_lines.clone(),
            ordinal,
        );
        Ok(FileReadOutput {
            view: FileReadResolvedView::Outline,
            content: Some(outline.content),
            metadata: None,
            truncated: outline.truncated.then_some(true),
            next_selector: None,
            raw_window_selector: None,
            language: Some(outline.language),
            parse_status: (outline.parse_status == FileParseStatus::Partial)
                .then_some(FileParseStatus::Partial),
            media_type: None,
            images: None,
            page_count: None,
            pages: None,
            has_text_layer: None,
        })
    }

    fn read_content(
        &self,
        call: &ToolCall,
        resolved: &ResolvedPath,
        metadata: &TextMetadata,
        input: &FileReadRequest,
        raw_view: bool,
        ordinal: u64,
    ) -> Result<FileReadOutput, ToolError> {
        let full_unselected = input.selector.is_none()
            && ((raw_view && metadata.total_bytes <= MAX_CONTENT_BYTES)
                || (input.view == FileReadView::Auto
                    && metadata.total_lines <= AUTO_CONTENT_MAX_LINES
                    && metadata.total_bytes <= AUTO_CONTENT_MAX_BYTES));
        let mut selector = if full_unselected {
            ParsedSelector {
                ranges: if metadata.total_lines == 0 {
                    Vec::new()
                } else {
                    vec![(1, metadata.total_lines)]
                },
                truncated: false,
                next_selector: None,
            }
        } else {
            parse_selector(input.selector.as_deref(), metadata.total_lines)?
        };
        let raw_window_selector = selector.raw_window();
        let selected = TextMetadata::read_selected_file(
            resolved
                .open_file()
                .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?,
            &selector.ranges,
            MAX_CONTENT_BYTES,
            &call.cancellation,
        )?;
        call.check_cancelled()?;
        if selected.metadata.revision != metadata.revision {
            return Err(ToolError::retryable(
                "file.revisionMismatch",
                "file changed while it was being read",
            ));
        }
        let mut content = String::new();
        let mut seen = Vec::new();
        for (offset, (line_no, line)) in selected.lines.iter().enumerate() {
            if offset % 256 == 0 {
                call.check_cancelled()?;
            }
            if offset > 0 {
                content.push('\n');
            }
            if raw_view {
                content.push_str(line);
            } else {
                content.push_str(&format!("{line_no}:{line}"));
            }
            seen.push(*line_no);
        }
        if let Some(next_line) = selected.next_line {
            selector.truncated = true;
            selector.next_selector = remaining_selector(
                &selector.ranges,
                next_line,
                selector.next_selector.as_deref(),
            );
        }

        call.check_cancelled()?;
        if !call.stateless && metadata.total_bytes <= FULL_SNAPSHOT_LIMIT {
            let text = TextFile::read_file(
                resolved
                    .open_file()
                    .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?,
                &call.cancellation,
            )?;
            call.check_cancelled()?;
            if text.revision != metadata.revision {
                return Err(ToolError::retryable(
                    "file.revisionMismatch",
                    "file changed while it was being read",
                ));
            }
            self.state.context_snapshots.lock().unwrap().remember_full(
                &call.ctx_id,
                &resolved.canonical,
                &text,
                seen.clone(),
                ordinal,
            );
        } else if !call.stateless {
            self.state
                .context_snapshots
                .lock()
                .unwrap()
                .remember_sparse(
                    &call.ctx_id,
                    &resolved.canonical,
                    metadata,
                    seen.clone(),
                    ordinal,
                );
        }

        Ok(FileReadOutput {
            view: if raw_view {
                FileReadResolvedView::Raw
            } else {
                FileReadResolvedView::Content
            },
            content: Some(content),
            metadata: None,
            truncated: selector.truncated.then_some(true),
            next_selector: selector.next_selector,
            raw_window_selector,
            language: None,
            parse_status: None,
            media_type: None,
            images: None,
            page_count: None,
            pages: None,
            has_text_layer: None,
        })
    }

    fn read_metadata(&self, call: &ToolCall, path: &str) -> Result<FileReadOutput, ToolError> {
        let (_, resolved) = resolve_info(call, path)?;
        let metadata = match resolved {
            ResolvedEntry::Missing => FileReadMetadata {
                exists: false,
                entry_type: None,
                size_bytes: None,
                modified_at_ms: None,
                mode: None,
                target_type: None,
                media_type: None,
                width: None,
                height: None,
                page_count: None,
                title: None,
                has_text_layer: None,
                has_embedded_images: None,
                cell_count: None,
            },
            ResolvedEntry::Existing { target, metadata } => {
                let entry_type = metadata_type(&metadata);
                let target_type = if entry_type == FileEntryType::Symlink {
                    target
                        .metadata(true)
                        .ok()
                        .flatten()
                        .map(|metadata| metadata_type(&metadata))
                } else {
                    None
                };
                #[cfg(unix)]
                let mode = Some(metadata.mode());
                #[cfg(not(unix))]
                let mode = None;
                let mut media_type = None;
                let mut width = None;
                let mut height = None;
                let mut page_count = None;
                let mut title = None;
                let mut has_text_layer = None;
                let mut has_embedded_images = None;
                let mut cell_count = None;
                if entry_type == FileEntryType::File && metadata.len() > 0 {
                    if let Ok(mut file) = target.open_file() {
                        if let Ok(header) = image::sniff_file_header(&mut file) {
                            if let Some(format) = image::detect_raster_image_magic(&header) {
                                media_type = Some(format.media_type().to_string());
                                if let Ok(Some(probe)) = image::probe_image_file(&mut file) {
                                    width = Some(probe.width);
                                    height = Some(probe.height);
                                }
                            } else if pdf::is_pdf_magic(&header) {
                                media_type = Some("application/pdf".to_string());
                                if let Ok(Some(probe)) =
                                    pdf::probe_pdf_file(&mut file, metadata.len())
                                {
                                    page_count = Some(probe.page_count);
                                    title = probe.title;
                                    has_text_layer = Some(probe.has_text_layer);
                                    has_embedded_images = Some(probe.has_embedded_images);
                                }
                            } else if notebook::is_ipynb_path(target.path()) {
                                if let Some(cells) =
                                    notebook::probe_ipynb_file(&mut file, metadata.len())
                                {
                                    media_type = Some("application/x-ipynb+json".to_string());
                                    cell_count = Some(cells);
                                }
                            }
                        }
                    }
                }
                FileReadMetadata {
                    exists: true,
                    entry_type: Some(entry_type),
                    size_bytes: Some(metadata.len()),
                    modified_at_ms: metadata.modified_at_millis(),
                    mode,
                    target_type,
                    media_type,
                    width,
                    height,
                    page_count,
                    title,
                    has_text_layer,
                    has_embedded_images,
                    cell_count,
                }
            }
        };
        Ok(FileReadOutput {
            view: FileReadResolvedView::Metadata,
            content: None,
            metadata: Some(metadata),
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
        })
    }

    fn remember(
        &self,
        call: &ToolCall,
        path: &std::path::Path,
        text: &TextFile,
        metadata: &TextMetadata,
        seen: Vec<usize>,
        ordinal: u64,
    ) {
        if call.stateless {
            return;
        }
        if metadata.total_bytes <= FULL_SNAPSHOT_LIMIT {
            self.state.context_snapshots.lock().unwrap().remember_full(
                &call.ctx_id,
                path,
                text,
                seen,
                ordinal,
            );
        } else {
            self.state
                .context_snapshots
                .lock()
                .unwrap()
                .remember_sparse(&call.ctx_id, path, metadata, seen, ordinal);
        }
    }
}

fn batch_display_path(raw: &str) -> String {
    match parse_tool_result_path(raw) {
        Ok(Some(_)) => raw.to_string(),
        _ => normalize_requested_path(raw).unwrap_or_else(|_| raw.to_string()),
    }
}

fn is_batch_item_error(error: &ToolError) -> bool {
    matches!(
        error.code.as_str(),
        "file.notFound"
            | "file.notFile"
            | "file.notText"
            | "file.readFailed"
            | "file.invalidRange"
            | "file.outlineUnavailable"
            | "file.revisionMismatch"
            | "file.lineTooLarge"
            | "file.imageTooLarge"
            | "file.imageDecodeFailed"
            | "file.imageBatchLimitExceeded"
            | "file.imageUnavailable"
            | "file.pdfTooLarge"
            | "file.pdfParseFailed"
            | "file.pdfRasterFailed"
            | "tool.invalidArguments"
    )
}

fn map_tool_result_error(error: ToolError) -> ToolError {
    match error.code.as_str() {
        "artifact.notFound" | "artifact.expired" => {
            ToolError::new("file.notFound", "tool result is unavailable or expired")
        }
        _ => ToolError::new("file.readFailed", error.message),
    }
}

fn resolve_view(
    input: &FileReadRequest,
    path: &std::path::Path,
    metadata: &TextMetadata,
) -> FileReadView {
    if input.view == FileReadView::Raw {
        return FileReadView::Raw;
    }
    if input.selector.is_some() {
        return FileReadView::Content;
    }
    match input.view {
        FileReadView::Content => FileReadView::Content,
        FileReadView::Metadata => FileReadView::Metadata,
        FileReadView::Outline => FileReadView::Outline,
        FileReadView::Image => FileReadView::Image,
        FileReadView::Raw => FileReadView::Raw,
        FileReadView::Auto => {
            if metadata.total_lines <= AUTO_CONTENT_MAX_LINES
                && metadata.total_bytes <= AUTO_CONTENT_MAX_BYTES
            {
                FileReadView::Content
            } else if metadata.total_bytes <= FULL_SNAPSHOT_LIMIT && structure::supports(path) {
                FileReadView::Outline
            } else {
                FileReadView::Content
            }
        }
    }
}

fn metadata_type(metadata: &ResolvedMetadata) -> FileEntryType {
    if metadata.is_symlink() {
        FileEntryType::Symlink
    } else if metadata.is_file() {
        FileEntryType::File
    } else if metadata.is_dir() {
        FileEntryType::Directory
    } else {
        FileEntryType::Other
    }
}
