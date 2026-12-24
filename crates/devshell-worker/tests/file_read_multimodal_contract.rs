mod support;

use base64::{Engine as _, engine::general_purpose::STANDARD};
use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::PngEncoder;
use image::{ImageBuffer, ImageEncoder, Rgb, RgbImage, Rgba};
use lopdf::content::{Content, Operation};
use lopdf::{Document, Object, Stream, dictionary};
use serde_json::{Value, json};
use support::TestEnv;

fn make_png(w: u32, h: u32) -> Vec<u8> {
    let img = ImageBuffer::from_fn(w, h, |x, y| {
        Rgba([(x % 256) as u8, (y % 256) as u8, ((x + y) % 256) as u8, 255])
    });
    let mut out = Vec::new();
    PngEncoder::new(&mut out)
        .write_image(img.as_raw(), w, h, image::ExtendedColorType::Rgba8)
        .unwrap();
    out
}

fn make_jpeg(w: u32, h: u32) -> Vec<u8> {
    let img = RgbImage::from_fn(w, h, |x, y| Rgb([(x % 256) as u8, (y % 256) as u8, 128]));
    let mut out = Vec::new();
    JpegEncoder::new_with_quality(&mut out, 85)
        .write_image(img.as_raw(), w, h, image::ExtendedColorType::Rgb8)
        .unwrap();
    out
}

fn make_pdf_doc(
    page_texts: &[&str],
    title: Option<&str>,
    bookmarks: &[(&str, usize)],
    media_box: (i64, i64),
    xobject_img: Option<(i64, i64)>,
) -> Vec<u8> {
    let mut doc = Document::with_version("1.5");
    let pages_id = doc.new_object_id();
    let font_id = doc.add_object(dictionary! {
        "Type" => "Font", "Subtype" => "Type1", "BaseFont" => "Helvetica",
    });
    let mut resources = dictionary! { "Font" => dictionary! { "F1" => font_id } };
    if let Some((iw, ih)) = xobject_img {
        let img_id = doc.add_object(Stream::new(
            dictionary! {
                "Type" => "XObject", "Subtype" => "Image", "Width" => iw, "Height" => ih,
                "ColorSpace" => "DeviceGray", "BitsPerComponent" => 8,
            },
            vec![0u8; (iw * ih).min(64) as usize],
        ));
        resources.set("XObject", dictionary! { "Im0" => img_id });
    }
    let resources_id = doc.add_object(resources);

    let mut page_ids = Vec::new();
    for text in page_texts {
        let ops = if text.is_empty() {
            vec![]
        } else {
            vec![
                Operation::new("BT", vec![]),
                Operation::new("Tf", vec!["F1".into(), 12.into()]),
                Operation::new("Td", vec![72.into(), 720.into()]),
                Operation::new("Tj", vec![Object::string_literal(*text)]),
                Operation::new("ET", vec![]),
            ]
        };
        let content_id = doc.add_object(Stream::new(
            dictionary! {},
            Content { operations: ops }.encode().unwrap(),
        ));
        page_ids.push(doc.add_object(dictionary! {
            "Type" => "Page", "Parent" => pages_id,
            "MediaBox" => vec![0.into(), 0.into(), media_box.0.into(), media_box.1.into()],
            "Contents" => content_id, "Resources" => resources_id,
        }));
    }

    let kids: Vec<Object> = page_ids.iter().copied().map(Into::into).collect();
    doc.objects.insert(
        pages_id,
        Object::Dictionary(dictionary! {
            "Type" => "Pages", "Kids" => kids, "Count" => page_ids.len() as i64,
        }),
    );

    let mut catalog = dictionary! { "Type" => "Catalog", "Pages" => pages_id };
    if !bookmarks.is_empty() {
        let outlines_id = doc.new_object_id();
        let item_ids: Vec<_> = (0..bookmarks.len()).map(|_| doc.new_object_id()).collect();
        for (idx, (label, page_idx)) in bookmarks.iter().enumerate() {
            let mut item = dictionary! {
                "Title" => Object::string_literal(*label), "Parent" => outlines_id,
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
                "Type" => "Outlines", "First" => item_ids[0],
                "Last" => *item_ids.last().unwrap(), "Count" => bookmarks.len() as i64,
            }),
        );
        catalog.set("Outlines", outlines_id);
    }

    let catalog_id = doc.add_object(catalog);
    doc.trailer.set("Root", catalog_id);
    if let Some(title) = title {
        let info_id = doc.add_object(dictionary! { "Title" => Object::string_literal(title) });
        doc.trailer.set("Info", info_id);
    }
    let mut out = Vec::new();
    doc.save_to(&mut out).unwrap();
    out
}

