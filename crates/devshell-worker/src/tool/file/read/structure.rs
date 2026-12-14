use std::collections::BTreeSet;
use std::path::Path;

use crate::tool::ToolError;
use crate::tool::file::model::FileParseStatus;

const MAX_OUTLINE_ENTRIES: usize = 200;
const MAX_SIGNATURE_BYTES: usize = 240;

pub struct StructureOutline {
    pub content: String,
    pub seen_lines: Vec<usize>,
    pub language: String,
    pub parse_status: FileParseStatus,
    pub truncated: bool,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum OutlineLanguage {
    Rust,
    TypeScript,
    Tsx,
    JavaScript,
    Python,
    Markdown,
    C,
    Cpp,
    Go,
    Java,
    Kotlin,
}

struct OutlineEntry {
    depth: usize,
    end_line: usize,
    exact_signature: bool,
    label: String,
    signature: String,
    start_line: usize,
}

pub fn supports(path: &Path) -> bool {
    language_for(path).is_some()
}

pub fn outline(path: &Path, source: &str) -> Result<Option<StructureOutline>, ToolError> {
    let Some((language_name, language)) = language_for(path) else {
        return Ok(None);
    };

    let (mut entries, partial) = match language {
        OutlineLanguage::Markdown => (outline_markdown(source), false),
        OutlineLanguage::Python => (outline_python(source), false),
        _ => outline_braced(source, language),
    };

    if entries.is_empty() {
        return Ok(None);
    }

    let truncated = entries.len() > MAX_OUTLINE_ENTRIES;
    entries.truncate(MAX_OUTLINE_ENTRIES);
    let mut seen_lines = BTreeSet::new();
    let content = entries
        .into_iter()
        .map(|entry| {
            if entry.exact_signature {
                seen_lines.insert(entry.start_line);
            }
            format!(
                "{}{}-{} {} :: {}",
                "  ".repeat(entry.depth),
                entry.start_line,
                entry.end_line,
                entry.label,
                entry.signature
            )
        })
        .collect::<Vec<_>>()
        .join("\n");

    Ok(Some(StructureOutline {
        content,
        seen_lines: seen_lines.into_iter().collect(),
        language: language_name.to_string(),
        parse_status: if partial {
            FileParseStatus::Partial
        } else {
            FileParseStatus::Complete
        },
        truncated,
    }))
}

fn language_for(path: &Path) -> Option<(&'static str, OutlineLanguage)> {
    let ext = path.extension()?.to_string_lossy().to_ascii_lowercase();
    Some(match ext.as_str() {
        "rs" => ("rust", OutlineLanguage::Rust),
        "ts" | "mts" | "cts" => ("typescript", OutlineLanguage::TypeScript),
        "tsx" => ("tsx", OutlineLanguage::Tsx),
        "js" | "mjs" | "cjs" | "jsx" => ("javascript", OutlineLanguage::JavaScript),
        "py" => ("python", OutlineLanguage::Python),
        "md" | "markdown" => ("markdown", OutlineLanguage::Markdown),
        "c" | "h" => ("c", OutlineLanguage::C),
        "cc" | "cpp" | "cxx" | "hpp" | "hh" | "hxx" => ("cpp", OutlineLanguage::Cpp),
        "go" => ("go", OutlineLanguage::Go),
        "java" => ("java", OutlineLanguage::Java),
        "kt" | "kts" => ("kotlin", OutlineLanguage::Kotlin),
        _ => return None,
    })
}

// ============================================================================
// Markdown Outline
// ============================================================================

fn outline_markdown(source: &str) -> Vec<OutlineEntry> {
    let lines: Vec<&str> = source.lines().collect();
    let mut raw_headings: Vec<(usize, usize, String, String, bool)> = Vec::new();
    let mut fence: Option<(u8, usize)> = None;

    let mut i = 0;
    while i < lines.len() {
        let line = lines[i];
        let trimmed = line.trim_start();

        if let Some((fence_ch, fence_len)) = fence {
            let count = trimmed.bytes().take_while(|&b| b == fence_ch).count();
            if count >= fence_len && trimmed[count..].trim().is_empty() {
                fence = None;
            }
            i += 1;
            continue;
        }
        if let Some(first) = trimmed.bytes().next()
            && (first == b'`' || first == b'~')
        {
            let count = trimmed.bytes().take_while(|&b| b == first).count();
            if count >= 3 && (first == b'~' || !trimmed[count..].contains('`')) {
                fence = Some((first, count));
                i += 1;
                continue;
            }
        }

        // ATX heading: `# Title` .. `###### Title`
        let hashes = trimmed.bytes().take_while(|&b| b == b'#').count();
        if (1..=6).contains(&hashes) {
            let rest = &trimmed[hashes..];
            if rest.is_empty() || rest.starts_with([' ', '\t']) {
                let title = rest.trim().trim_end_matches('#').trim();
                let (sig, exact) = format_signature(trimmed);
                raw_headings.push((i + 1, hashes, format!("heading {title}"), sig, exact));
                i += 1;
                continue;
            }
        }

        // Setext heading: non-empty line followed by `===` or `---`
        if !trimmed.is_empty() && i + 1 < lines.len() {
            let next = lines[i + 1].trim();
            if next.len() >= 3
                && (next.bytes().all(|b| b == b'=') || next.bytes().all(|b| b == b'-'))
            {
                let level = if next.starts_with('=') { 1 } else { 2 };
                let title = trimmed.trim();
                let (sig, exact) = format_signature(trimmed);
                raw_headings.push((i + 1, level, format!("heading {title}"), sig, exact));
                i += 2;
                continue;
            }
        }

        i += 1;
    }

    let total_lines = lines.len().max(1);
    let mut entries = Vec::with_capacity(raw_headings.len().min(MAX_OUTLINE_ENTRIES + 1));
    let mut level_stack: Vec<usize> = Vec::new();
    for (idx, (start_line, level, label, sig, exact)) in raw_headings.iter().enumerate() {
        while level_stack.last().is_some_and(|&top| top >= *level) {
            level_stack.pop();
        }
        let depth = level_stack.len();
        level_stack.push(*level);

        let end_line = raw_headings[idx + 1..]
            .iter()
            .find(|(_, next_level, _, _, _)| *next_level <= *level)
            .map(|(next_start, _, _, _, _)| next_start.saturating_sub(1).max(*start_line))
            .unwrap_or(total_lines);

        entries.push(OutlineEntry {
            depth,
            end_line,
            exact_signature: *exact,
            label: label.clone(),
            signature: sig.clone(),
            start_line: *start_line,
        });
        if entries.len() > MAX_OUTLINE_ENTRIES {
            break;
        }
    }
    entries
}

// ============================================================================
// Python Outline (indentation-based)
// ============================================================================

fn outline_python(source: &str) -> Vec<OutlineEntry> {
    let lines: Vec<&str> = source.lines().collect();
    let mut entries = Vec::new();
    let mut in_triple: Option<&str> = None;
    let mut containers: Vec<(usize, usize)> = Vec::new(); // (indent, end_line)

    for (idx, &raw) in lines.iter().enumerate() {
        let line_no = idx + 1;
        let trimmed = raw.trim();

        if let Some(delim) = in_triple {
            if trimmed.contains(delim) {
                in_triple = None;
            }
            continue;
        }
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }

        // Track standalone triple-quoted docstrings / multiline strings.
        for delim in ["\"\"\"", "'''"] {
            let count = trimmed.matches(delim).count();
            if count % 2 == 1 {
                in_triple = Some(delim);
                break;
            }
        }
        if in_triple.is_some() {
            continue;
        }

        let indent = leading_indent(raw);
        while containers
            .last()
            .is_some_and(|&(c_indent, c_end)| indent <= c_indent || line_no > c_end)
        {
            containers.pop();
        }
        let depth = containers.len();

        let (label, is_block) = if trimmed.starts_with("import ") || trimmed.starts_with("from ") {
            ("import".to_string(), false)
        } else if let Some(rest) = trimmed.strip_prefix("class ") {
            let name = first_ident(rest).unwrap_or("");
            let label = if name.is_empty() {
                "class".to_string()
            } else {
                format!("class {name}")
            };
            (label, true)
        } else if let Some(rest) = trimmed
            .strip_prefix("async def ")
            .or_else(|| trimmed.strip_prefix("def "))
        {
            let name = first_ident(rest).unwrap_or("");
            let label = if name.is_empty() {
                "fn".to_string()
            } else {
                format!("fn {name}")
            };
            (label, true)
        } else {
            continue;
        };

        let end_line = if is_block {
            find_python_block_end(&lines, idx, indent)
        } else {
            line_no
        };
        let (sig, exact) = format_signature(raw.trim_start());
        entries.push(OutlineEntry {
            depth,
            end_line,
            exact_signature: exact,
            label,
            signature: sig,
            start_line: line_no,
        });
        if trimmed.starts_with("class ") && end_line > line_no {
            containers.push((indent, end_line));
        }
        if entries.len() > MAX_OUTLINE_ENTRIES {
            break;
        }
    }

