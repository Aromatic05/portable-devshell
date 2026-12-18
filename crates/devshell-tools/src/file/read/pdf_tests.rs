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