fn make_pdf(page_texts: &[&str], title: Option<&str>, bookmarks: &[(&str, usize)]) -> Vec<u8> {
    make_pdf_doc(page_texts, title, bookmarks, (612, 792), None)
}

fn read_files(env: &TestEnv, instance: &str, id: &str, ctx: &str, files: Value) -> Value {
    env.tool_ok(instance, id, ctx, "file_read", json!({ "files": files }))
}

#[test]
fn file_read_identifies_images_by_magic_bytes_keeps_svg_text_and_supports_metadata_view() {
    let env = TestEnv::new();
    let instance = "file-read-images-magic";
    let png = make_png(48, 24);
    env.write("no_extension_png", &png);
    env.write("photo.jpg", make_jpeg(32, 16));
    env.write(
        "vector.svg",
        "<svg xmlns=\"http://www.w3.org/2000/svg\" width=\"10\" height=\"10\"></svg>\n",
    );
    env.start(instance);

    let meta = read_files(
        &env,
        instance,
        "1",
        "ctx-img",
        json!([
            { "path": "no_extension_png", "view": "metadata" },
            { "path": "photo.jpg", "view": "metadata" }
        ]),
    );
    assert!(meta.get("presentation").is_none(), "{meta}");
    for (idx, mime, w, h) in [(0, "image/png", 48, 24), (1, "image/jpeg", 32, 16)] {
        assert_eq!(meta["files"][idx]["metadata"]["mediaType"], mime);
        assert_eq!(meta["files"][idx]["metadata"]["width"], w);
        assert_eq!(meta["files"][idx]["metadata"]["height"], h);
    }

    let mixed = read_files(
        &env,
        instance,
        "2",
        "ctx-img",
        json!([{ "path": "no_extension_png" }, { "path": "vector.svg" }]),
    );
    assert_eq!(mixed["type"], "presented-tool-call-result");
    let files = mixed["result"]["files"].as_array().unwrap();
    assert_eq!(files[0]["view"], "image");
    assert_eq!(files[0]["mediaType"], "image/png");
    assert_eq!(files[0]["images"][0]["width"], 48);
    assert_eq!(files[0]["images"][0]["height"], 24);
    assert_eq!(files[1]["view"], "content");
    assert!(files[1]["content"].as_str().unwrap().contains("<svg"));

    let blocks = mixed["presentation"]["content"].as_array().unwrap();
    assert_eq!(blocks.len(), 1);
    assert_eq!(blocks[0]["type"], "image");
    assert_eq!(blocks[0]["mediaType"], "image/png");
    assert_eq!(blocks[0]["data"], STANDARD.encode(&png));
    env.stop(instance);
}

#[test]
fn file_read_resizes_oversized_images_and_enforces_batch_image_limit() {
    let env = TestEnv::new();
    let instance = "file-read-image-limits";
    env.write("huge.png", make_png(2200, 1100));
    let tiny = make_png(8, 8);
    for idx in 0..7 {
        env.write(&format!("t{idx}.png"), &tiny);
    }
    env.start(instance);

    let resized = read_files(
        &env,
        instance,
        "1",
        "ctx-limit",
        json!([{ "path": "huge.png" }]),
    );
    assert_eq!(resized["type"], "presented-tool-call-result");
    let img = &resized["result"]["files"][0]["images"][0];
    assert_eq!(img["resized"], true);
    assert_eq!(img["originalWidth"], 2200);
    assert_eq!(img["originalHeight"], 1100);
    assert_eq!(img["width"], 1568);
    assert_eq!(img["height"], 784);

    let batch = read_files(
        &env,
        instance,
        "2",
        "ctx-limit",
        json!(
            (0..7)
                .map(|i| json!({ "path": format!("t{i}.png") }))
                .collect::<Vec<_>>()
        ),
    );
    assert_eq!(batch["type"], "presented-tool-call-result");
    let files = batch["result"]["files"].as_array().unwrap();
    assert_eq!(files.len(), 7);
    assert_eq!(files[5]["view"], "image");
    assert_eq!(files[6]["error"]["code"], "file.imageBatchLimitExceeded");
    assert_eq!(
        batch["presentation"]["content"].as_array().unwrap().len(),
        6
    );
    env.stop(instance);
}

