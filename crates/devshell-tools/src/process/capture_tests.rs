use super::*;

#[test]
fn inline_truncation_preserves_multibyte_utf8_boundaries() {
    let mut kept = Vec::new();
    for _ in 0..400_000 {
        kept.extend_from_slice("你好世界🚀\n".as_bytes());
    }
    let mut output = StreamOutput {
        kept,
        middle_truncated: false,
        head_len: 0,
        tail_truncated: false,
        artifact_draft: None,
        artifact_warning: None,
    };
    enforce_inline_rpc_budget(&mut output);
    assert!(output.is_truncated());
    assert!(output.middle_truncated);
    let rendered = render_inline_stream(&output);
    assert!(rendered.contains("... [output omitted] ..."));
    assert!(
        !rendered.contains('\u{FFFD}'),
        "truncation must not split UTF-8 codepoints"
    );
}

#[test]
fn tail_truncation_with_non_empty_bytes_does_not_split_middle() {
    let output = StreamOutput {
        kept: b"line1\nline2\nline3".to_vec(),
        middle_truncated: false,
        head_len: 0,
        tail_truncated: true,
        artifact_draft: None,
        artifact_warning: None,
    };
    let rendered = render_inline_stream(&output);
    assert_eq!(
        rendered,
        "line1\nline2\nline3\n... [capture limit reached; further output omitted] ...\n"
    );
    assert!(!rendered.contains("... [output omitted] ..."));
}

#[test]
fn tail_truncation_with_empty_bytes_returns_empty_string() {
    let output = StreamOutput {
        kept: Vec::new(),
        middle_truncated: false,
        head_len: 0,
        tail_truncated: true,
        artifact_draft: None,
        artifact_warning: None,
    };
    assert_eq!(render_inline_stream(&output), "");
}

#[test]
fn middle_truncation_with_multibyte_utf8_preserves_head_len_boundary() {
    let head = "你🚀".as_bytes(); // 3 + 4 = 7 bytes
    let tail = "世A界".as_bytes(); // 3 + 1 + 3 = 7 bytes
    // Slice head in the middle of 🚀 (keep 3 + 2 = 5 bytes) and tail in the middle of 世 (skip 1 byte)
    let mut kept = Vec::new();
    kept.extend_from_slice(&head[..5]);
    let head_len = kept.len();
    kept.extend_from_slice(&tail[1..]);

    let output = StreamOutput {
        kept,
        middle_truncated: true,
        head_len,
        tail_truncated: false,
        artifact_draft: None,
        artifact_warning: None,
    };
    let rendered = render_inline_stream(&output);
    assert_eq!(rendered, "你\n... [output omitted] ...\nA界");
    assert!(
        !rendered.contains('\u{FFFD}'),
        "middle truncation must not emit replacement char: {rendered:?}"
    );

    let both = StreamOutput {
        tail_truncated: true,
        ..output
    };
    let rendered_both = render_inline_stream(&both);
    assert_eq!(
        rendered_both,
        "你\n... [output omitted] ...\nA界\n... [capture limit reached; further output omitted] ...\n"
    );
}
