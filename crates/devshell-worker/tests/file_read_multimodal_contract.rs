mod support;

use std::fs;

use base64::{Engine as _, engine::general_purpose::STANDARD};
use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::PngEncoder;
use image::{ImageBuffer, ImageEncoder, Rgb, RgbImage, Rgba};
use lopdf::content::{Content, Operation};
use lopdf::{Document, Object, Stream, dictionary};
use serde_json::{Value, json};
use support::TestEnv;

fn start(env: &TestEnv, instance: &str) {
    env.command()
        .current_dir(env.workspace())
        .args(["start", "--instance", instance])
        .assert()
        .success();
}

fn call(
    env: &TestEnv,
    instance: &str,
    id: &str,
    ctx_id: &str,
    method: &str,
    params: Value,
) -> Value {
    env.rpc(
        instance,
        "tool",
        &json!({
            "protocol": "rpc",
            "type": "request",
            "id": id,
            "method": method,
            "message": {
                "input": params,
                "context": {
                    "ctxId": ctx_id,
                    "source": "mcp",
                    "workspace": env.workspace()
                }
            }
        }),
    )
}

fn make_png(width: u32, height: u32) -> Vec<u8> {
    let img = ImageBuffer::from_fn(width, height, |x, y| {
        Rgba([(x % 256) as u8, (y % 256) as u8, ((x + y) % 256) as u8, 255])
    });
    let mut out = Vec::new();
    PngEncoder::new(&mut out)
        .write_image(img.as_raw(), width, height, image::ExtendedColorType::Rgba8)
        .unwrap();
    out
}

fn make_jpeg(width: u32, height: u32) -> Vec<u8> {
    let img = RgbImage::from_fn(width, height, |x, y| {
        Rgb([(x % 256) as u8, (y % 256) as u8, 128])
    });
    let mut out = Vec::new();
    JpegEncoder::new_with_quality(&mut out, 85)
        .write_image(img.as_raw(), width, height, image::ExtendedColorType::Rgb8)
        .unwrap();
    out
}