#[test]
fn file_read_extracts_pdf_metadata_outline_pages_and_handles_scanned_pdf() {
    let env = TestEnv::new();
    let instance = "file-read-pdf";
    env.write(
        "spec.pdf",
        make_pdf(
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
        ),
    );
    env.write("scan.pdf", make_pdf(&["", ""], Some("Scanned Doc"), &[]));
    env.start(instance);

    let meta = read_files(
        &env,
        instance,
        "1",
        "ctx-pdf",
        json!([{ "path": "spec.pdf", "view": "metadata" }, { "path": "scan.pdf", "view": "metadata" }]),
    );
    assert_eq!(meta["files"][0]["metadata"]["mediaType"], "application/pdf");
    assert_eq!(meta["files"][0]["metadata"]["pageCount"], 6);
    assert_eq!(
        meta["files"][0]["metadata"]["title"],
        "Portable Devshell Spec"
    );
    assert_eq!(meta["files"][0]["metadata"]["hasTextLayer"], true);
    assert_eq!(meta["files"][1]["metadata"]["pageCount"], 2);
    assert_eq!(meta["files"][1]["metadata"]["hasTextLayer"], false);

    let outline = read_files(
        &env,
        instance,
        "2",
        "ctx-pdf",
        json!([{ "path": "spec.pdf", "view": "outline" }]),
    );
    let outline_text = outline["files"][0]["content"].as_str().unwrap();
    for needle in ["p.1 Chapter 1", "p.3 Architecture", "p.6 Appendix"] {
        assert!(outline_text.contains(needle), "{outline_text}");
    }

    let auto = read_files(
        &env,
        instance,
        "3",
        "ctx-pdf",
        json!([{ "path": "spec.pdf" }]),
    );
    let entry = &auto["files"][0];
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

    let selected = read_files(
        &env,
        instance,
        "4",
        "ctx-pdf",
        json!([{ "path": "spec.pdf", "selector": "2,6" }]),
    );
    assert_eq!(selected["files"][0]["pages"], "2,6");
    let sel_text = selected["files"][0]["content"].as_str().unwrap();
    assert!(sel_text.contains("Page Two Details"), "{sel_text}");
    assert!(sel_text.contains("Page Six Appendix"), "{sel_text}");
    assert!(!sel_text.contains("Chapter One Introduction"), "{sel_text}");

    let scan = read_files(
        &env,
        instance,
        "5",
        "ctx-pdf",
        json!([{ "path": "scan.pdf" }]),
    );
    if scan["type"] == "presented-tool-call-result" {
        let scan_entry = &scan["result"]["files"][0];
        assert_eq!(scan_entry["view"], "image");
        assert_eq!(scan_entry["hasTextLayer"], false);
        assert_eq!(scan_entry["images"].as_array().unwrap().len(), 2);
        assert_eq!(scan["presentation"]["content"].as_array().unwrap().len(), 2);
    } else {
        assert_eq!(scan["files"][0]["hasTextLayer"], false);
        assert!(
            scan["files"][0]["content"]
                .as_str()
                .unwrap()
                .contains("no extractable text layer")
        );
    }
    env.stop(instance);
}

