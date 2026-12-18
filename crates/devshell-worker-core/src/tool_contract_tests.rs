use super::ToolName;

#[test]
fn tool_name_requires_exactly_one_namespace_separator() {
    assert_eq!(ToolName::parse("bash_run").unwrap().group(), "bash");
    assert!(ToolName::parse("bash").is_err());
    assert!(ToolName::parse("bash_run_extra").is_err());
}
