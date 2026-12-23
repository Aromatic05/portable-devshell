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
    assert!(
        out.content.contains("1-1 use :: use std::io;"),
        "{}",
        out.content
    );
    assert!(
        out.content.contains("3-3 struct Demo :: pub struct Demo;"),
        "{}",
        out.content
    );
    assert!(
        out.content.contains("5-11 impl Demo :: impl Demo {"),
        "{}",
        out.content
    );
    assert!(
        out.content.contains("  7-9 fn first :: pub fn first() {"),
        "{}",
        out.content
    );
    assert!(
        out.content
            .contains("  10-10 fn second :: pub fn second() {}"),
        "{}",
        out.content
    );
}

#[test]
fn outlines_typescript_class_and_arrow_functions() {
    let src = "import { foo } from './foo';\n\nexport class Service {\n    async run(id: string) {\n        return id;\n    }\n}\n\nexport const helper = (x: number) => {\n    return x + 1;\n};\n";
    let out = outline(Path::new("service.ts"), src).unwrap().unwrap();
    assert_eq!(out.language, "typescript");
    assert!(out.content.contains("1-1 import ::"), "{}", out.content);
    assert!(
        out.content.contains("3-7 class Service ::"),
        "{}",
        out.content
    );
    assert!(
        out.content.contains("  4-6 method run ::"),
        "{}",
        out.content
    );
    assert!(out.content.contains("9-11 fn helper ::"), "{}", out.content);
}

#[test]
fn outlines_python_classes_and_functions() {
    let src = "import os\n\nclass Worker:\n    def run(self):\n        return 1\n\ndef top():\n    pass\n";
    let out = outline(Path::new("worker.py"), src).unwrap().unwrap();
    assert_eq!(out.language, "python");
    assert!(out.content.contains("1-1 import ::"), "{}", out.content);
    assert!(
        out.content.contains("3-5 class Worker ::"),
        "{}",
        out.content
    );
    assert!(out.content.contains("  4-5 fn run ::"), "{}", out.content);
    assert!(out.content.contains("7-8 fn top ::"), "{}", out.content);
}

#[test]
fn outlines_markdown_skipping_fenced_code_blocks() {
    let src = "# Title\n\n```sh\n# not a heading\n```\n\n## Section\ntext\n";
    let out = outline(Path::new("README.md"), src).unwrap().unwrap();
    assert_eq!(out.language, "markdown");
    assert!(
        out.content.contains("1-8 heading Title :: # Title"),
        "{}",
        out.content
    );
    assert!(
        out.content.contains("  7-8 heading Section :: ## Section"),
        "{}",
        out.content
    );
    assert!(!out.content.contains("not a heading"), "{}", out.content);
}

#[test]
fn outlines_c_and_go_files() {
    let c_src =
        "struct Node {\n    int v;\n};\n\nstatic int compute(int x) {\n    return x + 1;\n}\n";
    let c_out = outline(Path::new("node.c"), c_src).unwrap().unwrap();
    assert_eq!(c_out.language, "c");
    assert!(
        c_out.content.contains("1-3 struct Node"),
        "{}",
        c_out.content
    );
    assert!(
        c_out.content.contains("5-7 fn compute"),
        "{}",
        c_out.content
    );

    let go_src =
        "package main\n\ntype Server struct {\n    port int\n}\n\nfunc (s *Server) Start() {\n}\n";
    let go_out = outline(Path::new("server.go"), go_src).unwrap().unwrap();
    assert_eq!(go_out.language, "go");
    assert!(
        go_out.content.contains("3-5 struct Server"),
        "{}",
        go_out.content
    );
    assert!(
        go_out.content.contains("7-8 method Start"),
        "{}",
        go_out.content
    );
}

#[test]
fn outlines_typescript_getters_with_extra_or_unicode_whitespace_without_panic() {
    let src = "class Box {\n    get \u{00A0}a() {\n        return 1;\n    }\n    get  foo() {\n        return 2;\n    }\n}\n";
    let out = outline(Path::new("box.ts"), src).unwrap().unwrap();
    assert_eq!(out.language, "typescript");
    assert!(out.content.contains("  2-4 method a ::"), "{}", out.content);
    assert!(
        out.content.contains("  5-7 method foo ::"),
        "{}",
        out.content
    );
}