#[test]
fn file_read_renders_ipynb_cells_and_extracts_base64_output_images() {
    let env = TestEnv::new();
    let instance = "file-read-ipynb";
    let plot_b64 = STANDARD.encode(make_png(40, 30));
    let notebook = json!({
        "nbformat": 4, "nbformat_minor": 5, "metadata": { "kernelspec": { "language": "python" } },
        "cells": [
            { "cell_type": "markdown", "metadata": {}, "source": ["# Analysis\n", "Plot summary"] },
            {
                "cell_type": "code", "execution_count": 1, "metadata": {},
                "source": ["import matplotlib.pyplot as plt\n", "plt.plot([1, 2, 3])"],
                "outputs": [{
                    "output_type": "display_data", "metadata": {},
                    "data": { "image/png": plot_b64, "text/plain": "<Figure size 640x480>" }
                }]
            }
        ]
    });
    env.write(
        "eval.ipynb",
        serde_json::to_string_pretty(&notebook).unwrap(),
    );
    env.start(instance);

    let read = read_files(
        &env,
        instance,
        "1",
        "ctx-nb",
        json!([{ "path": "eval.ipynb" }]),
    );
    assert_eq!(read["type"], "presented-tool-call-result");
    let entry = &read["result"]["files"][0];
    assert_eq!(entry["view"], "content");
    assert_eq!(entry["mediaType"], "application/x-ipynb+json");
    let text = entry["content"].as_str().unwrap();
    for needle in [
        "## Cell 1 (markdown)",
        "```python",
        "[output image#1: cell 2 output 0",
    ] {
        assert!(text.contains(needle), "{text}");
    }
    assert!(
        !text.contains(&plot_b64),
        "raw base64 must be stripped from notebook text"
    );
    assert_eq!(entry["images"][0]["label"], "cell 2 output 0");
    assert_eq!(entry["images"][0]["width"], 40);
    assert_eq!(entry["images"][0]["height"], 30);

    let blocks = read["presentation"]["content"].as_array().unwrap();
    assert_eq!(blocks.len(), 1);
    assert_eq!(blocks[0]["type"], "image");
    assert_eq!(blocks[0]["data"], plot_b64);

    let slice = read_files(
        &env,
        instance,
        "2",
        "ctx-nb",
        json!([{ "path": "eval.ipynb", "selector": "1-2:raw" }]),
    );
    assert!(slice.get("presentation").is_none(), "{slice}");
    assert!(slice["files"][0].get("images").is_none(), "{slice}");

    let raw = read_files(
        &env,
        instance,
        "3",
        "ctx-nb",
        json!([{ "path": "eval.ipynb", "view": "raw" }]),
    );
    assert!(raw.get("presentation").is_none(), "{raw}");
    assert!(
        raw["files"][0]["content"]
            .as_str()
            .unwrap()
            .contains("\"nbformat\": 4")
    );
    env.stop(instance);
}