    entries
}

fn leading_indent(line: &str) -> usize {
    let mut indent = 0;
    for b in line.bytes() {
        match b {
            b' ' => indent += 1,
            b'\t' => indent += 4,
            _ => break,
        }
    }
    indent
}

fn find_python_block_end(lines: &[&str], start_idx: usize, base_indent: usize) -> usize {
    let mut last_non_empty = start_idx + 1;
    let mut i = start_idx + 1;
    while i < lines.len() {
        let trimmed = lines[i].trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            i += 1;
            continue;
        }
        if leading_indent(lines[i]) <= base_indent {
            break;
        }
        last_non_empty = i + 1;
        i += 1;
    }
    last_non_empty
}

// ============================================================================
// Brace-delimited Languages (Rust, TS/TSX, JS, C/C++, Go, Java, Kotlin)
// ============================================================================

struct ScannedLine {
    code: String,
    depth_before: isize,
    depth_after: isize,
    opens_brace: bool,
}

fn scan_braced_lines(lines: &[&str], language: OutlineLanguage) -> (Vec<ScannedLine>, bool) {
    let mut out = Vec::with_capacity(lines.len());
    let mut block_comment_depth: usize = 0;
    let mut brace_depth: isize = 0;
    let mut saw_negative = false;
    let mut in_backtick = false;
    let mut rust_raw_hashes: Option<usize> = None;

    let nested_block_comments = matches!(language, OutlineLanguage::Rust | OutlineLanguage::Kotlin);
    let supports_backtick = matches!(
        language,
        OutlineLanguage::TypeScript
            | OutlineLanguage::Tsx
            | OutlineLanguage::JavaScript
            | OutlineLanguage::Go
    );

    for &raw in lines {
        let bytes = raw.as_bytes();
        let len = bytes.len();
        let depth_before = brace_depth;
        let mut code = String::with_capacity(len);
        let mut opens_brace = false;
        let mut i = 0;

        while i < len {
            // Inside Rust raw string r#"..."#
            if let Some(hashes) = rust_raw_hashes {
                if bytes[i] == b'"' {
                    let mut h = 0;
                    while h < hashes && i + 1 + h < len && bytes[i + 1 + h] == b'#' {
                        h += 1;
                    }
                    if h == hashes {
                        rust_raw_hashes = None;
                        i += 1 + hashes;
                        continue;
                    }
                }
                i += 1;
                continue;
            }

            // Inside multi-line block comment
            if block_comment_depth > 0 {
                if nested_block_comments && i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'*'
                {
                    block_comment_depth += 1;
                    i += 2;
                } else if i + 1 < len && bytes[i] == b'*' && bytes[i + 1] == b'/' {
                    block_comment_depth -= 1;
                    i += 2;
                } else {
                    i += 1;
                }
                continue;
            }

            // Inside multi-line template / raw backtick string
            if in_backtick {
                if bytes[i] == b'\\' && language != OutlineLanguage::Go && i + 1 < len {
                    i += 2;
                    continue;
                }
                if bytes[i] == b'`' {
                    in_backtick = false;
                }
                i += 1;
                continue;
            }

            // Line comment `//`
            if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'/' {
                break;
            }
            // Block comment `/*`
            if i + 1 < len && bytes[i] == b'/' && bytes[i + 1] == b'*' {
                block_comment_depth = 1;
                i += 2;
                continue;
            }

            // Rust raw string literal r#"..."# or br#"..."#
            if language == OutlineLanguage::Rust
                && bytes[i] == b'r'
                && (i == 0
                    || !is_ident_byte(bytes[i - 1])
                    || (bytes[i - 1] == b'b' && (i == 1 || !is_ident_byte(bytes[i - 2]))))
            {
                let mut j = i + 1;
                while j < len && bytes[j] == b'#' {
                    j += 1;
                }
                if j < len && bytes[j] == b'"' {
                    rust_raw_hashes = Some(j - (i + 1));
                    code.push(' ');
                    i = j + 1;
                    continue;
                }
            }

            // Double-quoted string
            if bytes[i] == b'"' {
                code.push(' ');
                i += 1;
                while i < len {
                    if bytes[i] == b'\\' && i + 1 < len {
                        i += 2;
                        continue;
                    }
                    if bytes[i] == b'"' {
                        i += 1;
                        break;
                    }
                    i += 1;
                }
                continue;
            }

            // Single-quoted string/char (in Rust, avoid confusing lifetime `'a` with char `'a'`)
            if bytes[i] == b'\'' {
                if language == OutlineLanguage::Rust {
                    if let Some(end) = rust_char_literal_end(bytes, i) {
                        code.push(' ');
                        i = end;
                        continue;
                    }
                    code.push('\'');
                    i += 1;
                    continue;
                } else {
                    code.push(' ');
                    i += 1;
                    while i < len {
                        if bytes[i] == b'\\' && i + 1 < len {
                            i += 2;
                            continue;
                        }
                        if bytes[i] == b'\'' {
                            i += 1;
                            break;
                        }
                        i += 1;
                    }
                    continue;
                }
            }

            // Backtick string
            if supports_backtick && bytes[i] == b'`' {
                code.push(' ');
                in_backtick = true;
                i += 1;
                continue;
            }

            let ch = raw[i..].chars().next().unwrap();
            if ch == '{' {
                brace_depth += 1;
                opens_brace = true;
            } else if ch == '}' {
                brace_depth -= 1;
                if brace_depth < 0 {
                    saw_negative = true;
                }
            }
            code.push(ch);
            i += ch.len_utf8();
        }

        out.push(ScannedLine {
            code,
            depth_before,
            depth_after: brace_depth,
            opens_brace,
        });
    }

    let partial = saw_negative || brace_depth != 0 || block_comment_depth != 0;
    (out, partial)
}

