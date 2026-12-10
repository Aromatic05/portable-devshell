use std::fs::File;
use std::io::{BufReader, Cursor, Read, Seek, SeekFrom};

use base64::{Engine as _, engine::general_purpose::STANDARD};
use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::PngEncoder;
use image::imageops::FilterType;
use image::metadata::Orientation;
use image::{DynamicImage, ImageDecoder, ImageEncoder, ImageFormat, ImageReader, RgbImage};

use crate::tool::ToolError;
use crate::tool::file::model::FileReadImageAttachment;

pub const MAX_IMAGE_INPUT_BYTES: u64 = 20 * 1024 * 1024;
pub const MAX_IMAGE_PIXELS: u64 = 64_000_000;
pub const MAX_IMAGE_EDGE_PX: u32 = 1568;
pub const MAX_IMAGE_OUTPUT_BYTES: usize = 1_500_000;
pub const MAX_BATCH_IMAGES: usize = 6;
pub const MAX_BATCH_IMAGE_BYTES: usize = 3 * 1024 * 1024;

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

    fn image_format(self) -> ImageFormat {
        match self {
            Self::Png => ImageFormat::Png,
            Self::Jpeg => ImageFormat::Jpeg,
            Self::Gif => ImageFormat::Gif,
            Self::Webp => ImageFormat::WebP,
        }
    }
}

#[derive(Clone, Debug)]
pub struct ImageProbe {
    pub format: RasterImageFormat,
    pub width: u32,
    pub height: u32,
    pub orientation: Orientation,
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
    pub fn reserve(&mut self, bytes: usize) -> Result<(), ToolError> {
        if self.count >= MAX_BATCH_IMAGES {
            return Err(ToolError::new(
                "file.imageBatchLimitExceeded",
                format!(
                    "file_read batch exceeds the maximum of {MAX_BATCH_IMAGES} images per call; split image reads into smaller batches"
                ),
            )
            .with_details(serde_json::json!({
                "maxImages": MAX_BATCH_IMAGES,
                "currentImages": self.count,
            })));
        }
        if self.total_bytes.saturating_add(bytes) > MAX_BATCH_IMAGE_BYTES {
            return Err(ToolError::new(
                "file.imageBatchLimitExceeded",
                format!(
                    "file_read batch exceeds the {MAX_BATCH_IMAGE_BYTES}-byte total image payload limit; split image reads into smaller batches"
                ),
            )
            .with_details(serde_json::json!({
                "maxBytes": MAX_BATCH_IMAGE_BYTES,
                "currentBytes": self.total_bytes,
                "nextImageBytes": bytes,
            })));
        }
        self.count += 1;
        self.total_bytes = self.total_bytes.saturating_add(bytes);
        Ok(())
    }
}

/// Identify PNG, JPEG, GIF, or WebP strictly from magic bytes.
/// SVG and other XML/text formats deliberately return `None` so they stay text.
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

/// Probe raster image dimensions and orientation from file headers without decoding pixels.
pub fn probe_image_file(file: &mut File) -> Result<Option<ImageProbe>, ToolError> {
    let header = sniff_file_header(file)?;
    let Some(format) = detect_raster_image_magic(&header) else {
        return Ok(None);
    };
    let reader = BufReader::new(file);
    let mut decoder = ImageReader::with_format(reader, format.image_format())
        .into_decoder()
        .map_err(|error| {
            ToolError::new(
                "file.imageDecodeFailed",
                format!("failed to inspect {} header: {error}", format.media_type()),
            )
        })?;
    let (raw_width, raw_height) = decoder.dimensions();
    let orientation = decoder.orientation().unwrap_or(Orientation::NoTransforms);
    let (width, height) = oriented_dimensions(raw_width, raw_height, orientation);
    Ok(Some(ImageProbe {
        format,
        width,
        height,
        orientation,
    }))
}

pub fn probe_image_bytes(bytes: &[u8]) -> Result<Option<ImageProbe>, ToolError> {
    let Some(format) = detect_raster_image_magic(bytes) else {
        return Ok(None);
    };
    let mut decoder = ImageReader::with_format(Cursor::new(bytes), format.image_format())
        .into_decoder()
        .map_err(|error| {
            ToolError::new(
                "file.imageDecodeFailed",
                format!("failed to inspect {} header: {error}", format.media_type()),
            )
        })?;
    let (raw_width, raw_height) = decoder.dimensions();
    let orientation = decoder.orientation().unwrap_or(Orientation::NoTransforms);
    let (width, height) = oriented_dimensions(raw_width, raw_height, orientation);
    Ok(Some(ImageProbe {
        format,
        width,
        height,
        orientation,
    }))
}