#[test]
fn file_read_supports_pdf_view_image_hybrid_pages_and_embedded_image_hints() {
    let env = TestEnv::new();
    let instance = "file-read-pdf-hybrid";
    env.write(
        "hybrid.pdf",
        make_pdf(
            &["Intro Text Page One", "", "Conclusion Text Page Three"],
            Some("Hybrid Report"),
            &[],
        ),
    );
    env.write(
        "diagram.pdf",
        make_pdf_doc(
            &["Figure 1 Architecture Diagram"],
            None,
            &[],
            (612, 792),
            Some((400, 300)),
        ),
    );
    env.write(
        "tiny.pdf",
        make_pdf_doc(
            &["Plain Text With Tiny Logo"],
            None,
            &[],
            (612, 792),
            Some((32, 32)),
        ),
    );
    env.write("notes.txt", "plain text");
    env.start(instance);

    let meta = read_files(
        &env,
        instance,
        "1",
        "ctx-hybrid",
        json!([{ "path": "diagram.pdf", "view": "metadata" }, { "path": "tiny.pdf", "view": "metadata" }]),
    );
    assert_eq!(meta["files"][0]["metadata"]["hasEmbeddedImages"], true);
    assert_eq!(meta["files"][1]["metadata"]["hasEmbeddedImages"], false);

    let diag = read_files(
        &env,
        instance,
        "2",
        "ctx-hybrid",
        json!([{ "path": "diagram.pdf" }]),
    );
    let diag_text = diag["files"][0]["content"].as_str().unwrap();
    assert!(
        diag_text.contains("contains embedded images"),
        "{diag_text}"
    );
    assert!(
        diag_text.contains("Figure 1 Architecture Diagram"),
        "{diag_text}"
    );

    let hybrid = read_files(
        &env,
        instance,
        "3",
        "ctx-hybrid",
        json!([{ "path": "hybrid.pdf", "selector": "1-3" }]),
    );
    if hybrid["type"] == "presented-tool-call-result" {
        let entry = &hybrid["result"]["files"][0];
        assert_eq!(entry["view"], "content");
        let text = entry["content"].as_str().unwrap();
        for needle in [
            "Intro Text Page One",
            "[scanned page rendered as image#1]",
            "Conclusion Text Page Three",
        ] {
            assert!(text.contains(needle), "{text}");
        }
        assert_eq!(entry["images"].as_array().unwrap().len(), 1);
        assert_eq!(entry["images"][0]["page"], 2);
        assert_eq!(
            hybrid["presentation"]["content"].as_array().unwrap().len(),
            1
        );
    } else {
        let text = hybrid["files"][0]["content"].as_str().unwrap();
        assert!(text.contains("Intro Text Page One"), "{text}");
        assert!(text.contains("Conclusion Text Page Three"), "{text}");
    }

    let visual = read_files(
        &env,
        instance,
        "4",
        "ctx-hybrid",
        json!([{ "path": "hybrid.pdf", "view": "image", "selector": "1,3" }]),
    );
    if visual["type"] == "presented-tool-call-result" {
        let entry = &visual["result"]["files"][0];
        assert_eq!(entry["view"], "image");
        assert_eq!(entry["hasTextLayer"], true);
        let text = entry["content"].as_str().unwrap();
        assert!(text.contains("Intro Text Page One"), "{text}");
        assert!(text.contains("Conclusion Text Page Three"), "{text}");
        assert_eq!(entry["images"].as_array().unwrap().len(), 2);
        assert_eq!(entry["images"][0]["page"], 1);
        assert_eq!(entry["images"][1]["page"], 3);
        assert_eq!(
            visual["presentation"]["content"].as_array().unwrap().len(),
            2
        );
    } else {
        assert_eq!(visual["files"][0]["error"]["code"], "file.pdfRasterFailed");
    }

    let plain_err = read_files(
        &env,
        instance,
        "5",
        "ctx-hybrid",
        json!([{ "path": "notes.txt", "view": "image" }]),
    );
    assert_eq!(
        plain_err["files"][0]["error"]["code"],
        "file.imageUnavailable"
    );
    env.stop(instance);
}

#[test]
fn file_read_pdf_next_selector_walks_all_pages_and_bounds_large_canvas_raster() {
    let env = TestEnv::new();
    let instance = "file-read-pdf-paginate";
    env.write(
        "seven.pdf",
        make_pdf(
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
        ),
    );
    env.write(
        "blueprint.pdf",
        make_pdf_doc(&[""], None, &[], (10000, 10000), None),
    );
    env.start(instance);

    let (mut selector, mut seen_pages, mut req_id, mut raster_available) =
        (None::<String>, Vec::new(), 1, true);
    loop {
        let mut req = json!({ "path": "seven.pdf", "view": "image" });
        if let Some(ref sel) = selector {
            req["selector"] = json!(sel);
        }
        let resp = read_files(
            &env,
            instance,
            &req_id.to_string(),
            "ctx-paginate",
            json!([req]),
        );
        req_id += 1;
        if resp["type"] != "presented-tool-call-result" {
            assert_eq!(resp["files"][0]["error"]["code"], "file.pdfRasterFailed");
            raster_available = false;
            break;
        }
        let entry = &resp["result"]["files"][0];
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

    let blueprint = read_files(
        &env,
        instance,
        "20",
        "ctx-paginate",
        json!([{ "path": "blueprint.pdf", "view": "image" }]),
    );
    if blueprint["type"] == "presented-tool-call-result" {
        let img = &blueprint["result"]["files"][0]["images"][0];
        assert!(img["width"].as_u64().unwrap() <= 1568, "{img}");
        assert!(img["height"].as_u64().unwrap() <= 1568, "{img}");
    }
    env.stop(instance);
}