fn rust_char_literal_end(bytes: &[u8], start: usize) -> Option<usize> {
    let len = bytes.len();
    if start + 2 >= len {
        return None;
    }
    if bytes[start + 1] == b'\\' {
        let mut j = start + 2;
        while j < len && j <= start + 12 {
            if bytes[j] == b'\'' {
                return Some(j + 1);
            }
            j += 1;
        }
        None
    } else {
        // UTF-8 single character followed immediately by closing `'`
        let rest = std::str::from_utf8(&bytes[start + 1..]).ok()?;
        let ch = rest.chars().next()?;
        let close = start + 1 + ch.len_utf8();
        if close < len && bytes[close] == b'\'' {
            Some(close + 1)
        } else {
            None
        }
    }
}

struct ContainerFrame {
    close_line: usize,
    brace_depth: isize,
    allows_methods: bool,
}

struct DeclMatch {
    label: String,
    is_container: bool,
    allows_methods: bool,
    expects_block: bool,
}

fn outline_braced(source: &str, language: OutlineLanguage) -> (Vec<OutlineEntry>, bool) {
    let lines: Vec<&str> = source.lines().collect();
    let (scanned, partial) = scan_braced_lines(&lines, language);
    let mut entries = Vec::new();
    let mut containers: Vec<ContainerFrame> = Vec::new();

    for idx in 0..lines.len() {
        let line_no = idx + 1;
        let sc = &scanned[idx];
        while containers
            .last()
            .is_some_and(|frame| line_no > frame.close_line || sc.depth_before < frame.brace_depth)
        {
            containers.pop();
        }

        let trimmed_code = sc.code.trim();
        if trimmed_code.is_empty() {
            continue;
        }

        let in_top_level = sc.depth_before == 0;
        let active_container = containers
            .last()
            .filter(|frame| sc.depth_before == frame.brace_depth);
        if !in_top_level && active_container.is_none() {
            continue;
        }
        let in_method_container = active_container.is_some_and(|frame| frame.allows_methods);

        let Some(decl) = match_braced_decl(
            trimmed_code,
            lines[idx].trim(),
            language,
            in_method_container,
        ) else {
            continue;
        };

        let end_line = find_braced_item_end(&scanned, idx, decl.expects_block);
        let depth = containers.len();
        let (sig, exact) = format_signature(lines[idx].trim_start());
        entries.push(OutlineEntry {
            depth,
            end_line,
            exact_signature: exact,
            label: decl.label,
            signature: sig,
            start_line: line_no,
        });

        if decl.is_container && end_line > line_no {
            containers.push(ContainerFrame {
                close_line: end_line,
                brace_depth: sc.depth_before + 1,
                allows_methods: decl.allows_methods,
            });
        }

        if entries.len() > MAX_OUTLINE_ENTRIES {
            break;
        }
    }

    (entries, partial)
}