pub fn read_and_process_image_file(
    file: &mut File,
    file_len: u64,
    page: Option<u32>,
    label: Option<String>,
) -> Result<ProcessedImage, ToolError> {
    if file_len == 0 {
        return Err(ToolError::new(
            "file.imageDecodeFailed",
            "image file is empty",
        ));
    }
    if file_len > MAX_IMAGE_INPUT_BYTES {
        return Err(ToolError::new(
            "file.imageTooLarge",
            format!(
                "image file ({file_len} bytes) exceeds the {MAX_IMAGE_INPUT_BYTES}-byte input limit"
            ),
        )
        .with_details(serde_json::json!({
            "bytes": file_len,
            "maxBytes": MAX_IMAGE_INPUT_BYTES,
        })));
    }
    let probe = probe_image_file(file)?.ok_or_else(|| {
        ToolError::new(
            "file.imageDecodeFailed",
            "file does not match a supported raster image signature",
        )
    })?;
    check_pixel_limit(probe.width, probe.height)?;

    file.seek(SeekFrom::Start(0))
        .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?;
    let mut bytes = Vec::with_capacity(file_len.min(MAX_IMAGE_INPUT_BYTES) as usize);
    file.take(MAX_IMAGE_INPUT_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|error| ToolError::new("file.readFailed", error.to_string()))?;
    if bytes.len() as u64 > MAX_IMAGE_INPUT_BYTES {
        return Err(ToolError::new(
            "file.imageTooLarge",
            format!("image file exceeds the {MAX_IMAGE_INPUT_BYTES}-byte input limit"),
        ));
    }
    process_image_bytes_with_probe(&bytes, probe, page, label)
}

pub fn process_image_bytes(
    bytes: &[u8],
    page: Option<u32>,
    label: Option<String>,
) -> Result<ProcessedImage, ToolError> {
    if bytes.is_empty() {
        return Err(ToolError::new(
            "file.imageDecodeFailed",
            "image payload is empty",
        ));
    }
    if bytes.len() as u64 > MAX_IMAGE_INPUT_BYTES {
        return Err(ToolError::new(
            "file.imageTooLarge",
            format!(
                "image payload ({} bytes) exceeds the {MAX_IMAGE_INPUT_BYTES}-byte input limit",
                bytes.len()
            ),
        )
        .with_details(serde_json::json!({
            "bytes": bytes.len(),
            "maxBytes": MAX_IMAGE_INPUT_BYTES,
        })));
    }
    let probe = probe_image_bytes(bytes)?.ok_or_else(|| {
        ToolError::new(
            "file.imageDecodeFailed",
            "payload does not match a supported raster image signature",
        )
    })?;
    check_pixel_limit(probe.width, probe.height)?;
    process_image_bytes_with_probe(bytes, probe, page, label)
}

fn process_image_bytes_with_probe(
    bytes: &[u8],
    probe: ImageProbe,
    page: Option<u32>,
    label: Option<String>,
) -> Result<ProcessedImage, ToolError> {
    let source_media_type = probe.format.media_type();
    let original_bytes = bytes.len() as u64;
    let needs_transform = probe.width > MAX_IMAGE_EDGE_PX
        || probe.height > MAX_IMAGE_EDGE_PX
        || bytes.len() > MAX_IMAGE_OUTPUT_BYTES
        || probe.orientation != Orientation::NoTransforms;

    if !needs_transform {
        return Ok(ProcessedImage {
            attachment: FileReadImageAttachment {
                media_type: source_media_type.to_string(),
                bytes: original_bytes,
                width: probe.width,
                height: probe.height,
                original_bytes: None,
                original_width: None,
                original_height: None,
                resized: None,
                blake3: None,
                image_ref: None,
                page,
                label,
            },
            presented: PresentedImage {
                media_type: source_media_type.to_string(),
                data_base64: STANDARD.encode(bytes),
                bytes: bytes.len(),
            },
            source_media_type,
        });
    }

    let mut reader = ImageReader::with_format(Cursor::new(bytes), probe.format.image_format());
    let mut limits = image::Limits::default();
    limits.max_alloc = Some(MAX_IMAGE_PIXELS.saturating_mul(4).saturating_add(16 * 1024 * 1024));
    reader.limits(limits);
    let mut decoded = reader.decode().map_err(|error| {
        ToolError::new(
            "file.imageDecodeFailed",
            format!("failed to decode {source_media_type}: {error}"),
        )
    })?;
    if probe.orientation != Orientation::NoTransforms {
        decoded.apply_orientation(probe.orientation);
    }

    let (encoded_bytes, out_media_type, out_width, out_height) =
        resize_and_encode(decoded, probe.format)?;
    let resized = out_width != probe.width
        || out_height != probe.height
        || encoded_bytes.len() as u64 != original_bytes
        || out_media_type != source_media_type;

    Ok(ProcessedImage {
        attachment: FileReadImageAttachment {
            media_type: out_media_type.to_string(),
            bytes: encoded_bytes.len() as u64,
            width: out_width,
            height: out_height,
            original_bytes: resized.then_some(original_bytes),
            original_width: (out_width != probe.width || out_height != probe.height)
                .then_some(probe.width),
            original_height: (out_width != probe.width || out_height != probe.height)
                .then_some(probe.height),
            resized: resized.then_some(true),
            blake3: None,
            image_ref: None,
            page,
            label,
        },
        presented: PresentedImage {
            media_type: out_media_type.to_string(),
            data_base64: STANDARD.encode(&encoded_bytes),
            bytes: encoded_bytes.len(),
        },
        source_media_type,
    })
}

