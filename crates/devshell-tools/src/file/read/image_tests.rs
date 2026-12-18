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