fn find_braced_item_end(scanned: &[ScannedLine], start_idx: usize, expects_block: bool) -> usize {
    let base_depth = scanned[start_idx].depth_before;
    let mut opened = false;
    let lookahead_limit = (start_idx + 12).min(scanned.len());

    for (i, line) in scanned.iter().enumerate().skip(start_idx) {
        if line.opens_brace && line.depth_after >= base_depth {
            opened = true;
        }
        if opened {
            if line.depth_after <= base_depth {
                return i + 1;
            }
        } else {
            if line.code.contains(';') {
                return i + 1;
            }
            if !expects_block || i + 1 >= lookahead_limit {
                return start_idx + 1;
            }
        }
    }
    scanned.len().max(start_idx + 1)
}

fn match_braced_decl(
    code: &str,
    raw: &str,
    language: OutlineLanguage,
    in_method_container: bool,
) -> Option<DeclMatch> {
    match language {
        OutlineLanguage::Rust => match_rust_decl(code, raw),
        OutlineLanguage::TypeScript | OutlineLanguage::Tsx => {
            match_ts_js_decl(code, true, in_method_container)
        }
        OutlineLanguage::JavaScript => match_ts_js_decl(code, false, in_method_container),
        OutlineLanguage::Go => match_go_decl(code),
        OutlineLanguage::C | OutlineLanguage::Cpp => match_c_cpp_decl(code, language),
        OutlineLanguage::Java | OutlineLanguage::Kotlin => {
            match_java_kotlin_decl(code, language, in_method_container)
        }
        OutlineLanguage::Python | OutlineLanguage::Markdown => None,
    }
}