fn resize_and_encode(
    mut img: DynamicImage,
    source_format: RasterImageFormat,
) -> Result<(Vec<u8>, &'static str, u32, u32), ToolError> {
    if img.width() > MAX_IMAGE_EDGE_PX || img.height() > MAX_IMAGE_EDGE_PX {
        img = img.resize(MAX_IMAGE_EDGE_PX, MAX_IMAGE_EDGE_PX, FilterType::Triangle);
    }

    // Preserve lossless PNG for images with transparency (or PNG sources) when it fits cleanly.
    if img.color().has_alpha() || source_format == RasterImageFormat::Png {
        if let Ok(png) = encode_png(&img)
            && png.len() <= MAX_IMAGE_OUTPUT_BYTES
        {
            return Ok((png, "image/png", img.width(), img.height()));
        }
    }

    // Try JPEG compression at progressive quality levels, then downscale if still over budget.
    let mut current = img;
    for max_edge in [MAX_IMAGE_EDGE_PX, 1280, 1024, 768, 512] {
        if current.width() > max_edge || current.height() > max_edge {
            current = current.resize(max_edge, max_edge, FilterType::Triangle);
        }
        let rgb = flatten_to_rgb(&current);
        for quality in [85u8, 72u8, 58u8] {
            let jpeg = encode_jpeg(&rgb, quality)?;
            if jpeg.len() <= MAX_IMAGE_OUTPUT_BYTES {
                return Ok((jpeg, "image/jpeg", current.width(), current.height()));
            }
        }
    }

    Err(ToolError::new(
        "file.imageTooLarge",
        format!(
            "image could not be compressed within the {MAX_IMAGE_OUTPUT_BYTES}-byte output limit"
        ),
    )
    .with_details(serde_json::json!({
        "maxBytes": MAX_IMAGE_OUTPUT_BYTES,
    })))
}

fn encode_png(img: &DynamicImage) -> Result<Vec<u8>, ToolError> {
    let rgba = img.to_rgba8();
    let mut out = Vec::new();
    PngEncoder::new(&mut out)
        .write_image(
            rgba.as_raw(),
            rgba.width(),
            rgba.height(),
            image::ExtendedColorType::Rgba8,
        )
        .map_err(|error| {
            ToolError::new(
                "file.imageDecodeFailed",
                format!("failed to encode PNG: {error}"),
            )
        })?;
    Ok(out)
}

fn encode_jpeg(rgb: &RgbImage, quality: u8) -> Result<Vec<u8>, ToolError> {
    let mut out = Vec::new();
    JpegEncoder::new_with_quality(&mut out, quality)
        .write_image(
            rgb.as_raw(),
            rgb.width(),
            rgb.height(),
            image::ExtendedColorType::Rgb8,
        )
        .map_err(|error| {
            ToolError::new(
                "file.imageDecodeFailed",
                format!("failed to encode JPEG: {error}"),
            )
        })?;
    Ok(out)
}

fn flatten_to_rgb(img: &DynamicImage) -> RgbImage {
    if !img.color().has_alpha() {
        return img.to_rgb8();
    }
    let rgba = img.to_rgba8();
    let (width, height) = rgba.dimensions();
    let mut out = RgbImage::new(width, height);
    for (x, y, pixel) in rgba.enumerate_pixels() {
        let alpha = u16::from(pixel[3]);
        let inv = 255u16.saturating_sub(alpha);
        let blend = |channel: u8| -> u8 {
            ((u16::from(channel) * alpha + 255 * inv + 127) / 255) as u8
        };
        out.put_pixel(
            x,
            y,
            image::Rgb([blend(pixel[0]), blend(pixel[1]), blend(pixel[2])]),
        );
    }
    out
}