fn make_pdf(page_texts: &[&str], title: Option<&str>, bookmarks: &[(&str, usize)]) -> Vec<u8> {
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

    let mut page_ids = Vec::new();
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
        page_ids.push(page_id);
    }

    let kids: Vec<Object> = page_ids.iter().copied().map(Into::into).collect();
    doc.objects.insert(
        pages_id,
        Object::Dictionary(dictionary! {
            "Type" => "Pages",
            "Kids" => kids,
            "Count" => page_ids.len() as i64,
        }),
    );

    let mut catalog = dictionary! {
        "Type" => "Catalog",
        "Pages" => pages_id,
    };

    if !bookmarks.is_empty() {
        let outlines_id = doc.new_object_id();
        let item_ids: Vec<_> = (0..bookmarks.len()).map(|_| doc.new_object_id()).collect();
        for (idx, (label, page_idx)) in bookmarks.iter().enumerate() {
            let mut item = dictionary! {
                "Title" => Object::string_literal(*label),
                "Parent" => outlines_id,
                "Dest" => vec![page_ids[*page_idx].into(), "Fit".into()],
            };
            if idx + 1 < item_ids.len() {
                item.set("Next", item_ids[idx + 1]);
            }
            if idx > 0 {
                item.set("Prev", item_ids[idx - 1]);
            }
            doc.objects.insert(item_ids[idx], Object::Dictionary(item));
        }
        doc.objects.insert(
            outlines_id,
            Object::Dictionary(dictionary! {
                "Type" => "Outlines",
                "First" => item_ids[0],
                "Last" => *item_ids.last().unwrap(),
                "Count" => bookmarks.len() as i64,
            }),
        );
        catalog.set("Outlines", outlines_id);
    }

    let catalog_id = doc.add_object(catalog);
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
fn file_read_identifies_images_by_magic_bytes_keeps_svg_text_and_supports_metadata_view() {
    let env = TestEnv::new();
    let instance = "file-read-images-magic";
    let png = make_png(48, 24);
    let jpg = make_jpeg(32, 16);
    fs::write(env.workspace().join("no_extension_png"), &png).unwrap();
    fs::write(env.workspace().join("photo.jpg"), &jpg).unwrap();
    fs::write(
        env.workspace().join("vector.svg"),
        "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"10\" height=\"10\"></svg>\n",
    )
    .unwrap();
    start(&env, instance);

    // 1. Metadata view inspects MIME and dimensions without returning image blocks.
    let meta = call(
        &env,
        instance,
        "1",
        "ctx-img",
        "file_read",
        json!({
            "files": [
                { "path": "no_extension_png", "view": "metadata" },
                { "path": "photo.jpg", "view": "metadata" }
            ]
        }),
    );
    assert_eq!(meta["type"], "reply", "{meta}");
    // Pure metadata returns plain FileReadBatchOutput (no presentation envelope).
    assert!(meta["message"].get("presentation").is_none(), "{meta}");
    assert_eq!(
        meta["message"]["files"][0]["metadata"]["mediaType"],
        "image/png"
    );
    assert_eq!(meta["message"]["files"][0]["metadata"]["width"], 48);
    assert_eq!(meta["message"]["files"][0]["metadata"]["height"], 24);
    assert_eq!(
        meta["message"]["files"][1]["metadata"]["mediaType"],
        "image/jpeg"
    );
    assert_eq!(meta["message"]["files"][1]["metadata"]["width"], 32);
    assert_eq!(meta["message"]["files"][1]["metadata"]["height"], 16);

    // 2. Mixed batch: extensionless PNG + SVG (text) returns presentation envelope for image only.
    let mixed = call(
        &env,
        instance,
        "2",
        "ctx-img",
        "file_read",
        json!({
            "files": [
                { "path": "no_extension_png" },
                { "path": "vector.svg" }
            ]
        }),
    );
    assert_eq!(mixed["type"], "reply", "{mixed}");
    assert_eq!(mixed["message"]["type"], "presented-tool-call-result");
    let files = mixed["message"]["result"]["files"].as_array().unwrap();
    assert_eq!(files[0]["view"], "image");
    assert_eq!(files[0]["mediaType"], "image/png");
    assert_eq!(files[0]["images"][0]["width"], 48);
    assert_eq!(files[0]["images"][0]["height"], 24);
    assert_eq!(files[1]["view"], "content");
    assert!(files[1]["content"].as_str().unwrap().contains("<svg"));

    let blocks = mixed["message"]["presentation"]["content"]
        .as_array()
        .unwrap();
    assert_eq!(blocks.len(), 1);
    assert_eq!(blocks[0]["type"], "image");
    assert_eq!(blocks[0]["mediaType"], "image/png");
    assert_eq!(blocks[0]["data"], STANDARD.encode(&png));

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_read_resizes_oversized_images_and_enforces_batch_image_limit() {
    let env = TestEnv::new();
    let instance = "file-read-image-limits";
    fs::write(env.workspace().join("huge.png"), make_png(2200, 1100)).unwrap();
    let tiny = make_png(8, 8);
    for idx in 0..7 {
        fs::write(env.workspace().join(format!("t{idx}.png")), &tiny).unwrap();
    }
    start(&env, instance);

    let resized = call(
        &env,
        instance,
        "1",
        "ctx-limit",
        "file_read",
        json!({ "files": [{ "path": "huge.png" }] }),
    );
    assert_eq!(resized["type"], "reply", "{resized}");
    assert_eq!(resized["message"]["type"], "presented-tool-call-result");
    let img = &resized["message"]["result"]["files"][0]["images"][0];
    assert_eq!(img["resized"], true);
    assert_eq!(img["originalWidth"], 2200);
    assert_eq!(img["originalHeight"], 1100);
    assert_eq!(img["width"], 1568);
    assert_eq!(img["height"], 784);

    let batch = call(
        &env,
        instance,
        "2",
        "ctx-limit",
        "file_read",
        json!({
            "files": (0..7).map(|i| json!({ "path": format!("t{i}.png") })).collect::<Vec<_>>()
        }),
    );
    assert_eq!(batch["type"], "reply", "{batch}");
    assert_eq!(batch["message"]["type"], "presented-tool-call-result");
    let files = batch["message"]["result"]["files"].as_array().unwrap();
    assert_eq!(files.len(), 7);
    assert_eq!(files[5]["view"], "image");
    assert_eq!(files[6]["error"]["code"], "file.imageBatchLimitExceeded");
    let blocks = batch["message"]["presentation"]["content"]
        .as_array()
        .unwrap();
    assert_eq!(blocks.len(), 6);

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_read_extracts_pdf_metadata_outline_pages_and_handles_scanned_pdf() {
    let env = TestEnv::new();
    let instance = "file-read-pdf";
    let text_pdf = make_pdf(
        &[
            "Chapter One Introduction",
            "Page Two Details",
            "Page Three Architecture",
            "Page Four Benchmarks",
            "Page Five Summary",
            "Page Six Appendix",
        ],
        Some("Portable Devshell Spec"),
        &[("Chapter 1", 0), ("Architecture", 2), ("Appendix", 5)],
    );
    let scanned_pdf = make_pdf(&["", ""], Some("Scanned Doc"), &[]);
    fs::write(env.workspace().join("spec.pdf"), &text_pdf).unwrap();
    fs::write(env.workspace().join("scan.pdf"), &scanned_pdf).unwrap();
    start(&env, instance);

    // 1. Metadata view
    let meta = call(
        &env,
        instance,
        "1",
        "ctx-pdf",
        "file_read",
        json!({
            "files": [
                { "path": "spec.pdf", "view": "metadata" },
                { "path": "scan.pdf", "view": "metadata" }
            ]
        }),
    );
    assert_eq!(meta["type"], "reply", "{meta}");
    assert_eq!(
        meta["message"]["files"][0]["metadata"]["mediaType"],
        "application/pdf"
    );
    assert_eq!(meta["message"]["files"][0]["metadata"]["pageCount"], 6);
    assert_eq!(
        meta["message"]["files"][0]["metadata"]["title"],
        "Portable Devshell Spec"
    );
    assert_eq!(
        meta["message"]["files"][0]["metadata"]["hasTextLayer"],
        true
    );
    assert_eq!(meta["message"]["files"][1]["metadata"]["pageCount"], 2);
    assert_eq!(
        meta["message"]["files"][1]["metadata"]["hasTextLayer"],
        false
    );

    // 2. Outline view
    let outline = call(
        &env,
        instance,
        "2",
        "ctx-pdf",
        "file_read",
        json!({ "files": [{ "path": "spec.pdf", "view": "outline" }] }),
    );
    assert_eq!(outline["type"], "reply", "{outline}");
    let outline_text = outline["message"]["files"][0]["content"].as_str().unwrap();
    assert!(outline_text.contains("p.1 Chapter 1"), "{outline_text}");
    assert!(outline_text.contains("p.3 Architecture"), "{outline_text}");
    assert!(outline_text.contains("p.6 Appendix"), "{outline_text}");

    // 3. Auto view returns pages 1-5 and nextSelector "6-6"
    let auto = call(
        &env,
        instance,
        "3",
        "ctx-pdf",
        "file_read",
        json!({ "files": [{ "path": "spec.pdf" }] }),
    );
    assert_eq!(auto["type"], "reply", "{auto}");
    let entry = &auto["message"]["files"][0];
    assert_eq!(entry["view"], "content");
    assert_eq!(entry["pageCount"], 6);
    assert_eq!(entry["pages"], "1-5");
    assert_eq!(entry["nextSelector"], "6");
    assert!(
        entry["content"]
            .as_str()
            .unwrap()
            .contains("Chapter One Introduction")
    );

    // 4. Explicit page selector "2,6"
    let selected = call(
        &env,
        instance,
        "4",
        "ctx-pdf",
        "file_read",
        json!({ "files": [{ "path": "spec.pdf", "selector": "2,6" }] }),
    );
    assert_eq!(selected["type"], "reply", "{selected}");
    let sel_entry = &selected["message"]["files"][0];
    assert_eq!(sel_entry["pages"], "2,6");
    let sel_text = sel_entry["content"].as_str().unwrap();
    assert!(sel_text.contains("Page Two Details"), "{sel_text}");
    assert!(sel_text.contains("Page Six Appendix"), "{sel_text}");
    assert!(!sel_text.contains("Chapter One Introduction"), "{sel_text}");

    // 5. Scanned PDF: rasterizes via pdftoppm/mutool if available, otherwise returns clean guidance
    let scan = call(
        &env,
        instance,
        "5",
        "ctx-pdf",
        "file_read",
        json!({ "files": [{ "path": "scan.pdf" }] }),
    );
    assert_eq!(scan["type"], "reply", "{scan}");
    if scan["message"]["type"] == "presented-tool-call-result" {
        let scan_entry = &scan["message"]["result"]["files"][0];
        assert_eq!(scan_entry["view"], "image");
        assert_eq!(scan_entry["hasTextLayer"], false);
        assert_eq!(scan_entry["images"].as_array().unwrap().len(), 2);
        assert_eq!(
            scan["message"]["presentation"]["content"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
    } else {
        let scan_entry = &scan["message"]["files"][0];
        assert_eq!(scan_entry["hasTextLayer"], false);
        assert!(
            scan_entry["content"]
                .as_str()
                .unwrap()
                .contains("no extractable text layer")
        );
    }

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_read_renders_ipynb_cells_and_extracts_base64_output_images() {
    let env = TestEnv::new();
    let instance = "file-read-ipynb";
    let plot_png = make_png(40, 30);
    let plot_b64 = STANDARD.encode(&plot_png);
    let notebook = json!({
        "nbformat": 4,
        "nbformat_minor": 5,
        "metadata": { "kernelspec": { "language": "python" } },
        "cells": [
            {
                "cell_type": "markdown",
                "metadata": {},
                "source": ["# Analysis\n", "Plot summary"]
            },
            {
                "cell_type": "code",
                "execution_count": 1,
                "metadata": {},
                "source": ["import matplotlib.pyplot as plt\n", "plt.plot([1, 2, 3])"],
                "outputs": [
                    {
                        "output_type": "display_data",
                        "metadata": {},
                        "data": {
                            "image/png": plot_b64,
                            "text/plain": "<Figure size 640x480>"
                        }
                    }
                ]
            }
        ]
    });
    fs::write(
        env.workspace().join("eval.ipynb"),
        serde_json::to_string_pretty(&notebook).unwrap(),
    )
    .unwrap();
    start(&env, instance);

    let read = call(
        &env,
        instance,
        "1",
        "ctx-nb",
        "file_read",
        json!({ "files": [{ "path": "eval.ipynb" }] }),
    );
    assert_eq!(read["type"], "reply", "{read}");
    assert_eq!(read["message"]["type"], "presented-tool-call-result");
    let entry = &read["message"]["result"]["files"][0];
    assert_eq!(entry["view"], "content");
    assert_eq!(entry["mediaType"], "application/x-ipynb+json");
    let text = entry["content"].as_str().unwrap();
    assert!(text.contains("## Cell 1 (markdown)"), "{text}");
    assert!(text.contains("```python"), "{text}");
    assert!(text.contains("[output image#1: cell 2 output 0"), "{text}");
    assert!(
        !text.contains(&plot_b64),
        "raw base64 must be stripped from notebook text"
    );
    assert_eq!(entry["images"][0]["label"], "cell 2 output 0");
    assert_eq!(entry["images"][0]["width"], 40);
    assert_eq!(entry["images"][0]["height"], 30);

    let blocks = read["message"]["presentation"]["content"]
        .as_array()
        .unwrap();
    assert_eq!(blocks.len(), 1);
    assert_eq!(blocks[0]["type"], "image");
    assert_eq!(blocks[0]["data"], plot_b64);

    // Selecting only Cell 1 lines does not attach Cell 2's image or wrap in presentation
    let slice = call(
        &env,
        instance,
        "2",
        "ctx-nb",
        "file_read",
        json!({ "files": [{ "path": "eval.ipynb", "selector": "1-2:raw" }] }),
    );
    assert_eq!(slice["type"], "reply", "{slice}");
    assert!(slice["message"].get("presentation").is_none(), "{slice}");
    assert!(
        slice["message"]["files"][0].get("images").is_none(),
        "{slice}"
    );

    // view=raw returns the exact JSON source without presentation images
    let raw = call(
        &env,
        instance,
        "3",
        "ctx-nb",
        "file_read",
        json!({ "files": [{ "path": "eval.ipynb", "view": "raw" }] }),
    );
    assert_eq!(raw["type"], "reply", "{raw}");
    assert!(raw["message"].get("presentation").is_none(), "{raw}");
    assert!(
        raw["message"]["files"][0]["content"]
            .as_str()
            .unwrap()
            .contains("\"nbformat\": 4")
    );

    env.json_command(&["stop", "--instance", instance]);
}

fn make_pdf_with_xobject_image(text: &str, img_width: i64, img_height: i64) -> Vec<u8> {
    let mut doc = Document::with_version("1.5");
    let pages_id = doc.new_object_id();
    let font_id = doc.add_object(dictionary! {
        "Type" => "Font",
        "Subtype" => "Type1",
        "BaseFont" => "Helvetica",
    });
    let img_xobj_id = doc.add_object(Stream::new(
        dictionary! {
            "Type" => "XObject",
            "Subtype" => "Image",
            "Width" => img_width,
            "Height" => img_height,
            "ColorSpace" => "DeviceGray",
            "BitsPerComponent" => 8,
        },
        vec![0u8; (img_width * img_height).min(64) as usize],
    ));
    let resources_id = doc.add_object(dictionary! {
        "Font" => dictionary! { "F1" => font_id },
        "XObject" => dictionary! { "Im0" => img_xobj_id },
    });
    let content = Content {
        operations: vec![
            Operation::new("BT", vec![]),
            Operation::new("Tf", vec!["F1".into(), 12.into()]),
            Operation::new("Td", vec![72.into(), 720.into()]),
            Operation::new("Tj", vec![Object::string_literal(text)]),
            Operation::new("ET", vec![]),
        ],
    };
    let content_id = doc.add_object(Stream::new(dictionary! {}, content.encode().unwrap()));
    let page_id = doc.add_object(dictionary! {
        "Type" => "Page",
        "Parent" => pages_id,
        "MediaBox" => vec![0.into(), 0.into(), 612.into(), 792.into()],
        "Contents" => content_id,
        "Resources" => resources_id,
    });
    doc.objects.insert(
        pages_id,
        Object::Dictionary(dictionary! {
            "Type" => "Pages",
            "Kids" => vec![page_id.into()],
            "Count" => 1,
        }),
    );
    let catalog_id = doc.add_object(dictionary! {
        "Type" => "Catalog",
        "Pages" => pages_id,
    });
    doc.trailer.set("Root", catalog_id);
    let mut out = Vec::new();
    doc.save_to(&mut out).unwrap();
    out
}

#[test]
fn file_read_supports_pdf_view_image_hybrid_pages_and_embedded_image_hints() {
    let env = TestEnv::new();
    let instance = "file-read-pdf-hybrid";
    let hybrid_pdf = make_pdf(
        &["Intro Text Page One", "", "Conclusion Text Page Three"],
        Some("Hybrid Report"),
        &[],
    );
    let diagram_pdf = make_pdf_with_xobject_image("Figure 1 Architecture Diagram", 400, 300);
    let tiny_icon_pdf = make_pdf_with_xobject_image("Plain Text With Tiny Logo", 32, 32);
    fs::write(env.workspace().join("hybrid.pdf"), &hybrid_pdf).unwrap();
    fs::write(env.workspace().join("diagram.pdf"), &diagram_pdf).unwrap();
    fs::write(env.workspace().join("tiny.pdf"), &tiny_icon_pdf).unwrap();
    fs::write(env.workspace().join("notes.txt"), "plain text").unwrap();
    start(&env, instance);

    // 1. Metadata detects significant embedded images (>=128x128) and ignores tiny logos
    let meta = call(
        &env,
        instance,
        "1",
        "ctx-hybrid",
        "file_read",
        json!({
            "files": [
                { "path": "diagram.pdf", "view": "metadata" },
                { "path": "tiny.pdf", "view": "metadata" }
            ]
        }),
    );
    assert_eq!(meta["type"], "reply", "{meta}");
    assert_eq!(
        meta["message"]["files"][0]["metadata"]["hasEmbeddedImages"],
        true
    );
    assert_eq!(
        meta["message"]["files"][1]["metadata"]["hasEmbeddedImages"],
        false
    );

    // 2. view=auto on diagram.pdf annotates embedded image hint in page header
    let diag_auto = call(
        &env,
        instance,
        "2",
        "ctx-hybrid",
        "file_read",
        json!({ "files": [{ "path": "diagram.pdf" }] }),
    );
    assert_eq!(diag_auto["type"], "reply", "{diag_auto}");
    let diag_text = diag_auto["message"]["files"][0]["content"]
        .as_str()
        .unwrap();
    assert!(
        diag_text.contains("contains embedded images"),
        "{diag_text}"
    );
    assert!(
        diag_text.contains("Figure 1 Architecture Diagram"),
        "{diag_text}"
    );

    // 3. Hybrid PDF: pages 1 & 3 return text, page 2 is rasterized alongside text when pdftoppm/mutool exists
    let hybrid = call(
        &env,
        instance,
        "3",
        "ctx-hybrid",
        "file_read",
        json!({ "files": [{ "path": "hybrid.pdf", "selector": "1-3" }] }),
    );
    assert_eq!(hybrid["type"], "reply", "{hybrid}");
    if hybrid["message"]["type"] == "presented-tool-call-result" {
        let entry = &hybrid["message"]["result"]["files"][0];
        assert_eq!(entry["view"], "content");
        let text = entry["content"].as_str().unwrap();
        assert!(text.contains("Intro Text Page One"), "{text}");
        assert!(
            text.contains("[scanned page rendered as image#1]"),
            "{text}"
        );
        assert!(text.contains("Conclusion Text Page Three"), "{text}");
        assert_eq!(entry["images"].as_array().unwrap().len(), 1);
        assert_eq!(entry["images"][0]["page"], 2);
        assert_eq!(
            hybrid["message"]["presentation"]["content"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
    } else {
        let text = hybrid["message"]["files"][0]["content"].as_str().unwrap();
        assert!(text.contains("Intro Text Page One"), "{text}");
        assert!(text.contains("Conclusion Text Page Three"), "{text}");
    }

    // 4. Explicit view=image on a text-layer PDF returns BOTH extracted text and rendered page images
    let visual = call(
        &env,
        instance,
        "4",
        "ctx-hybrid",
        "file_read",
        json!({ "files": [{ "path": "hybrid.pdf", "view": "image", "selector": "1,3" }] }),
    );
    assert_eq!(visual["type"], "reply", "{visual}");
    if visual["message"]["type"] == "presented-tool-call-result" {
        let entry = &visual["message"]["result"]["files"][0];
        assert_eq!(entry["view"], "image");
        assert_eq!(entry["hasTextLayer"], true);
        let text = entry["content"].as_str().unwrap();
        assert!(text.contains("Intro Text Page One"), "{text}");
        assert!(text.contains("Conclusion Text Page Three"), "{text}");
        assert_eq!(entry["images"].as_array().unwrap().len(), 2);
        assert_eq!(entry["images"][0]["page"], 1);
        assert_eq!(entry["images"][1]["page"], 3);
        assert_eq!(
            visual["message"]["presentation"]["content"]
                .as_array()
                .unwrap()
                .len(),
            2
        );
    } else {
        assert_eq!(
            visual["message"]["files"][0]["error"]["code"],
            "file.pdfRasterFailed"
        );
    }

    // 5. view=image on a plain text file returns per-item file.imageUnavailable error
    let plain_err = call(
        &env,
        instance,
        "5",
        "ctx-hybrid",
        "file_read",
        json!({ "files": [{ "path": "notes.txt", "view": "image" }] }),
    );
    assert_eq!(plain_err["type"], "reply", "{plain_err}");
    assert_eq!(
        plain_err["message"]["files"][0]["error"]["code"],
        "file.imageUnavailable"
    );

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_read_pdf_next_selector_walks_all_pages_and_bounds_large_canvas_raster() {
    let env = TestEnv::new();
    let instance = "file-read-pdf-paginate";
    let seven_pages = make_pdf(
        &[
            "Page 1 Alpha",
            "Page 2 Beta",
            "Page 3 Gamma",
            "Page 4 Delta",
            "Page 5 Epsilon",
            "Page 6 Zeta",
            "Page 7 Eta",
        ],
        Some("Seven Page Doc"),
        &[],
    );
    // Build a 1-page PDF with an enormous 10000x10000 pt (~139x139 inch) MediaBox.
    let mut big_doc = Document::with_version("1.5");
    let pages_id = big_doc.new_object_id();
    let content_id = big_doc.add_object(Stream::new(dictionary! {}, Vec::new()));
    let page_id = big_doc.add_object(dictionary! {
        "Type" => "Page",
        "Parent" => pages_id,
        "MediaBox" => vec![0.into(), 0.into(), 10000.into(), 10000.into()],
        "Contents" => content_id,
    });
    big_doc.objects.insert(
        pages_id,
        Object::Dictionary(dictionary! {
            "Type" => "Pages",
            "Kids" => vec![page_id.into()],
            "Count" => 1,
        }),
    );
    let catalog_id = big_doc.add_object(dictionary! {
        "Type" => "Catalog",
        "Pages" => pages_id,
    });
    big_doc.trailer.set("Root", catalog_id);
    let mut huge_canvas_pdf = Vec::new();
    big_doc.save_to(&mut huge_canvas_pdf).unwrap();

    fs::write(env.workspace().join("seven.pdf"), &seven_pages).unwrap();
    fs::write(env.workspace().join("blueprint.pdf"), &huge_canvas_pdf).unwrap();
    start(&env, instance);

    // 1. Walk all 7 pages via view=image using returned nextSelector without losing pages 5-7.
    let mut selector: Option<String> = None;
    let mut seen_pages: Vec<u64> = Vec::new();
    let mut req_id = 1;
    let mut raster_available = true;
    loop {
        let mut req = json!({ "path": "seven.pdf", "view": "image" });
        if let Some(ref sel) = selector {
            req["selector"] = json!(sel);
        }
        let resp = call(
            &env,
            instance,
            &req_id.to_string(),
            "ctx-paginate",
            "file_read",
            json!({ "files": [req] }),
        );
        req_id += 1;
        assert_eq!(resp["type"], "reply", "{resp}");
        if resp["message"]["type"] != "presented-tool-call-result" {
            assert_eq!(
                resp["message"]["files"][0]["error"]["code"],
                "file.pdfRasterFailed"
            );
            raster_available = false;
            break;
        }
        let entry = &resp["message"]["result"]["files"][0];
        for img in entry["images"].as_array().unwrap() {
            seen_pages.push(img["page"].as_u64().unwrap());
        }
        selector = entry["nextSelector"].as_str().map(ToOwned::to_owned);
        if selector.is_none() || req_id > 10 {
            break;
        }
    }
    if raster_available {
        assert_eq!(seen_pages, vec![1, 2, 3, 4, 5, 6, 7]);
    }

    // 2. Oversized 10000x10000 pt canvas rasterizes bounded to <= 1568x1568 px.
    let blueprint = call(
        &env,
        instance,
        "20",
        "ctx-paginate",
        "file_read",
        json!({ "files": [{ "path": "blueprint.pdf", "view": "image" }] }),
    );
    assert_eq!(blueprint["type"], "reply", "{blueprint}");
    if blueprint["message"]["type"] == "presented-tool-call-result" {
        let img = &blueprint["message"]["result"]["files"][0]["images"][0];
        assert!(img["width"].as_u64().unwrap() <= 1568, "{img}");
        assert!(img["height"].as_u64().unwrap() <= 1568, "{img}");
    }

    env.json_command(&["stop", "--instance", instance]);
}