fn match_rust_decl(code: &str, raw: &str) -> Option<DeclMatch> {
    let rest = strip_rust_prefixes(code);
    if rest.starts_with("use ") || rest == "use" {
        return Some(DeclMatch {
            label: "use".to_string(),
            is_container: false,
            allows_methods: false,
            expects_block: false,
        });
    }
    if let Some(after) = rest.strip_prefix("mod ") {
        let name = first_ident(after)?;
        return Some(DeclMatch {
            label: format!("mod {name}"),
            is_container: true,
            allows_methods: false,
            expects_block: !code.contains(';'),
        });
    }
    if let Some(after) = rest.strip_prefix("fn ") {
        let name = first_ident(after)?;
        return Some(DeclMatch {
            label: format!("fn {name}"),
            is_container: false,
            allows_methods: false,
            expects_block: true,
        });
    }
    if let Some(after) = rest.strip_prefix("struct ") {
        let name = first_ident(after)?;
        return Some(DeclMatch {
            label: format!("struct {name}"),
            is_container: false,
            allows_methods: false,
            expects_block: !code.contains(';'),
        });
    }
    if let Some(after) = rest.strip_prefix("enum ") {
        let name = first_ident(after)?;
        return Some(DeclMatch {
            label: format!("enum {name}"),
            is_container: false,
            allows_methods: false,
            expects_block: true,
        });
    }
    if let Some(after) = rest.strip_prefix("trait ") {
        let name = first_ident(after)?;
        return Some(DeclMatch {
            label: format!("trait {name}"),
            is_container: true,
            allows_methods: false,
            expects_block: true,
        });
    }
    if rest.starts_with("impl ") || rest.starts_with("impl<") {
        let head = raw.split('{').next().unwrap_or(raw).trim();
        return Some(DeclMatch {
            label: compact(head),
            is_container: true,
            allows_methods: false,
            expects_block: true,
        });
    }
    if let Some(after) = rest.strip_prefix("type ") {
        let name = first_ident(after)?;
        return Some(DeclMatch {
            label: format!("type {name}"),
            is_container: false,
            allows_methods: false,
            expects_block: false,
        });
    }
    if let Some(after) = rest.strip_prefix("const ") {
        // `const fn` was already stripped by `strip_rust_prefixes`
        let name = first_ident(after)?;
        return Some(DeclMatch {
            label: format!("const {name}"),
            is_container: false,
            allows_methods: false,
            expects_block: false,
        });
    }
    if let Some(after) = rest.strip_prefix("static ") {
        let after = after.strip_prefix("mut ").unwrap_or(after);
        let name = first_ident(after)?;
        return Some(DeclMatch {
            label: format!("static {name}"),
            is_container: false,
            allows_methods: false,
            expects_block: false,
        });
    }
    if let Some(after) = rest.strip_prefix("macro_rules!") {
        let name = first_ident(after.trim_start())?;
        return Some(DeclMatch {
            label: format!("macro {name}"),
            is_container: false,
            allows_methods: false,
            expects_block: true,
        });
    }
    None
}

fn strip_rust_prefixes(mut s: &str) -> &str {
    loop {
        s = s.trim_start();
        if let Some(rest) = s.strip_prefix("pub") {
            if let Some(after) = rest.strip_prefix('(')
                && let Some(close) = after.find(')')
            {
                s = &after[close + 1..];
                continue;
            }
            if rest.starts_with([' ', '\t']) {
                s = rest;
                continue;
            }
        }
        if let Some(rest) = s.strip_prefix("default ") {
            s = rest;
            continue;
        }
        if let Some(rest) = s.strip_prefix("async ") {
            s = rest;
            continue;
        }
        if let Some(rest) = s.strip_prefix("unsafe ") {
            s = rest;
            continue;
        }
        if s.starts_with("const fn ") || s.starts_with("const unsafe ") {
            s = &s["const ".len()..];
            continue;
        }
        if let Some(rest) = s.strip_prefix("extern ") {
            let trimmed = rest.trim_start();
            // Skip optional ABI string (replaced by space in scanned code) or bare `extern fn`
            if trimmed.starts_with("fn ") || trimmed.starts_with("unsafe ") {
                s = trimmed;
                continue;
            }
        }
        break;
    }
    s.trim_start()
}