fn check_pixel_limit(width: u32, height: u32) -> Result<(), ToolError> {
    if width == 0 || height == 0 {
        return Err(ToolError::new(
            "file.imageDecodeFailed",
            "image has zero width or height",
        ));
    }
    let pixels = u64::from(width).saturating_mul(u64::from(height));
    if pixels > MAX_IMAGE_PIXELS {
        return Err(ToolError::new(
            "file.imageTooLarge",
            format!(
                "image dimensions ({width}x{height} = {pixels} pixels) exceed the {MAX_IMAGE_PIXELS}-pixel safety limit"
            ),
        )
        .with_details(serde_json::json!({
            "width": width,
            "height": height,
            "pixels": pixels,
            "maxPixels": MAX_IMAGE_PIXELS,
        })));
    }
    Ok(())
}

fn oriented_dimensions(width: u32, height: u32, orientation: Orientation) -> (u32, u32) {
    match orientation {
        Orientation::Rotate90
        | Orientation::Rotate270
        | Orientation::Rotate90FlipH
        | Orientation::Rotate270FlipH => (height, width),
        _ => (width, height),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use image::{ImageBuffer, Rgba};

    fn make_png(width: u32, height: u32) -> Vec<u8> {
        let img = ImageBuffer::from_fn(width, height, |x, y| {
            Rgba([
                (x.wrapping_mul(37) % 256) as u8,
                (y.wrapping_mul(53) % 256) as u8,
                ((x ^ y).wrapping_mul(17) % 256) as u8,
                255,
            ])
        });
        encode_png(&DynamicImage::ImageRgba8(img)).unwrap()
    }

    fn make_jpeg(width: u32, height: u32) -> Vec<u8> {
        let img = RgbImage::from_fn(width, height, |x, y| {
            image::Rgb([(x % 256) as u8, (y % 256) as u8, ((x + y) % 256) as u8])
        });
        encode_jpeg(&img, 85).unwrap()
    }

    #[test]
    fn magic_bytes_identify_raster_images_and_ignore_svg() {
        assert_eq!(
            detect_raster_image_magic(&make_png(2, 2)),
            Some(RasterImageFormat::Png)
        );
        assert_eq!(
            detect_raster_image_magic(&make_jpeg(2, 2)),
            Some(RasterImageFormat::Jpeg)
        );
        assert_eq!(
            detect_raster_image_magic(b"GIF89a\x01\x00\x01\x00"),
            Some(RasterImageFormat::Gif)
        );
        assert_eq!(
            detect_raster_image_magic(b"RIFF\x10\x00\x00\x00WEBP"),
            Some(RasterImageFormat::Webp)
        );
        assert_eq!(
            detect_raster_image_magic(b"<svg xmlns=\"http://www.w3.org/2000/svg\"></svg>"),
            None
        );
    }

    #[test]
    fn oversized_image_is_automatically_resized() {
        let png = make_png(2400, 1200);
        let processed = process_image_bytes(&png, None, None).unwrap();
        assert_eq!(processed.attachment.width, MAX_IMAGE_EDGE_PX);
        assert_eq!(processed.attachment.height, MAX_IMAGE_EDGE_PX / 2);
        assert_eq!(processed.attachment.original_width, Some(2400));
        assert_eq!(processed.attachment.original_height, Some(1200));
        assert_eq!(processed.attachment.resized, Some(true));
        assert!(processed.presented.bytes <= MAX_IMAGE_OUTPUT_BYTES);
    }

    #[test]
    fn small_image_passes_through_without_reencode() {
        let png = make_png(64, 32);
        let processed = process_image_bytes(&png, None, None).unwrap();
        assert_eq!(processed.attachment.media_type, "image/png");
        assert_eq!(processed.attachment.width, 64);
        assert_eq!(processed.attachment.height, 32);
        assert_eq!(processed.attachment.resized, None);
        assert_eq!(processed.attachment.bytes, png.len() as u64);
    }

    #[test]
    fn batch_budget_enforces_count_and_byte_limits() {
        let mut budget = BatchImageBudget::default();
        for _ in 0..MAX_BATCH_IMAGES {
            budget.reserve(100_000).unwrap();
        }
        let err = budget.reserve(100_000).unwrap_err();
        assert_eq!(err.code, "file.imageBatchLimitExceeded");

        let mut byte_budget = BatchImageBudget::default();
        byte_budget.reserve(MAX_BATCH_IMAGE_BYTES).unwrap();
        let err = byte_budget.reserve(1).unwrap_err();
        assert_eq!(err.code, "file.imageBatchLimitExceeded");
    }
}
