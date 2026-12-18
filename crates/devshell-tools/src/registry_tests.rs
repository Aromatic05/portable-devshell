use serde_json::json;

use crate::file::model::{FileGlobInput, FileGrepInput};

use super::normalize_schema;

#[test]
fn normalize_schema_removes_numeric_formats_recursively() {
    let mut schema = json!({
        "properties": {
            "line": { "format": "int64", "type": "integer" },
            "nested": { "items": { "format": "uint8", "type": ["integer", "null"] }, "type": "array" },
            "text": { "format": "date-time", "type": "string" }
        },
        "type": "object"
    });
    normalize_schema(&mut schema);
    assert_eq!(
        schema,
        json!({
            "properties": {
                "line": { "type": "integer" },
                "nested": { "items": { "type": ["integer", "null"] }, "type": "array" },
                "text": { "format": "date-time", "type": "string" }
            },
            "type": "object"
        })
    );
}

#[test]
fn normalize_schema_keeps_file_glob_as_one_object_contract() {
    let mut schema = serde_json::to_value(schemars::schema_for!(FileGlobInput)).unwrap();
    normalize_schema(&mut schema);

    assert_eq!(schema.get("type"), Some(&json!("object")));
    let properties = schema
        .get("properties")
        .and_then(serde_json::Value::as_object)
        .unwrap();
    assert!(properties.contains_key("patterns"));
    assert!(properties.contains_key("type"));
    assert!(properties.contains_key("hidden"));
    assert!(properties.contains_key("gitignore"));
    assert!(properties.contains_key("cursor"));
    assert!(schema.get("required").is_none());
    assert_eq!(schema.get("additionalProperties"), Some(&json!(false)));
}

#[test]
fn normalize_schema_keeps_file_grep_as_one_object_contract() {
    let mut schema = serde_json::to_value(schemars::schema_for!(FileGrepInput)).unwrap();
    normalize_schema(&mut schema);

    assert_eq!(schema.get("type"), Some(&json!("object")));
    let properties = schema
        .get("properties")
        .and_then(serde_json::Value::as_object)
        .unwrap();
    for name in [
        "pattern",
        "paths",
        "syntax",
        "caseSensitive",
        "hidden",
        "gitignore",
        "context",
        "startLine",
        "cursor",
    ] {
        assert!(properties.contains_key(name), "missing property {name}");
    }
    assert!(schema.get("required").is_none());
}

#[test]
fn normalize_schema_merges_any_discriminator_const_values_across_variants() {
    let mut schema = json!({
        "oneOf": [
            {
                "type": "object",
                "required": ["action"],
                "properties": {
                    "action": { "type": "string", "const": "start" }
                }
            },
            {
                "type": "object",
                "required": ["action", "target"],
                "properties": {
                    "action": { "type": "string", "const": "stop" },
                    "target": { "type": "string" }
                }
            },
            {
                "type": "object",
                "required": ["action"],
                "properties": {
                    "action": { "type": "string", "const": "start" }
                }
            }
        ]
    });
    normalize_schema(&mut schema);

    assert_eq!(schema.get("type"), Some(&json!("object")));
    assert_eq!(schema.get("required"), Some(&json!(["action"])));
    assert_eq!(
        schema["properties"]["action"],
        json!({ "type": "string", "enum": ["start", "stop"] })
    );
    assert!(schema["properties"].get("target").is_some());
}