fn match_ts_js_decl(code: &str, is_ts: bool, in_method_container: bool) -> Option<DeclMatch> {
    let rest = strip_ts_js_prefixes(code);

    if rest.starts_with("import ") || rest == "import" {
        return Some(DeclMatch {
            label: "import".to_string(),
            is_container: false,
            allows_methods: false,
            expects_block: false,
        });
    }
    if let Some(after) = rest
        .strip_prefix("function* ")
        .or_else(|| rest.strip_prefix("function "))
    {
        let name = first_ident(after)?;
        return Some(DeclMatch {
            label: format!("fn {name}"),
            is_container: false,
            allows_methods: false,
            expects_block: true,
        });
    }
    if let Some(after) = rest.strip_prefix("class ") {
        let name = first_ident(after)?;
        return Some(DeclMatch {
            label: format!("class {name}"),
            is_container: true,
            allows_methods: true,
            expects_block: true,
        });
    }
    if is_ts {
        if let Some(after) = rest.strip_prefix("interface ") {
            let name = first_ident(after)?;
            return Some(DeclMatch {
                label: format!("interface {name}"),
                is_container: true,
                allows_methods: true,
                expects_block: true,
            });
        }
        if let Some(after) = rest.strip_prefix("type ") {
            let name = first_ident(after)?;
            return Some(DeclMatch {
                label: format!("type {name}"),
                is_container: false,
                allows_methods: false,
                expects_block: false,
            });
        }
        if let Some(after) = rest.strip_prefix("enum ") {
            let name = first_ident(after)?;
            return Some(DeclMatch {
                label: format!("enum {name}"),
                is_container: false,
                allows_methods: false,
                expects_block: true,
            });
        }
        if let Some(after) = rest
            .strip_prefix("namespace ")
            .or_else(|| rest.strip_prefix("module "))
        {
            let name = first_ident(after)?;
            return Some(DeclMatch {
                label: format!("module {name}"),
                is_container: true,
                allows_methods: false,
                expects_block: true,
            });
        }
    }
    if let Some(after) = rest
        .strip_prefix("const ")
        .or_else(|| rest.strip_prefix("let "))
        && code.contains("=>")
    {
        let name = first_ident(after)?;
        return Some(DeclMatch {
            label: format!("fn {name}"),
            is_container: false,
            allows_methods: false,
            expects_block: true,
        });
    }
    if in_method_container {
        let method_rest = rest
            .strip_prefix("get ")
            .or_else(|| rest.strip_prefix("set "))
            .unwrap_or(rest);
        let name = first_ident(method_rest)?;
        if !matches!(
            name,
            "if" | "for" | "while" | "switch" | "catch" | "return" | "throw" | "new" | "else"
        ) {
            let after_name = method_rest[name.len()..].trim_start();
            let has_params = after_name.starts_with('(')
                || (after_name.starts_with('<') && after_name.contains('('));
            if has_params {
                return Some(DeclMatch {
                    label: format!("method {name}"),
                    is_container: false,
                    allows_methods: false,
                    expects_block: !code.contains(';'),
                });
            }
        }
    }
    None
}

fn strip_ts_js_prefixes(mut s: &str) -> &str {
    loop {
        s = s.trim_start();
        let next = s
            .strip_prefix("export ")
            .or_else(|| s.strip_prefix("default "))
            .or_else(|| s.strip_prefix("declare "))
            .or_else(|| s.strip_prefix("abstract "))
            .or_else(|| s.strip_prefix("async "))
            .or_else(|| s.strip_prefix("public "))
            .or_else(|| s.strip_prefix("private "))
            .or_else(|| s.strip_prefix("protected "))
            .or_else(|| s.strip_prefix("static "))
            .or_else(|| s.strip_prefix("readonly "))
            .or_else(|| s.strip_prefix("override "))
            .or_else(|| s.strip_prefix("const enum ").map(|_| &s["const ".len()..]));
        if let Some(rest) = next {
            s = rest;
        } else {
            break;
        }
    }
    s.trim_start()
}

fn match_go_decl(code: &str) -> Option<DeclMatch> {
    if let Some(after) = code.strip_prefix("package ") {
        let name = first_ident(after)?;
        return Some(DeclMatch {
            label: format!("package {name}"),
            is_container: false,
            allows_methods: false,
            expects_block: false,
        });
    }
    if code.starts_with("import ") || code == "import(" || code == "import (" {
        return Some(DeclMatch {
            label: "import".to_string(),
            is_container: false,
            allows_methods: false,
            expects_block: false,
        });
    }
    if let Some(after) = code.strip_prefix("type ") {
        let name = first_ident(after)?;
        let kind = if after.contains("struct") {
            "struct"
        } else if after.contains("interface") {
            "interface"
        } else {
            "type"
        };
        return Some(DeclMatch {
            label: format!("{kind} {name}"),
            is_container: false,
            allows_methods: false,
            expects_block: code.contains('{'),
        });
    }
    if let Some(after) = code.strip_prefix("func ") {
        let trimmed = after.trim_start();
        if let Some(recv) = trimmed.strip_prefix('(')
            && let Some(close) = recv.find(')')
        {
            let name = first_ident(recv[close + 1..].trim_start())?;
            return Some(DeclMatch {
                label: format!("method {name}"),
                is_container: false,
                allows_methods: false,
                expects_block: true,
            });
        }
        let name = first_ident(trimmed)?;
        return Some(DeclMatch {
            label: format!("fn {name}"),
            is_container: false,
            allows_methods: false,
            expects_block: true,
        });
    }
    None
}

fn match_c_cpp_decl(code: &str, language: OutlineLanguage) -> Option<DeclMatch> {
    if code.starts_with('#') {
        return None;
    }
    if language == OutlineLanguage::Cpp
        && let Some(after) = code.strip_prefix("namespace ")
    {
        let name = first_ident(after).unwrap_or("anonymous");
        return Some(DeclMatch {
            label: format!("namespace {name}"),
            is_container: true,
            allows_methods: false,
            expects_block: true,
        });
    }
    for (kw, is_container) in [
        ("class ", true),
        ("struct ", false),
        ("enum class ", false),
        ("enum ", false),
        ("union ", false),
    ] {
        if let Some(after) = code.strip_prefix(kw) {
            let name = first_ident(after)?;
            let label_kind = kw.split_whitespace().next().unwrap();
            return Some(DeclMatch {
                label: format!("{label_kind} {name}"),
                is_container: is_container && !code.contains(';'),
                allows_methods: is_container,
                expects_block: !code.contains(';'),
            });
        }
    }
    // Function definition: contains `ident(...)` and `{` (or multi-line signature without `;` or `=`)
    if !code.contains(';')
        && !code.contains('=')
        && let Some(paren) = code.find('(')
    {
        let before = code[..paren].trim_end();
        let name = last_cpp_ident(before)?;
        if !matches!(
            name,
            "if" | "for" | "while" | "switch" | "catch" | "return" | "sizeof" | "else" | "do"
        ) && (code.contains('{') || code.ends_with(')') || code.ends_with("const"))
        {
            return Some(DeclMatch {
                label: format!("fn {name}"),
                is_container: false,
                allows_methods: false,
                expects_block: true,
            });
        }
    }
    None
}

fn match_java_kotlin_decl(
    code: &str,
    language: OutlineLanguage,
    in_method_container: bool,
) -> Option<DeclMatch> {
    let mut s = code;
    loop {
        s = s.trim_start();
        let next = s
            .strip_prefix("public ")
            .or_else(|| s.strip_prefix("private "))
            .or_else(|| s.strip_prefix("protected "))
            .or_else(|| s.strip_prefix("internal "))
            .or_else(|| s.strip_prefix("static "))
            .or_else(|| s.strip_prefix("final "))
            .or_else(|| s.strip_prefix("abstract "))
            .or_else(|| s.strip_prefix("open "))
            .or_else(|| s.strip_prefix("sealed "))
            .or_else(|| s.strip_prefix("data "))
            .or_else(|| s.strip_prefix("suspend "))
            .or_else(|| s.strip_prefix("override "))
            .or_else(|| s.strip_prefix("inline "))
            .or_else(|| s.strip_prefix("synchronized "));
        if let Some(rest) = next {
            s = rest;
        } else {
            break;
        }
    }
    if s.starts_with("import ") {
        return Some(DeclMatch {
            label: "import".to_string(),
            is_container: false,
            allows_methods: false,
            expects_block: false,
        });
    }
    for kw in ["class ", "interface ", "enum ", "object ", "record "] {
        if let Some(after) = s.strip_prefix(kw) {
            let name = first_ident(after)?;
            return Some(DeclMatch {
                label: format!("{} {name}", kw.trim()),
                is_container: true,
                allows_methods: true,
                expects_block: true,
            });
        }
    }
    if language == OutlineLanguage::Kotlin
        && let Some(after) = s.strip_prefix("fun ")
    {
        let after = if let Some(gt) = after.starts_with('<').then(|| after.find('>')).flatten() {
            after[gt + 1..].trim_start()
        } else {
            after
        };
        let name = first_ident(after)?;
        let kind = if in_method_container { "method" } else { "fn" };
        return Some(DeclMatch {
            label: format!("{kind} {name}"),
            is_container: false,
            allows_methods: false,
            expects_block: code.contains('{'),
        });
    }
    if language == OutlineLanguage::Java
        && in_method_container
        && !s.contains(';')
        && !s.contains('=')
        && let Some(paren) = s.find('(')
    {
        let name = last_cpp_ident(s[..paren].trim_end())?;
        if !matches!(name, "if" | "for" | "while" | "switch" | "catch" | "return") {
            return Some(DeclMatch {
                label: format!("method {name}"),
                is_container: false,
                allows_methods: false,
                expects_block: true,
            });
        }
    }
    None
}

fn is_ident_byte(b: u8) -> bool {
    b.is_ascii_alphanumeric() || b == b'_' || b == b'$'
}

fn first_ident(s: &str) -> Option<&str> {
    let s = s.trim_start();
    let end = s.bytes().take_while(|&b| is_ident_byte(b)).count();
    (end > 0).then(|| &s[..end])
}

fn last_cpp_ident(s: &str) -> Option<&str> {
    let bytes = s.as_bytes();
    let mut end = bytes.len();
    while end > 0 && bytes[end - 1].is_ascii_whitespace() {
        end -= 1;
    }
    let mut start = end;
    while start > 0 && (is_ident_byte(bytes[start - 1]) || bytes[start - 1] == b':') {
        start -= 1;
    }
    let candidate = &s[start..end];
    let bare = candidate.rsplit("::").next().unwrap_or(candidate);
    (!bare.is_empty() && !bare.bytes().next().unwrap().is_ascii_digit()).then_some(bare)
}

fn format_signature(line: &str) -> (String, bool) {
    let first = line.lines().next().unwrap_or("");
    if first.len() <= MAX_SIGNATURE_BYTES {
        return (first.to_string(), true);
    }
    let mut end = MAX_SIGNATURE_BYTES;
    while !first.is_char_boundary(end) {
        end -= 1;
    }
    (format!("{}…", &first[..end]), false)
}

fn compact(value: &str) -> String {
    let compact = value.split_whitespace().collect::<Vec<_>>().join(" ");
    if compact.len() <= MAX_SIGNATURE_BYTES {
        return compact;
    }
    let mut end = MAX_SIGNATURE_BYTES;
    while !compact.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}…", &compact[..end])
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn outlines_rust_hierarchy_ignoring_braces_in_strings_and_comments() {
        let src = r#"use std::io;

pub struct Demo;

impl Demo {
    // comment with { brace
    pub fn first() {
        let s = "string with } brace";
    }
    pub fn second() {}
}
"#;
        let out = outline(Path::new("demo.rs"), src).unwrap().unwrap();
        assert_eq!(out.language, "rust");
        assert_eq!(out.parse_status, FileParseStatus::Complete);
        assert!(out.content.contains("1-1 use :: use std::io;"), "{}", out.content);
        assert!(out.content.contains("3-3 struct Demo :: pub struct Demo;"), "{}", out.content);
        assert!(out.content.contains("5-11 impl Demo :: impl Demo {"), "{}", out.content);
        assert!(out.content.contains("  7-9 fn first :: pub fn first() {"), "{}", out.content);
        assert!(out.content.contains("  10-10 fn second :: pub fn second() {}"), "{}", out.content);
    }

    #[test]
    fn outlines_typescript_class_and_arrow_functions() {
        let src = "import { foo } from './foo';\n\nexport class Service {\n    async run(id: string) {\n        return id;\n    }\n}\n\nexport const helper = (x: number) => {\n    return x + 1;\n};\n";
        let out = outline(Path::new("service.ts"), src).unwrap().unwrap();
        assert_eq!(out.language, "typescript");
        assert!(out.content.contains("1-1 import ::"), "{}", out.content);
        assert!(out.content.contains("3-7 class Service ::"), "{}", out.content);
        assert!(out.content.contains("  4-6 method run ::"), "{}", out.content);
        assert!(out.content.contains("9-11 fn helper ::"), "{}", out.content);
    }

    #[test]
    fn outlines_python_classes_and_functions() {
        let src = "import os\n\nclass Worker:\n    def run(self):\n        return 1\n\ndef top():\n    pass\n";
        let out = outline(Path::new("worker.py"), src).unwrap().unwrap();
        assert_eq!(out.language, "python");
        assert!(out.content.contains("1-1 import ::"), "{}", out.content);
        assert!(out.content.contains("3-5 class Worker ::"), "{}", out.content);
        assert!(out.content.contains("  4-5 fn run ::"), "{}", out.content);
        assert!(out.content.contains("7-8 fn top ::"), "{}", out.content);
    }

    #[test]
    fn outlines_markdown_skipping_fenced_code_blocks() {
        let src = "# Title\n\n```sh\n# not a heading\n```\n\n## Section\ntext\n";
        let out = outline(Path::new("README.md"), src).unwrap().unwrap();
        assert_eq!(out.language, "markdown");
        assert!(out.content.contains("1-8 heading Title :: # Title"), "{}", out.content);
        assert!(out.content.contains("  7-8 heading Section :: ## Section"), "{}", out.content);
        assert!(!out.content.contains("not a heading"), "{}", out.content);
    }

    #[test]
    fn outlines_c_and_go_files() {
        let c_src = "struct Node {\n    int v;\n};\n\nstatic int compute(int x) {\n    return x + 1;\n}\n";
        let c_out = outline(Path::new("node.c"), c_src).unwrap().unwrap();
        assert_eq!(c_out.language, "c");
        assert!(c_out.content.contains("1-3 struct Node"), "{}", c_out.content);
        assert!(c_out.content.contains("5-7 fn compute"), "{}", c_out.content);

        let go_src = "package main\n\ntype Server struct {\n    port int\n}\n\nfunc (s *Server) Start() {\n}\n";
        let go_out = outline(Path::new("server.go"), go_src).unwrap().unwrap();
        assert_eq!(go_out.language, "go");
        assert!(go_out.content.contains("3-5 struct Server"), "{}", go_out.content);
        assert!(go_out.content.contains("7-8 method Start"), "{}", go_out.content);
    }
}
