mod support;

use std::fs;

use serde_json::{Value, json};
use support::TestEnv;

#[test]
fn file_edit_generated_coverage_does_not_expand_another_contexts_partial_read() {
    let env = TestEnv::new();
    let instance = "file-context-coverage-isolation";
    let path = env.workspace().join("document.txt");
    fs::write(&path, "one\ntwo\nthree\n").unwrap();
    start(&env, instance);

    for (id, ctx, selector) in [("1", "ctx-a", "1-3:raw"), ("2", "ctx-b", "1-1:raw")] {
        let read = call(
            &env,
            instance,
            id,
            ctx,
            "file_read",
            json!({
                "files": [{ "path": "./document.txt", "selector": selector }]
            }),
        );
        assert_eq!(read["type"], "reply", "{read}");
        assert!(read["message"]["files"][0].get("error").is_none(), "{read}");
    }

    let first = call(
        &env,
        instance,
        "3",
        "ctx-a",
        "file_edit",
        json!({
            "changes": "*** Begin Edit\n*** Patch File: ./document.txt\n@@\n-two\n+second\n*** End Edit"
        }),
    );
    assert_eq!(first["type"], "reply", "{first}");
    assert_eq!(
        first["message"]["operations"][0]["status"], "applied",
        "{first}"
    );

    let denied = call(
        &env,
        instance,
        "4",
        "ctx-b",
        "file_edit",
        json!({
            "changes": "*** Begin Patch\n*** Update File: ./document.txt\n@@\n+third\n*** End of File\n*** End Patch"
        }),
    );
    assert_eq!(denied["type"], "reply", "{denied}");
    assert_eq!(
        denied["message"]["operations"][0]["status"], "failed",
        "{denied}"
    );
    assert_eq!(
        denied["message"]["operations"][0]["error"]["code"], "file.unreadRange",
        "{denied}"
    );
    assert_eq!(fs::read_to_string(&path).unwrap(), "one\nsecond\nthree\n");

    let stale = call(
        &env,
        instance,
        "5",
        "ctx-b",
        "file_edit",
        json!({
            "changes": "*** Begin Edit\n*** Patch File: ./document.txt\n@@\n-one\n+first\n*** End Edit"
        }),
    );
    assert_eq!(stale["type"], "reply", "{stale}");
    assert_eq!(
        stale["message"]["operations"][0]["status"], "failed",
        "{stale}"
    );
    assert_eq!(
        stale["message"]["operations"][0]["error"]["code"], "file.revisionMismatch",
        "{stale}"
    );
    let refreshed = call(
        &env,
        instance,
        "6",
        "ctx-b",
        "file_read",
        json!({
            "files": [{ "path": "./document.txt", "selector": "1-1:raw" }]
        }),
    );
    assert_eq!(refreshed["type"], "reply", "{refreshed}");
    let allowed = call(
        &env,
        instance,
        "7",
        "ctx-b",
        "file_edit",
        json!({
            "changes": "*** Begin Edit\n*** Patch File: ./document.txt\n@@\n-one\n+first\n*** End Edit"
        }),
    );
    assert_eq!(allowed["type"], "reply", "{allowed}");
    assert_eq!(
        allowed["message"]["operations"][0]["status"], "applied",
        "{allowed}"
    );
    assert_eq!(fs::read_to_string(&path).unwrap(), "first\nsecond\nthree\n");
    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_edit_conflicting_context_recovers_only_after_reading_the_new_revision() {
    let env = TestEnv::new();
    let instance = "file-context-conflict-recovery";
    let path = env.workspace().join("document.txt");
    fs::write(&path, "one\ntwo\nthree\n").unwrap();
    start(&env, instance);

    for (id, ctx) in [("1", "ctx-a"), ("2", "ctx-b")] {
        let read = call(
            &env,
            instance,
            id,
            ctx,
            "file_read",
            json!({
                "files": [{ "path": "./document.txt", "view": "content" }]
            }),
        );
        assert_eq!(read["type"], "reply", "{read}");
        assert_eq!(
            read["message"]["files"][0]["content"], "1:one\n2:two\n3:three",
            "{read}"
        );
    }
    let first = call(
        &env,
        instance,
        "3",
        "ctx-a",
        "file_edit",
        json!({
            "changes": "*** Begin Edit\n*** Patch File: ./document.txt\n@@\n one\n-two\n+second\n three\n*** End Edit"
        }),
    );
    assert_eq!(first["type"], "reply", "{first}");
    assert_eq!(
        first["message"]["operations"][0]["status"], "applied",
        "{first}"
    );

    for id in ["4", "5"] {
        let conflict = call(
            &env,
            instance,
            id,
            "ctx-b",
            "file_edit",
            json!({
                "changes": "*** Begin Edit\n*** Patch File: ./document.txt\n@@\n one\n-two\n+other\n three\n*** End Edit"
            }),
        );
        assert_eq!(conflict["type"], "reply", "{conflict}");
        assert_eq!(
            conflict["message"]["operations"][0]["status"], "failed",
            "{conflict}"
        );
        assert_eq!(
            conflict["message"]["operations"][0]["error"]["code"], "file.revisionMismatch",
            "{conflict}"
        );
        assert_eq!(fs::read_to_string(&path).unwrap(), "one\nsecond\nthree\n");
    }
    let refreshed = call(
        &env,
        instance,
        "6",
        "ctx-b",
        "file_read",
        json!({
            "files": [{ "path": "./document.txt", "view": "content" }]
        }),
    );
    assert_eq!(refreshed["type"], "reply", "{refreshed}");
    assert_eq!(
        refreshed["message"]["files"][0]["content"], "1:one\n2:second\n3:three",
        "{refreshed}"
    );
    let recovered = call(
        &env,
        instance,
        "7",
        "ctx-b",
        "file_edit",
        json!({
            "changes": "*** Begin Edit\n*** Patch File: ./document.txt\n@@\n one\n-second\n+other\n three\n*** End Edit"
        }),
    );
    assert_eq!(recovered["type"], "reply", "{recovered}");
    assert_eq!(
        recovered["message"]["operations"][0]["status"], "applied",
        "{recovered}"
    );
    assert_eq!(fs::read_to_string(&path).unwrap(), "one\nother\nthree\n");
    env.json_command(&["stop", "--instance", instance]);
}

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

#[test]
fn file_read_auto_returns_content_for_small_files_without_snapshot_tokens() {
    let env = TestEnv::new();
    let instance = "aromatic-file-read-small";
    fs::write(
        env.workspace().join("small.rs"),
        "fn main() {\n    println!(\"hello\");\n}\n",
    )
    .unwrap();
    start(&env, instance);

    let response = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_read",
        json!({ "files": [{ "path": "./small.rs" }] }),
    );

    assert_eq!(response["type"], "reply", "{response}");
    let entry = &response["message"]["files"][0];
    assert_eq!(entry["path"], "./small.rs");
    assert_eq!(entry["view"], "content");
    assert!(entry.get("returnedRanges").is_none());
    assert!(entry.get("totalLines").is_none());
    assert!(entry.get("totalBytes").is_none());
    assert!(entry.get("truncated").is_none());
    assert!(entry["content"].as_str().unwrap().starts_with("1:fn main"));
    assert!(entry.get("snapshotId").is_none());
    assert!(entry.get("snapshotTag").is_none());
    assert!(entry.get("revision").is_none());

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_read_batch_reads_multiple_files_and_keeps_paths_in_results() {
    let env = TestEnv::new();
    let instance = "aromatic-file-read-batch";
    fs::write(env.workspace().join("first.txt"), "first\n").unwrap();
    fs::write(env.workspace().join("second.txt"), "second\n").unwrap();
    start(&env, instance);

    let response = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_read",
        json!({
            "files": [
                { "path": "./first.txt", "view": "content", "selector": "1-1:raw" },
                { "path": "./second.txt" }
            ]
        }),
    );

    assert_eq!(response["type"], "reply", "{response}");
    let files = response["message"]["files"].as_array().unwrap();
    assert_eq!(files.len(), 2);
    assert_eq!(files[0]["path"], "./first.txt");
    assert_eq!(files[0]["content"], "1:first");
    assert_eq!(files[1]["path"], "./second.txt");
    assert_eq!(files[1]["content"], "1:second");

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_read_rejects_the_removed_single_object_wire() {
    let env = TestEnv::new();
    let instance = "aromatic-file-read-legacy-wire";
    fs::write(env.workspace().join("legacy.txt"), "legacy\n").unwrap();
    start(&env, instance);

    let response = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_read",
        json!({ "path": "./legacy.txt", "view": "content", "selector": "1-1:raw" }),
    );

    assert_eq!(response["type"], "error", "{response}");
    assert_eq!(
        response["error"]["code"], "tool.invalidArguments",
        "{response}"
    );

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_read_batch_establishes_edit_coverage_for_every_returned_file() {
    let env = TestEnv::new();
    let instance = "aromatic-file-read-batch-snapshots";
    fs::write(env.workspace().join("first.txt"), "old first\n").unwrap();
    fs::write(env.workspace().join("second.txt"), "old second\n").unwrap();
    start(&env, instance);

    let read = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_read",
        json!({
            "files": [
                { "path": "./first.txt" },
                { "path": "./second.txt" }
            ]
        }),
    );
    assert_eq!(read["type"], "reply", "{read}");

    let edited = call(
        &env,
        instance,
        "2",
        "ctx-a",
        "file_edit",
        json!({
            "changes": concat!(
                "*** Begin Edit\n",
                "*** Rewrite File: ./first.txt\n",
                "new first\n",
                "*** Rewrite File: ./second.txt\n",
                "new second\n",
                "*** End Edit"
            )
        }),
    );
    assert_eq!(edited["type"], "reply", "{edited}");
    assert!(
        edited["message"]["operations"]
            .as_array()
            .unwrap()
            .iter()
            .all(|operation| operation["status"] == "applied")
    );
    assert_eq!(
        fs::read_to_string(env.workspace().join("first.txt")).unwrap(),
        "new first\n"
    );
    assert_eq!(
        fs::read_to_string(env.workspace().join("second.txt")).unwrap(),
        "new second\n"
    );

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_read_outline_reports_symbol_ranges_and_hierarchy() {
    let env = TestEnv::new();
    let instance = "aromatic-file-read-outline";
    let mut source = String::from(
        "pub struct Demo;\n\nimpl Demo {\n    pub fn first() {}\n    pub fn second() {}\n}\n",
    );
    for index in 0..400 {
        source.push_str(&format!("fn filler_{index}() {{}}\n"));
    }
    fs::write(env.workspace().join("large.rs"), source).unwrap();
    start(&env, instance);

    let response = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_read",
        json!({ "files": [{ "path": "./large.rs" }] }),
    );

    assert_eq!(response["type"], "reply", "{response}");
    let entry = &response["message"]["files"][0];
    assert_eq!(entry["view"], "outline");
    let content = entry["content"].as_str().unwrap();
    assert!(content.contains("1-1 struct Demo"), "{content}");
    assert!(content.contains("3-6 impl Demo"), "{content}");
    assert!(content.contains("  4-4 fn first"), "{content}");
    assert!(entry.get("parseStatus").is_none());
    assert!(entry.get("nextSelector").is_none());

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_edit_uses_context_scoped_implicit_snapshots() {
    let env = TestEnv::new();
    let instance = "aromatic-file-context-snapshot";
    fs::write(env.workspace().join("document.txt"), "one\ntwo\n").unwrap();
    start(&env, instance);

    let read = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_read",
        json!({ "files": [{ "path": "./document.txt", "view": "content" }] }),
    );
    assert_eq!(read["type"], "reply", "{read}");

    let denied = call(
        &env,
        instance,
        "2",
        "ctx-b",
        "file_edit",
        json!({
            "changes": "*** Begin Edit\n*** Rewrite File: ./document.txt\none\nchanged\n*** End Edit"
        }),
    );
    assert_eq!(denied["type"], "error", "{denied}");
    assert_eq!(denied["error"]["code"], "file.snapshotRequired");

    let edited = call(
        &env,
        instance,
        "3",
        "ctx-a",
        "file_edit",
        json!({
            "changes": "*** Begin Edit\n*** Patch File: ./document.txt\n@@\n one\n-two\n+changed\n*** End Edit"
        }),
    );
    assert_eq!(edited["type"], "reply", "{edited}");
    assert_eq!(
        fs::read_to_string(env.workspace().join("document.txt")).unwrap(),
        "one\nchanged\n"
    );

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_edit_successful_patch_carries_generated_coverage_across_calls() {
    let env = TestEnv::new();
    let instance = "aromatic-file-edit-patch-knowledge";
    fs::write(env.workspace().join("document.txt"), "one\ntwo\nthree\n").unwrap();
    start(&env, instance);

    let read = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_read",
        json!({ "files": [{ "path": "document.txt", "selector": "2-2:raw" }] }),
    );
    assert_eq!(read["type"], "reply", "{read}");

    let first = call(
        &env,
        instance,
        "2",
        "ctx-a",
        "file_edit",
        json!({
            "changes": concat!(
                "*** Begin Edit\n",
                "*** Patch File: document.txt\n",
                "@@\n",
                "-two\n",
                "+second\n",
                "+inserted\n",
                "*** End Edit"
            )
        }),
    );
    assert_eq!(first["type"], "reply", "{first}");
    assert_eq!(first["message"]["operations"][0]["status"], "applied");

    let second = call(
        &env,
        instance,
        "3",
        "ctx-a",
        "file_edit",
        json!({
            "changes": concat!(
                "*** Begin Edit\n",
                "*** Patch File: document.txt\n",
                "@@\n",
                "-inserted\n",
                "+replacement\n",
                "*** End Edit"
            )
        }),
    );
    assert_eq!(second["type"], "reply", "{second}");
    assert_eq!(second["message"]["operations"][0]["status"], "applied");
    assert_eq!(
        fs::read_to_string(env.workspace().join("document.txt")).unwrap(),
        "one\nsecond\nreplacement\nthree\n"
    );

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_edit_failed_patch_neither_expands_nor_discards_coverage() {
    let env = TestEnv::new();
    let instance = "aromatic-file-edit-failed-knowledge";
    fs::write(env.workspace().join("document.txt"), "one\ntwo\nthree\n").unwrap();
    start(&env, instance);

    let read = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_read",
        json!({ "files": [{ "path": "document.txt", "selector": "1-1:raw" }] }),
    );
    assert_eq!(read["type"], "reply", "{read}");

    for id in ["2", "3"] {
        let denied = call(
            &env,
            instance,
            id,
            "ctx-a",
            "file_edit",
            json!({
                "changes": concat!(
                    "*** Begin Patch\n",
                    "*** Update File: document.txt\n",
                    "@@\n",
                    "+fourth\n",
                    "*** End of File\n",
                    "*** End Patch"
                )
            }),
        );
        assert_eq!(denied["type"], "reply", "{denied}");
        assert_eq!(denied["message"]["operations"][0]["status"], "failed");
        assert_eq!(
            denied["message"]["operations"][0]["error"]["code"],
            "file.unreadRange"
        );
    }

    let allowed = call(
        &env,
        instance,
        "4",
        "ctx-a",
        "file_edit",
        json!({
            "changes": concat!(
                "*** Begin Edit\n",
                "*** Patch File: document.txt\n",
                "@@\n",
                "-one\n",
                "+first\n",
                "*** End Edit"
            )
        }),
    );
    assert_eq!(allowed["type"], "reply", "{allowed}");
    assert_eq!(allowed["message"]["operations"][0]["status"], "applied");

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_edit_write_and_move_carry_knowledge_across_calls() {
    let env = TestEnv::new();
    let instance = "aromatic-file-edit-write-move-knowledge";
    fs::write(env.workspace().join("source.txt"), "move me\n").unwrap();
    start(&env, instance);

    let written = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_edit",
        json!({
            "changes": "*** Begin Edit\n*** Write File: created.txt\ncreated\n*** End Edit"
        }),
    );
    assert_eq!(written["type"], "reply", "{written}");

    let patched = call(
        &env,
        instance,
        "2",
        "ctx-a",
        "file_edit",
        json!({
            "changes": "*** Begin Edit\n*** Patch File: created.txt\n@@\n-created\n+updated\n*** End Edit"
        }),
    );
    assert_eq!(patched["type"], "reply", "{patched}");
    assert_eq!(patched["message"]["operations"][0]["status"], "applied");

    let read = call(
        &env,
        instance,
        "3",
        "ctx-a",
        "file_read",
        json!({ "files": [{ "path": "source.txt", "selector": "1-1:raw" }] }),
    );
    assert_eq!(read["type"], "reply", "{read}");

    let moved = call(
        &env,
        instance,
        "4",
        "ctx-a",
        "file_edit",
        json!({
            "changes": "*** Begin Edit\n*** Move File: source.txt\n*** To: moved.txt\n*** End Edit"
        }),
    );
    assert_eq!(moved["type"], "reply", "{moved}");

    let moved_patch = call(
        &env,
        instance,
        "5",
        "ctx-a",
        "file_edit",
        json!({
            "changes": "*** Begin Edit\n*** Patch File: moved.txt\n@@\n-move me\n+moved knowledge\n*** End Edit"
        }),
    );
    assert_eq!(moved_patch["type"], "reply", "{moved_patch}");
    assert_eq!(moved_patch["message"]["operations"][0]["status"], "applied");

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_edit_rewrite_carries_generated_knowledge_across_calls() {
    let env = TestEnv::new();
    let instance = "aromatic-file-edit-rewrite-knowledge";
    fs::write(env.workspace().join("document.txt"), "old\n").unwrap();
    start(&env, instance);

    let read = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_read",
        json!({ "files": [{ "path": "document.txt", "view": "content" }] }),
    );
    assert_eq!(read["type"], "reply", "{read}");

    let rewritten = call(
        &env,
        instance,
        "2",
        "ctx-a",
        "file_edit",
        json!({
            "changes": "*** Begin Edit\n*** Rewrite File: document.txt\nfirst\nsecond\n*** End Edit"
        }),
    );
    assert_eq!(rewritten["type"], "reply", "{rewritten}");
    assert_eq!(rewritten["message"]["operations"][0]["status"], "applied");

    let patched = call(
        &env,
        instance,
        "3",
        "ctx-a",
        "file_edit",
        json!({
            "changes": "*** Begin Edit\n*** Patch File: document.txt\n@@\n-second\n+changed\n*** End Edit"
        }),
    );
    assert_eq!(patched["type"], "reply", "{patched}");
    assert_eq!(patched["message"]["operations"][0]["status"], "applied");

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_edit_delete_clears_knowledge_for_a_recreated_path() {
    let env = TestEnv::new();
    let instance = "aromatic-file-edit-delete-knowledge";
    fs::write(env.workspace().join("document.txt"), "old\n").unwrap();
    start(&env, instance);

    let read = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_read",
        json!({ "files": [{ "path": "document.txt", "selector": "1-1:raw" }] }),
    );
    assert_eq!(read["type"], "reply", "{read}");

    let deleted = call(
        &env,
        instance,
        "2",
        "ctx-a",
        "file_edit",
        json!({
            "changes": "*** Begin Edit\n*** Delete File: document.txt\n*** End Edit"
        }),
    );
    assert_eq!(deleted["type"], "reply", "{deleted}");
    fs::write(env.workspace().join("document.txt"), "replacement\n").unwrap();

    let denied = call(
        &env,
        instance,
        "3",
        "ctx-a",
        "file_edit",
        json!({
            "changes": "*** Begin Edit\n*** Rewrite File: document.txt\nchanged\n*** End Edit"
        }),
    );
    assert_eq!(denied["type"], "error", "{denied}");
    assert_eq!(denied["error"]["code"], "file.snapshotRequired");

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_read_outline_establishes_only_rendered_signature_coverage() {
    let env = TestEnv::new();
    let instance = "aromatic-file-outline-coverage";
    fs::write(
        env.workspace().join("sample.rs"),
        "struct Demo;\n\nfn helper() {\n    println!(\"body\");\n}\n",
    )
    .unwrap();
    start(&env, instance);

    let outline = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_read",
        json!({ "files": [{ "path": "sample.rs", "view": "outline" }] }),
    );
    assert_eq!(outline["type"], "reply", "{outline}");

    let signature = call(
        &env,
        instance,
        "2",
        "ctx-a",
        "file_edit",
        json!({
            "changes": "*** Begin Edit\n*** Patch File: sample.rs\n@@\n-struct Demo;\n+struct Renamed;\n*** End Edit"
        }),
    );
    assert_eq!(signature["type"], "reply", "{signature}");
    assert_eq!(signature["message"]["operations"][0]["status"], "applied");

    let body = call(
        &env,
        instance,
        "3",
        "ctx-a",
        "file_edit",
        json!({
            "changes": "*** Begin Patch\n*** Update File: sample.rs\n@@\n+// footer\n*** End of File\n*** End Patch"
        }),
    );
    assert_eq!(body["type"], "reply", "{body}");
    assert_eq!(body["message"]["operations"][0]["status"], "failed");
    assert_eq!(
        body["message"]["operations"][0]["error"]["code"],
        "file.unreadRange"
    );

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_grep_establishes_edit_coverage() {
    let env = TestEnv::new();
    let instance = "aromatic-file-search-snapshot";
    fs::write(
        env.workspace().join("document.txt"),
        "before\nneedle\nafter\n",
    )
    .unwrap();
    start(&env, instance);

    let searched = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_grep",
        json!({ "paths": ["./document.txt"], "pattern": "needle", "syntax": "literal" }),
    );
    assert_eq!(searched["type"], "reply", "{searched}");
    assert!(searched["message"]["files"][0].get("snapshotId").is_none());

    let edited = call(
        &env,
        instance,
        "2",
        "ctx-a",
        "file_edit",
        json!({
            "changes": "*** Begin Edit\n*** Patch File: ./document.txt\n@@\n before\n-needle\n+changed\n after\n*** End Edit"
        }),
    );
    assert_eq!(edited["type"], "reply", "{edited}");

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_grep_snapshots_only_files_returned_in_the_current_page() {
    let env = TestEnv::new();
    let instance = "aromatic-file-search-page";
    let paths = (1..=21)
        .map(|index| {
            let name = format!("result-{index:02}.txt");
            fs::write(env.workspace().join(&name), "needle\n").unwrap();
            format!("./{name}")
        })
        .collect::<Vec<_>>();
    start(&env, instance);

    let searched = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_grep",
        json!({ "paths": paths.clone(), "pattern": "needle", "syntax": "literal" }),
    );
    assert_eq!(searched["type"], "reply", "{searched}");
    assert_eq!(searched["message"]["files"].as_array().unwrap().len(), 20);
    assert!(searched["message"]["nextCursor"].is_string());

    let returned_edit = call(
        &env,
        instance,
        "2",
        "ctx-a",
        "file_edit",
        json!({
            "changes": "*** Begin Edit\n*** Rewrite File: ./result-01.txt\nreturned needle\n*** End Edit"
        }),
    );
    assert_eq!(returned_edit["type"], "reply", "{returned_edit}");

    let hidden_edit = call(
        &env,
        instance,
        "3",
        "ctx-a",
        "file_edit",
        json!({
            "changes": "*** Begin Edit\n*** Rewrite File: ./result-21.txt\nhidden\n*** End Edit"
        }),
    );
    assert_eq!(hidden_edit["type"], "error", "{hidden_edit}");
    assert_eq!(hidden_edit["error"]["code"], "file.snapshotRequired");
    assert_eq!(
        fs::read_to_string(env.workspace().join("result-21.txt")).unwrap(),
        "needle\n"
    );
    fs::write(env.workspace().join("result-21.txt"), "updated needle\n").unwrap();

    let cursor = searched["message"]["nextCursor"]
        .as_str()
        .unwrap()
        .to_string();
    let second_page = call(
        &env,
        instance,
        "4",
        "ctx-a",
        "file_grep",
        json!({ "cursor": cursor }),
    );
    assert_eq!(second_page["type"], "reply", "{second_page}");
    assert_eq!(second_page["message"]["files"].as_array().unwrap().len(), 1);
    assert_eq!(
        second_page["message"]["files"][0]["path"],
        "./result-21.txt"
    );
    assert!(
        second_page["message"]["files"][0]["content"]
            .as_str()
            .is_some_and(|content| content.contains("updated needle")),
        "pending lookahead must be refreshed when the next page is consumed: {second_page}"
    );

    let second_page_edit = call(
        &env,
        instance,
        "5",
        "ctx-a",
        "file_edit",
        json!({
            "changes": "*** Begin Edit\n*** Rewrite File: ./result-21.txt\nvisible\n*** End Edit"
        }),
    );
    assert_eq!(second_page_edit["type"], "reply", "{second_page_edit}");

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_edit_static_preflight_prevents_partial_changes() {
    let env = TestEnv::new();
    let instance = "aromatic-file-preflight-v2";
    fs::write(env.workspace().join("existing.txt"), "old\n").unwrap();
    start(&env, instance);

    let response = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_edit",
        json!({
            "changes": "*** Begin Edit\n*** Write File: ./created.txt\ncreated\n*** Rewrite File: ./existing.txt\nupdated\n*** End Edit"
        }),
    );

    assert_eq!(response["type"], "error", "{response}");
    assert_eq!(response["error"]["code"], "file.snapshotRequired");
    assert!(!env.workspace().join("created.txt").exists());
    assert_eq!(
        fs::read_to_string(env.workspace().join("existing.txt")).unwrap(),
        "old\n"
    );

    env.json_command(&["stop", "--instance", instance]);
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn file_edit_keeps_applied_operations_and_stops_after_runtime_failure() {
    let env = TestEnv::new();
    let instance = "aromatic-file-partial-v2";
    start(&env, instance);
    #[cfg(target_os = "linux")]
    let unavailable = format!("/proc/portable-devshell-test-{}", std::process::id());
    #[cfg(target_os = "macos")]
    let unavailable = format!("/System/portable-devshell-test-{}", std::process::id());
    let changes = format!(
        "*** Begin Edit\n*** Write File: ./created.txt\ncreated\n*** Move File: ./created.txt\n*** To: {unavailable}\n*** Write File: ./never.txt\nnever\n*** End Edit"
    );

    let response = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_edit",
        json!({ "changes": changes }),
    );

    assert_eq!(response["type"], "reply", "{response}");
    assert!(response["message"].get("complete").is_none());
    assert_eq!(response["message"]["operations"][0]["status"], "applied");
    assert_eq!(response["message"]["operations"][1]["status"], "failed");
    assert_eq!(
        response["message"]["operations"][2]["status"],
        "notExecuted"
    );
    assert_eq!(
        fs::read_to_string(env.workspace().join("created.txt")).unwrap(),
        "created\n"
    );
    assert!(!env.workspace().join("never.txt").exists());

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_edit_applies_all_five_operations_in_order() {
    let env = TestEnv::new();
    let instance = "aromatic-file-all-actions";
    fs::write(env.workspace().join("patch.txt"), "one\ntwo\n").unwrap();
    fs::write(env.workspace().join("rewrite.txt"), "old generated\n").unwrap();
    fs::write(env.workspace().join("move.txt"), "move me\n").unwrap();
    fs::write(env.workspace().join("delete.txt"), "delete me\n").unwrap();
    start(&env, instance);

    for (index, path) in ["patch.txt", "rewrite.txt", "move.txt", "delete.txt"]
        .into_iter()
        .enumerate()
    {
        let read = call(
            &env,
            instance,
            &format!("read-{index}"),
            "ctx-a",
            "file_read",
            json!({ "files": [{ "path": format!("./{path}"), "view": "content" }] }),
        );
        assert_eq!(read["type"], "reply", "{read}");
    }

    let edited = call(
        &env,
        instance,
        "edit",
        "ctx-a",
        "file_edit",
        json!({
            "changes": concat!(
                "*** Begin Edit\n",
                "*** Write File: ./new.txt\n",
                "new file\n",
                "*** Patch File: ./patch.txt\n",
                "@@\n",
                " one\n",
                "-two\n",
                "+second\n",
                "*** Rewrite File: ./rewrite.txt\n",
                "new generated\n",
                "*** Move File: ./move.txt\n",
                "*** To: ./moved.txt\n",
                "*** Delete File: ./delete.txt\n",
                "*** End Edit"
            )
        }),
    );

    assert_eq!(edited["type"], "reply", "{edited}");
    assert!(edited["message"].get("complete").is_none());
    assert_eq!(edited["message"]["operations"].as_array().unwrap().len(), 5);
    assert!(
        edited["message"]["operations"]
            .as_array()
            .unwrap()
            .iter()
            .all(|operation| operation["status"] == "applied")
    );
    assert!(
        edited["message"]["operations"]
            .as_array()
            .unwrap()
            .iter()
            .all(|operation| operation.get("diff").is_none())
    );
    assert_eq!(
        fs::read_to_string(env.workspace().join("new.txt")).unwrap(),
        "new file\n"
    );
    assert_eq!(
        fs::read_to_string(env.workspace().join("patch.txt")).unwrap(),
        "one\nsecond\n"
    );
    assert_eq!(
        fs::read_to_string(env.workspace().join("rewrite.txt")).unwrap(),
        "new generated\n"
    );
    assert!(!env.workspace().join("move.txt").exists());
    assert_eq!(
        fs::read_to_string(env.workspace().join("moved.txt")).unwrap(),
        "move me\n"
    );
    assert!(!env.workspace().join("delete.txt").exists());

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_edit_creates_missing_parent_directories_for_write_add_and_move() {
    let env = TestEnv::new();
    let instance = "aromatic-file-create-parents";
    fs::write(env.workspace().join("move-source.txt"), "move me\n").unwrap();
    start(&env, instance);

    let read = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_read",
        json!({ "files": [{ "path": "move-source.txt", "selector": "1-1:raw" }] }),
    );
    assert_eq!(read["type"], "reply", "{read}");

    let edited = call(
        &env,
        instance,
        "2",
        "ctx-a",
        "file_edit",
        json!({
            "changes": concat!(
                "*** Begin Edit\n",
                "*** Write File: generated/deep/new.txt\n",
                "new file\n",
                "*** Add File: generated/add/deep/added.txt\n",
                "+added file\n",
                "*** Move File: move-source.txt\n",
                "*** To: archive/deep/moved.txt\n",
                "*** End Edit"
            )
        }),
    );

    assert_eq!(edited["type"], "reply", "{edited}");
    assert!(
        edited["message"]["operations"]
            .as_array()
            .unwrap()
            .iter()
            .all(|operation| operation["status"] == "applied"),
        "{edited}"
    );
    assert_eq!(
        fs::read_to_string(env.workspace().join("generated/deep/new.txt")).unwrap(),
        "new file\n"
    );
    assert_eq!(
        fs::read_to_string(env.workspace().join("generated/add/deep/added.txt")).unwrap(),
        "added file\n"
    );
    assert_eq!(
        fs::read_to_string(env.workspace().join("archive/deep/moved.txt")).unwrap(),
        "move me\n"
    );
    assert!(!env.workspace().join("move-source.txt").exists());

    env.json_command(&["stop", "--instance", instance]);
}

#[cfg(unix)]
#[test]
fn file_edit_parent_creation_does_not_follow_workspace_symlinks() {
    use std::os::unix::fs::symlink;

    let env = TestEnv::new();
    let outside = tempfile::tempdir().unwrap();
    let instance = "aromatic-file-create-parent-symlink";
    symlink(outside.path(), env.workspace().join("escape")).unwrap();
    start(&env, instance);

    let edited = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_edit",
        json!({
            "changes": concat!(
                "*** Begin Edit\n",
                "*** Write File: escape/deep/new.txt\n",
                "outside\n",
                "*** End Edit"
            )
        }),
    );

    assert_eq!(edited["type"], "error", "{edited}");
    assert!(!outside.path().join("deep").exists());

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_edit_allows_self_anchored_patch_without_prior_read_and_guards_conflicts() {
    let env = TestEnv::new();
    let instance = "aromatic-file-tiered-guard";
    let path = env.workspace().join("document.txt");
    fs::write(&path, "one\ntwo\nthree\nfour\n").unwrap();
    start(&env, instance);

    // 1. Unread file: unanchored boundary insert, Rewrite, and Delete still require prior read.
    for (id, changes) in [
        (
            "1a",
            "*** Begin Patch\n*** Update File: ./document.txt\n@@\n+header\n*** Beginning of File\n*** End Patch",
        ),
        (
            "1b",
            "*** Begin Edit\n*** Rewrite File: ./document.txt\nrewritten\n*** End Edit",
        ),
        (
            "1c",
            "*** Begin Edit\n*** Delete File: ./document.txt\n*** End Edit",
        ),
    ] {
        let denied = call(
            &env,
            instance,
            id,
            "ctx-unread",
            "file_edit",
            json!({ "changes": changes }),
        );
        assert_eq!(denied["type"], "error", "{denied}");
        assert_eq!(denied["error"]["code"], "file.snapshotRequired", "{denied}");
    }

    // 2. Unread file: self-anchored context Patch succeeds directly and establishes a snapshot.
    let applied = call(
        &env,
        instance,
        "2",
        "ctx-unread",
        "file_edit",
        json!({
            "changes": "*** Begin Patch\n*** Update File: ./document.txt\n@@\n two\n-three\n+third\n*** End Patch"
        }),
    );
    assert_eq!(applied["type"], "reply", "{applied}");
    assert_eq!(
        applied["message"]["operations"][0]["status"], "applied",
        "{applied}"
    );
    assert_eq!(
        fs::read_to_string(&path).unwrap(),
        "one\ntwo\nthird\nfour\n"
    );

    // 3. Subsequent concurrent external edit on the same line is caught via the recorded snapshot.
    fs::write(&path, "one\ntwo\nexternal\nfour\n").unwrap();
    let conflict = call(
        &env,
        instance,
        "3",
        "ctx-unread",
        "file_edit",
        json!({
            "changes": "*** Begin Patch\n*** Update File: ./document.txt\n@@\n-third\n+stale\n*** End Patch"
        }),
    );
    assert_eq!(conflict["type"], "reply", "{conflict}");
    assert_eq!(
        conflict["message"]["operations"][0]["status"], "failed",
        "{conflict}"
    );
    assert_eq!(
        conflict["message"]["operations"][0]["error"]["code"], "file.revisionMismatch",
        "{conflict}"
    );
    assert_eq!(
        fs::read_to_string(&path).unwrap(),
        "one\ntwo\nexternal\nfour\n"
    );

    // 4. Partial read: anchored patch on another line works, while unanchored EOF insert still requires coverage.
    let read = call(
        &env,
        instance,
        "4",
        "ctx-partial",
        "file_read",
        json!({ "files": [{ "path": "./document.txt", "view": "content", "selector": "1-1:raw" }] }),
    );
    assert_eq!(read["type"], "reply", "{read}");

    let unanchored = call(
        &env,
        instance,
        "5",
        "ctx-partial",
        "file_edit",
        json!({
            "changes": "*** Begin Patch\n*** Update File: ./document.txt\n@@\n+tail\n*** End of File\n*** End Patch"
        }),
    );
    assert_eq!(unanchored["type"], "reply", "{unanchored}");
    assert_eq!(
        unanchored["message"]["operations"][0]["status"], "failed",
        "{unanchored}"
    );
    assert_eq!(
        unanchored["message"]["operations"][0]["error"]["code"], "file.unreadRange",
        "{unanchored}"
    );

    let anchored = call(
        &env,
        instance,
        "6",
        "ctx-partial",
        "file_edit",
        json!({
            "changes": "*** Begin Patch\n*** Update File: ./document.txt\n@@\n-external\n+updated\n*** End Patch"
        }),
    );
    assert_eq!(anchored["type"], "reply", "{anchored}");
    assert_eq!(
        anchored["message"]["operations"][0]["status"], "applied",
        "{anchored}"
    );
    assert_eq!(
        fs::read_to_string(&path).unwrap(),
        "one\ntwo\nupdated\nfour\n"
    );

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_edit_requires_prior_read_for_oversized_unread_patch() {
    let env = TestEnv::new();
    let instance = "aromatic-file-oversized-unread-patch";
    let path = env.workspace().join("large.txt");
    let content = format!(
        "header-marker\n{}",
        "padding-line-content\n".repeat(220_000)
    );
    assert!(content.len() > 4 * 1024 * 1024);
    fs::write(&path, &content).unwrap();
    start(&env, instance);

    let denied = call(
        &env,
        instance,
        "1",
        "ctx-oversized",
        "file_edit",
        json!({
            "changes": "*** Begin Patch\n*** Update File: ./large.txt\n@@\n-header-marker\n+updated-marker\n*** End Patch"
        }),
    );
    assert_eq!(denied["type"], "error", "{denied}");
    assert_eq!(denied["error"]["code"], "file.snapshotRequired", "{denied}");

    // Reading the range establishes a Sparse snapshot and allows streaming patch.
    let read = call(
        &env,
        instance,
        "2",
        "ctx-oversized",
        "file_read",
        json!({ "files": [{ "path": "./large.txt", "selector": "1-2:raw" }] }),
    );
    assert_eq!(read["type"], "reply", "{read}");

    let applied = call(
        &env,
        instance,
        "3",
        "ctx-oversized",
        "file_edit",
        json!({
            "changes": "*** Begin Patch\n*** Update File: ./large.txt\n@@\n-header-marker\n+updated-marker\n*** End Patch"
        }),
    );
    assert_eq!(applied["type"], "reply", "{applied}");
    assert_eq!(
        applied["message"]["operations"][0]["status"], "applied",
        "{applied}"
    );
    assert!(
        fs::read_to_string(&path)
            .unwrap()
            .starts_with("updated-marker\n")
    );

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_glob_and_file_grep_ignore_empty_cursor() {
    let env = TestEnv::new();
    let instance = "aromatic-file-empty-cursor";
    fs::write(env.workspace().join("document.txt"), "hello world\n").unwrap();
    start(&env, instance);

    let glob_empty_cursor = call(
        &env,
        instance,
        "1",
        "ctx-empty-cursor",
        "file_glob",
        json!({ "patterns": ["*.txt"], "cursor": "" }),
    );
    assert_eq!(glob_empty_cursor["type"], "reply", "{glob_empty_cursor}");
    assert_eq!(
        glob_empty_cursor["message"]["entries"][0]["path"],
        "./document.txt"
    );

    let grep_empty_cursor = call(
        &env,
        instance,
        "2",
        "ctx-empty-cursor",
        "file_grep",
        json!({ "pattern": "hello", "cursor": "" }),
    );
    assert_eq!(grep_empty_cursor["type"], "reply", "{grep_empty_cursor}");
    assert_eq!(
        grep_empty_cursor["message"]["files"][0]["path"],
        "./document.txt"
    );

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_edit_three_way_merges_non_conflicting_external_changes() {
    let env = TestEnv::new();
    let instance = "aromatic-file-three-way-v2";
    fs::write(env.workspace().join("document.txt"), "one\ntwo\nthree\n").unwrap();
    start(&env, instance);

    let read = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_read",
        json!({ "files": [{ "path": "./document.txt", "view": "content" }] }),
    );
    assert_eq!(read["type"], "reply", "{read}");
    fs::write(
        env.workspace().join("document.txt"),
        "external\none\ntwo\nthree\n",
    )
    .unwrap();

    let edited = call(
        &env,
        instance,
        "2",
        "ctx-a",
        "file_edit",
        json!({
            "changes": "*** Begin Edit\n*** Patch File: ./document.txt\n@@\n one\n-two\n+second\n three\n*** End Edit"
        }),
    );
    assert_eq!(edited["type"], "reply", "{edited}");
    assert_eq!(edited["message"]["operations"][0]["status"], "applied");
    assert!(edited["message"]["operations"][0].get("merged").is_none());
    assert_eq!(
        fs::read_to_string(env.workspace().join("document.txt")).unwrap(),
        "external\none\nsecond\nthree\n"
    );

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn closing_transport_session_does_not_release_context_snapshots() {
    let env = TestEnv::new();
    let instance = "aromatic-context-session-close";
    fs::write(env.workspace().join("document.txt"), "old\n").unwrap();
    start(&env, instance);

    let read = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_read",
        json!({ "files": [{ "path": "./document.txt" }] }),
    );
    assert_eq!(read["type"], "reply", "{read}");
    let closed = env.rpc(
        instance,
        "tool",
        &json!({
            "protocol": "rpc",
            "type": "request",
            "id": "2",
            "method": "tool.session.close",
            "message": { "sessionId": "ctx-a" }
        }),
    );
    assert_eq!(closed["type"], "reply", "{closed}");

    let edited = call(
        &env,
        instance,
        "3",
        "ctx-a",
        "file_edit",
        json!({
            "changes": "*** Begin Edit\n*** Rewrite File: ./document.txt\nnew\n*** End Edit"
        }),
    );
    assert_eq!(edited["type"], "reply", "{edited}");
    assert_eq!(
        fs::read_to_string(env.workspace().join("document.txt")).unwrap(),
        "new\n"
    );

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_edit_keeps_a_call_local_snapshot_chain_for_dependent_operations() {
    let env = TestEnv::new();
    let instance = "aromatic-file-local-chain";
    start(&env, instance);

    let edited = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_edit",
        json!({
            "changes": concat!(
                "*** Begin Edit\n",
                "*** Write File: ./first.txt\n",
                "one\n",
                "*** Patch File: ./first.txt\n",
                "@@\n",
                "-one\n",
                "+two\n",
                "*** Move File: ./first.txt\n",
                "*** To: ./second.txt\n",
                "*** Patch File: ./second.txt\n",
                "@@\n",
                "-two\n",
                "+three\n",
                "*** End Edit"
            )
        }),
    );

    assert_eq!(edited["type"], "reply", "{edited}");
    assert!(edited["message"].get("complete").is_none(), "{edited}");
    assert!(!env.workspace().join("first.txt").exists());
    assert_eq!(
        fs::read_to_string(env.workspace().join("second.txt")).unwrap(),
        "three\n"
    );

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_edit_returns_diff_only_when_requested() {
    let env = TestEnv::new();
    let instance = "aromatic-file-edit-detail";
    start(&env, instance);

    let summary = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_edit",
        json!({
            "changes": "*** Begin Edit\n*** Write File: ./summary.txt\nsummary\n*** End Edit"
        }),
    );
    assert_eq!(summary["type"], "reply", "{summary}");
    assert!(summary["message"]["operations"][0].get("diff").is_none());
    assert!(
        summary["message"]["operations"][0]
            .get("truncated")
            .is_none()
    );

    let detailed = call(
        &env,
        instance,
        "2",
        "ctx-a",
        "file_edit",
        json!({
            "changes": "*** Begin Edit\n*** Write File: ./detailed.txt\ndetailed\n*** End Edit",
            "resultDetail": "diff"
        }),
    );
    assert_eq!(detailed["type"], "reply", "{detailed}");
    assert!(detailed["message"]["operations"][0]["diff"].is_string());
    assert!(
        detailed["message"]["operations"][0]
            .get("truncated")
            .is_none()
    );

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_read_metadata_returns_complete_metadata_without_content() {
    let env = TestEnv::new();
    let instance = "aromatic-file-read-metadata";
    fs::write(env.workspace().join("document.txt"), "data\n").unwrap();
    start(&env, instance);

    let response = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_read",
        json!({ "files": [{ "path": "./document.txt", "view": "metadata" }] }),
    );
    assert_eq!(response["type"], "reply", "{response}");
    let entry = &response["message"]["files"][0];
    assert_eq!(entry["path"], "./document.txt");
    assert_eq!(entry["view"], "metadata");
    assert!(entry.get("content").is_none());
    assert_eq!(entry["metadata"]["exists"], true);
    assert_eq!(entry["metadata"]["type"], "file");
    assert_eq!(entry["metadata"]["sizeBytes"], 5);
    assert!(entry["metadata"]["modifiedAtMs"].is_number());
    #[cfg(unix)]
    assert!(entry["metadata"]["mode"].is_number());

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_tools_reject_non_canonical_workspace_paths() {
    let env = TestEnv::new();
    let instance = "aromatic-file-path-v2";
    fs::write(env.workspace().join("document.txt"), "document\n").unwrap();
    start(&env, instance);

    let response = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_read",
        json!({ "files": [{ "path": "././document.txt" }] }),
    );

    assert_eq!(response["type"], "error", "{response}");
    assert_eq!(response["error"]["code"], "file.invalidPath");

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_tools_omit_absent_pagination_fields() {
    let env = TestEnv::new();
    let instance = "aromatic-file-optional-output-v2";
    fs::write(env.workspace().join("document.txt"), "needle\n").unwrap();
    start(&env, instance);

    let read = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_read",
        json!({ "files": [{ "path": "./document.txt", "selector": "1-1:raw" }] }),
    );
    assert_eq!(read["type"], "reply", "{read}");
    let entry = &read["message"]["files"][0];
    assert!(entry.get("nextSelector").is_none());
    assert!(entry.get("truncated").is_none());

    let found = call(
        &env,
        instance,
        "2",
        "ctx-a",
        "file_glob",
        json!({ "patterns": ["./document.txt"] }),
    );
    assert_eq!(found["type"], "reply", "{found}");
    assert!(found["message"].get("nextCursor").is_none());
    assert!(found["message"].get("content").is_none());

    let searched = call(
        &env,
        instance,
        "3",
        "ctx-a",
        "file_grep",
        json!({ "paths": ["./document.txt"], "pattern": "needle", "syntax": "literal" }),
    );
    assert_eq!(searched["type"], "reply", "{searched}");
    assert!(searched["message"].get("nextCursor").is_none());
    assert!(searched["message"]["files"][0].get("matchCount").is_none());

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_glob_treats_missing_roots_and_exact_paths_as_empty_results() {
    let env = TestEnv::new();
    let instance = "aromatic-file-find-missing-glob-root";
    fs::create_dir_all(env.workspace().join(".pi/prompts")).unwrap();
    fs::write(env.workspace().join(".pi/prompts/release.md"), "release\n").unwrap();
    start(&env, instance);

    let found = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_glob",
        json!({
            "patterns": [
                "./.pi/skills/**/SKILL.md",
                "./.pi/prompts/*.md"
            ],
            "type": "file"
        }),
    );
    assert_eq!(found["type"], "reply", "{found}");
    assert_eq!(
        found["message"]["entries"],
        json!([{ "path": "./.pi/prompts/release.md", "type": "file" }])
    );

    let exact_missing = call(
        &env,
        instance,
        "2",
        "ctx-a",
        "file_glob",
        json!({ "patterns": ["./.pi/skills/SKILL.md"] }),
    );
    assert_eq!(exact_missing["type"], "reply", "{exact_missing}");
    assert_eq!(exact_missing["message"]["entries"], json!([]));

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_glob_max_depth_limits_directory_traversal() {
    let env = TestEnv::new();
    let instance = "aromatic-file-glob-shallow-directory";
    fs::create_dir_all(env.workspace().join("var/agent-work/alpha/deep")).unwrap();
    fs::create_dir_all(env.workspace().join("var/agent-work/beta")).unwrap();
    fs::write(
        env.workspace().join("var/agent-work/alpha/chat.md"),
        "subject",
    )
    .unwrap();
    fs::write(
        env.workspace().join("var/agent-work/alpha/deep/chat.md"),
        "nested",
    )
    .unwrap();
    start(&env, instance);

    let shallow = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_glob",
        json!({
            "patterns": ["var/agent-work/**"],
            "type": "directory",
            "gitignore": false,
            "maxDepth": 1
        }),
    );
    assert_eq!(shallow["type"], "reply", "{shallow}");
    assert_eq!(
        shallow["message"]["entries"],
        json!([
            { "path": "./var/agent-work/alpha", "type": "directory" },
            { "path": "./var/agent-work/beta", "type": "directory" }
        ])
    );

    let outboxes = call(
        &env,
        instance,
        "2",
        "ctx-a",
        "file_glob",
        json!({
            "patterns": ["var/agent-work/**"],
            "type": "file",
            "gitignore": false,
            "maxDepth": 2
        }),
    );
    assert_eq!(outboxes["type"], "reply", "{outboxes}");
    assert_eq!(
        outboxes["message"]["entries"],
        json!([
            { "path": "./var/agent-work/alpha/chat.md", "type": "file" }
        ])
    );

    let unlimited = call(
        &env,
        instance,
        "3",
        "ctx-a",
        "file_glob",
        json!({ "patterns": ["var/agent-work/**"], "type": "file", "gitignore": false }),
    );
    assert_eq!(unlimited["type"], "reply", "{unlimited}");
    assert_eq!(unlimited["message"]["entries"].as_array().unwrap().len(), 2);
    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_glob_respects_gitignore_and_can_explicitly_include_ignored_files() {
    let env = TestEnv::new();
    let instance = "aromatic-file-find-ignore-v2";
    fs::write(env.workspace().join(".gitignore"), "ignored.txt\n").unwrap();
    fs::write(env.workspace().join("ignored.txt"), "ignored\n").unwrap();
    fs::write(env.workspace().join("visible.txt"), "visible\n").unwrap();
    start(&env, instance);

    let default_result = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_glob",
        json!({ "patterns": ["./"] }),
    );
    assert_eq!(default_result["type"], "reply", "{default_result}");
    let default_paths = default_result["message"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["path"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert!(default_paths.contains(&"./visible.txt"));
    assert!(!default_paths.contains(&"./ignored.txt"));

    let inclusive_result = call(
        &env,
        instance,
        "2",
        "ctx-a",
        "file_glob",
        json!({ "patterns": ["./"], "gitignore": false }),
    );
    assert_eq!(inclusive_result["type"], "reply", "{inclusive_result}");
    let inclusive_paths = inclusive_result["message"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["path"].as_str().unwrap())
        .collect::<Vec<_>>();
    assert!(inclusive_paths.contains(&"./ignored.txt"));

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_search_stops_at_a_nested_git_worktree_root() {
    let env = TestEnv::new();
    let instance = "file-search-nested-git-root";
    let workspace = env.workspace();
    fs::create_dir(workspace.join(".git")).unwrap();
    fs::create_dir(workspace.join("nested")).unwrap();
    fs::write(workspace.join(".gitignore"), "*.txt\n").unwrap();
    fs::write(
        workspace.join("nested/.git"),
        "gitdir: ../.git/worktrees/nested\n",
    )
    .unwrap();
    fs::write(workspace.join("nested/.gitignore"), "local.txt\n").unwrap();
    fs::write(workspace.join("nested/local.txt"), "needle\n").unwrap();
    fs::write(workspace.join("nested/keep.txt"), "needle\n").unwrap();
    start(&env, instance);

    let glob = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_glob",
        json!({ "patterns": ["./nested/*.txt"], "type": "file" }),
    );
    assert_eq!(
        glob["message"]["entries"],
        json!([{ "path": "./nested/keep.txt", "type": "file" }]),
        "{glob}"
    );

    let grep = call(
        &env,
        instance,
        "2",
        "ctx-a",
        "file_grep",
        json!({ "paths": ["./nested/*.txt"], "pattern": "needle", "syntax": "literal" }),
    );
    let files = grep["message"]["files"].as_array().unwrap();
    assert_eq!(files.len(), 1, "{grep}");
    assert_eq!(files[0]["path"], "./nested/keep.txt");
    env.json_command(&["stop", "--instance", instance]);
}

#[cfg(unix)]
#[test]
fn file_read_metadata_reports_missing_entries_and_dangling_symlinks_in_one_batch() {
    use std::os::unix::fs::symlink;

    let env = TestEnv::new();
    let instance = "aromatic-file-read-metadata-batch";
    symlink("missing-target", env.workspace().join("dangling-link")).unwrap();
    start(&env, instance);

    let response = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_read",
        json!({
            "files": [
                { "path": "./missing.txt", "view": "metadata" },
                { "path": "./dangling-link", "view": "metadata" }
            ]
        }),
    );

    assert_eq!(response["type"], "reply", "{response}");
    assert_eq!(response["message"]["files"][0]["path"], "./missing.txt");
    assert_eq!(response["message"]["files"][0]["metadata"]["exists"], false);
    assert!(
        response["message"]["files"][0]["metadata"]
            .get("type")
            .is_none()
    );
    assert_eq!(response["message"]["files"][1]["path"], "./dangling-link");
    assert_eq!(response["message"]["files"][1]["metadata"]["exists"], true);
    assert_eq!(
        response["message"]["files"][1]["metadata"]["type"],
        "symlink"
    );
    assert!(
        response["message"]["files"][1]["metadata"]
            .get("targetType")
            .is_none()
    );

    env.json_command(&["stop", "--instance", instance]);
}

#[cfg(unix)]
#[test]
fn file_read_metadata_does_not_follow_a_workspace_symlink_outside_the_workspace() {
    use std::os::unix::fs::symlink;

    let env = TestEnv::new();
    let outside = tempfile::tempdir().unwrap();
    fs::write(outside.path().join("target.txt"), "outside\n").unwrap();
    symlink(
        outside.path().join("target.txt"),
        env.workspace().join("outside-link"),
    )
    .unwrap();
    fs::write(env.workspace().join("inside-target.txt"), "inside\n").unwrap();
    symlink("inside-target.txt", env.workspace().join("inside-link")).unwrap();
    let instance = "aromatic-file-read-metadata-no-follow";
    start(&env, instance);

    let response = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_read",
        json!({
            "files": [
                { "path": "./outside-link", "view": "metadata" },
                { "path": "./inside-link", "view": "metadata" }
            ]
        }),
    );

    assert_eq!(response["type"], "reply", "{response}");
    let entry = &response["message"]["files"][0];
    assert_eq!(entry["path"], "./outside-link");
    assert_eq!(entry["metadata"]["type"], "symlink");
    assert!(entry["metadata"]["sizeBytes"].is_number(), "{entry}");
    assert!(entry["metadata"].get("targetType").is_none(), "{entry}");
    let inside = &response["message"]["files"][1];
    assert_eq!(inside["metadata"]["type"], "symlink");
    assert_eq!(inside["metadata"]["targetType"], "file", "{inside}");

    fs::create_dir_all(outside.path().join("dir")).unwrap();
    symlink(
        outside.path().join("dir"),
        env.workspace().join("outside-dir"),
    )
    .unwrap();
    let escaped_missing = call(
        &env,
        instance,
        "2",
        "ctx-a",
        "file_read",
        json!({ "files": [{ "path": "./outside-dir/missing.txt", "view": "metadata" }] }),
    );
    assert_eq!(escaped_missing["type"], "error", "{escaped_missing}");

    let missing_tail = call(
        &env,
        instance,
        "3",
        "ctx-a",
        "file_read",
        json!({ "files": [{ "path": "./missing-dir/missing.txt", "view": "metadata" }] }),
    );
    assert_eq!(missing_tail["type"], "reply", "{missing_tail}");
    assert_eq!(
        missing_tail["message"]["files"][0]["metadata"]["exists"],
        false
    );
    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_grep_exact_file_reports_non_text_input() {
    let env = TestEnv::new();
    let instance = "aromatic-file-search-non-text-v2";
    fs::write(
        env.workspace().join("binary.dat"),
        [0xff, 0xfe, b'B', b'A', b'D'],
    )
    .unwrap();
    start(&env, instance);

    let response = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_grep",
        json!({ "paths": ["./binary.dat"], "pattern": "BAD", "syntax": "literal" }),
    );

    assert_eq!(response["type"], "error", "{response}");
    assert_eq!(response["error"]["code"], "file.notText", "{response}");
    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_grep_matches_blank_lines_but_skips_empty_and_bom_only_files() {
    let env = TestEnv::new();
    let instance = "file-grep-bom";
    let cases: [(&str, &[u8], Option<&str>); 4] = [
        ("empty.txt", b"", None),
        ("bom.txt", b"\xef\xbb\xbf", None),
        ("bom-lf.txt", b"\xef\xbb\xbf\n", Some("*1:")),
        ("bom-crlf.txt", b"\xef\xbb\xbf\r\n", Some("*1:")),
    ];
    for (name, bytes, _) in cases {
        fs::write(env.workspace().join(name), bytes).unwrap();
    }
    start(&env, instance);

    for (name, _, expected) in cases {
        let response = call(
            &env,
            instance,
            name,
            "ctx-a",
            "file_grep",
            json!({
                "paths": [format!("./{name}")],
                "pattern": "^$",
                "syntax": "regex",
                "context": 0
            }),
        );

        assert_eq!(response["type"], "reply", "{name}: {response}");
        let files = response["message"]["files"]
            .as_array()
            .expect("file_grep reply contains a files array");
        match expected {
            Some(content) => {
                assert_eq!(files.len(), 1, "{name}: {response}");
                assert_eq!(files[0]["content"], content, "{name}: {response}");
            }
            None => assert!(files.is_empty(), "{name}: {response}"),
        }
    }

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_grep_cursor_continuation_rejects_repeated_query_fields() {
    let env = TestEnv::new();
    let instance = "aromatic-file-search-cursor-v2";
    let paths = (1..=21)
        .map(|index| {
            let name = format!("result-{index:02}.txt");
            fs::write(env.workspace().join(&name), "needle\n").unwrap();
            format!("./{name}")
        })
        .collect::<Vec<_>>();
    start(&env, instance);

    let first_page = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_grep",
        json!({ "paths": paths.clone(), "pattern": "needle", "syntax": "literal" }),
    );
    assert_eq!(first_page["type"], "reply", "{first_page}");
    let cursor = first_page["message"]["nextCursor"].as_str().unwrap();

    let mixed = call(
        &env,
        instance,
        "2",
        "ctx-a",
        "file_grep",
        json!({ "pattern": "needle", "cursor": cursor }),
    );

    assert_eq!(mixed["type"], "error", "{mixed}");
    assert_eq!(mixed["error"]["code"], "tool.invalidArguments");

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_edit_preserves_the_detected_line_ending_style() {
    let env = TestEnv::new();
    let instance = "aromatic-file-ending-v2";
    fs::write(env.workspace().join("document.txt"), b"first\r\nsecond\r\n").unwrap();
    start(&env, instance);

    let read = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_read",
        json!({ "files": [{ "path": "./document.txt", "view": "content" }] }),
    );
    assert_eq!(read["type"], "reply", "{read}");

    let edited = call(
        &env,
        instance,
        "2",
        "ctx-a",
        "file_edit",
        json!({
            "changes": "*** Begin Edit\n*** Patch File: ./document.txt\n@@\n-first\n+updated\n second\n*** End Edit"
        }),
    );

    assert_eq!(edited["type"], "reply", "{edited}");
    assert!(edited["message"].get("complete").is_none(), "{edited}");
    assert_eq!(
        fs::read(env.workspace().join("document.txt")).unwrap(),
        b"updated\r\nsecond\r\n"
    );

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_edit_streams_sparse_patch_for_files_larger_than_the_snapshot_limit() {
    let env = TestEnv::new();
    let instance = "aromatic-file-sparse-patch";
    let mut source = String::from("target old\n");
    while source.len() <= 4 * 1024 * 1024 + 64 * 1024 {
        source.push_str("filler line 0123456789abcdef0123456789abcdef\n");
    }
    let original_len = source.len();
    fs::write(env.workspace().join("large.txt"), source).unwrap();
    start(&env, instance);

    let read = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_read",
        json!({ "files": [{ "path": "./large.txt", "view": "content", "selector": "1-1:raw" }] }),
    );
    assert_eq!(read["type"], "reply", "{read}");

    let edited = call(
        &env,
        instance,
        "2",
        "ctx-a",
        "file_edit",
        json!({
            "changes": "*** Begin Edit\n*** Patch File: ./large.txt\n@@ BOF\n-target old\n+target new\n*** End Edit"
        }),
    );

    assert_eq!(edited["type"], "reply", "{edited}");
    assert_eq!(edited["message"]["operations"][0]["status"], "applied");
    assert_eq!(edited["message"]["operations"][0]["addedLines"], 1);
    assert_eq!(edited["message"]["operations"][0]["removedLines"], 1);
    assert!(edited["message"]["operations"][0].get("diff").is_none());
    let result = fs::read_to_string(env.workspace().join("large.txt")).unwrap();
    assert!(result.starts_with("target new\nfiller line"));
    assert_eq!(result.len(), original_len);

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_edit_sparse_rewrite_preserves_bom_and_crlf_without_old_content_diff() {
    let env = TestEnv::new();
    let instance = "aromatic-file-sparse-rewrite";
    let mut source = b"\xef\xbb\xbfold first\r\n".to_vec();
    while source.len() <= 4 * 1024 * 1024 + 64 * 1024 {
        source.extend_from_slice(b"filler line 0123456789abcdef0123456789abcdef\r\n");
    }
    fs::write(env.workspace().join("large.txt"), source).unwrap();
    start(&env, instance);

    let read = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_read",
        json!({ "files": [{ "path": "./large.txt", "view": "content", "selector": "1-1:raw" }] }),
    );
    assert_eq!(read["type"], "reply", "{read}");

    let edited = call(
        &env,
        instance,
        "2",
        "ctx-a",
        "file_edit",
        json!({
            "changes": "*** Begin Edit\n*** Rewrite File: ./large.txt\nnew first\nnew second\n*** End Edit"
        }),
    );

    assert_eq!(edited["type"], "reply", "{edited}");
    assert_eq!(edited["message"]["operations"][0]["status"], "applied");
    assert!(edited["message"]["operations"][0].get("diff").is_none());
    assert_eq!(
        fs::read(env.workspace().join("large.txt")).unwrap(),
        b"\xef\xbb\xbfnew first\r\nnew second\r\n"
    );

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_edit_rejects_conflicting_external_changes_without_overwriting_them() {
    let env = TestEnv::new();
    let instance = "aromatic-file-conflict-v2";
    fs::write(env.workspace().join("document.txt"), "one\ntwo\nthree\n").unwrap();
    start(&env, instance);

    let read = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_read",
        json!({ "files": [{ "path": "./document.txt", "view": "content" }] }),
    );
    assert_eq!(read["type"], "reply", "{read}");
    fs::write(
        env.workspace().join("document.txt"),
        "one\nexternal\nthree\n",
    )
    .unwrap();

    let edited = call(
        &env,
        instance,
        "2",
        "ctx-a",
        "file_edit",
        json!({
            "changes": "*** Begin Edit\n*** Patch File: ./document.txt\n@@\n one\n-two\n+second\n three\n*** End Edit"
        }),
    );

    assert_eq!(edited["type"], "reply", "{edited}");
    assert_eq!(
        edited["message"]["operations"][0]["status"], "failed",
        "{edited}"
    );
    assert_eq!(
        edited["message"]["operations"][0]["error"]["code"],
        "file.revisionMismatch"
    );
    assert_eq!(
        fs::read_to_string(env.workspace().join("document.txt")).unwrap(),
        "one\nexternal\nthree\n"
    );

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_grep_keeps_the_serialized_page_within_the_rpc_output_budget() {
    let env = TestEnv::new();
    let instance = "aromatic-file-search-budget-v2";
    let line = format!("needle {}\n", "\\\"".repeat(2000));
    for index in 0..40 {
        fs::write(
            env.workspace().join(format!("file-{index:02}.txt")),
            line.repeat(20),
        )
        .unwrap();
    }
    start(&env, instance);

    let mut params = json!({ "pattern": "needle", "syntax": "literal" });
    let mut index = 0;
    // Escaping the quote and backslash pairs lets six results fit in a full byte-limited page.
    let page_sizes = [6, 6, 6, 6, 6, 6, 4];
    for (page, expected_size) in page_sizes.into_iter().enumerate() {
        let searched = call(
            &env,
            instance,
            &format!("page-{page}"),
            "ctx-a",
            "file_grep",
            params,
        );

        assert_eq!(searched["type"], "reply", "page {page}");
        let message = &searched["message"];
        let size = serde_json::to_vec(message).unwrap().len();
        assert!(size <= 1024 * 1024, "page {page} is {size} bytes");
        let files = message["files"].as_array().expect("file_grep files array");
        assert_eq!(files.len(), expected_size, "page {page}");
        for file in files {
            assert_eq!(file["path"], format!("./file-{index:02}.txt"));
            index += 1;
        }

        if page + 1 == page_sizes.len() {
            assert!(message.get("nextCursor").is_none());
            break;
        }
        let cursor = message["nextCursor"].as_str().expect("continuation cursor");
        params = json!({ "cursor": cursor });
    }
    assert_eq!(index, 40);

    fs::write(env.workspace().join("single.txt"), line.repeat(200)).unwrap();
    let oversized = call(
        &env,
        instance,
        "oversized",
        "ctx-a",
        "file_grep",
        json!({ "paths": ["./single.txt"], "pattern": "needle", "syntax": "literal" }),
    );

    assert_eq!(oversized["type"], "error", "{oversized}");
    assert_eq!(
        oversized["error"]["code"], "file.outputTooLarge",
        "{oversized}"
    );

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_glob_cursor_resumes_the_open_traversal_after_root_replacement() {
    let env = TestEnv::new();
    let instance = "aromatic-file-find-continuation";
    let root = env.workspace().join("tree");
    fs::create_dir_all(&root).unwrap();
    for index in 0..250 {
        fs::write(root.join(format!("file-{index:03}.txt")), "value\n").unwrap();
    }
    start(&env, instance);

    let first = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_glob",
        json!({ "patterns": ["./tree"], "type": "file" }),
    );
    assert_eq!(first["type"], "reply", "{first}");
    let first_count = first["message"]["entries"].as_array().unwrap().len();
    assert!(first_count > 0 && first_count <= 200, "{first}");
    let cursor = first["message"]["nextCursor"].as_str().unwrap().to_string();

    #[cfg(windows)]
    {
        let rename = fs::rename(&root, env.workspace().join("tree-original"));
        assert!(
            rename.is_err(),
            "a live Windows cursor must keep its traversal root name stable"
        );
    }
    #[cfg(not(windows))]
    {
        fs::rename(&root, env.workspace().join("tree-original")).unwrap();
        fs::create_dir_all(&root).unwrap();
    }

    let second = call(
        &env,
        instance,
        "2",
        "ctx-a",
        "file_glob",
        json!({ "cursor": cursor.clone() }),
    );
    assert_eq!(second["type"], "reply", "{second}");
    let mut paths: Vec<String> = first["message"]["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["path"].as_str().unwrap().to_string())
        .collect();
    paths.extend(
        second["message"]["entries"]
            .as_array()
            .unwrap()
            .iter()
            .map(|entry| entry["path"].as_str().unwrap().to_string()),
    );

    let reused = call(
        &env,
        instance,
        "3",
        "ctx-a",
        "file_glob",
        json!({ "cursor": cursor }),
    );
    assert_eq!(reused["type"], "reply", "{reused}");
    assert_eq!(reused["message"]["entries"], second["message"]["entries"]);

    let mut next = second["message"]["nextCursor"].as_str().map(str::to_string);
    let mut request_id = 4;
    while let Some(active) = next {
        let page = call(
            &env,
            instance,
            &request_id.to_string(),
            "ctx-a",
            "file_glob",
            json!({ "cursor": active }),
        );
        assert_eq!(page["type"], "reply", "{page}");
        let entries = page["message"]["entries"].as_array().unwrap();
        assert!(!entries.is_empty(), "{page}");
        paths.extend(
            entries
                .iter()
                .map(|entry| entry["path"].as_str().unwrap().to_string()),
        );
        next = page["message"]["nextCursor"].as_str().map(str::to_string);
        request_id += 1;
    }
    assert_eq!(
        paths.len(),
        250,
        "cursor must not lose entries after root replacement"
    );
    for (index, path) in paths.iter().enumerate() {
        assert_eq!(path, &format!("./tree/file-{index:03}.txt"));
    }

    env.json_command(&["stop", "--instance", instance]);
    #[cfg(windows)]
    fs::rename(&root, env.workspace().join("tree-original")).unwrap();
}

#[test]
fn file_glob_cursor_is_bound_to_context_and_workspace() {
    let env = TestEnv::new();
    let instance = "aromatic-file-find-cursor-scope";
    let root = env.workspace().join("tree");
    fs::create_dir_all(&root).unwrap();
    for index in 0..250 {
        fs::write(root.join(format!("file-{index:03}.txt")), "value\n").unwrap();
    }
    start(&env, instance);

    let first = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_glob",
        json!({ "patterns": ["./tree"], "type": "file" }),
    );
    assert_eq!(first["type"], "reply", "{first}");
    let cursor = first["message"]["nextCursor"].as_str().unwrap();

    let other_context = call(
        &env,
        instance,
        "2",
        "ctx-b",
        "file_glob",
        json!({ "cursor": cursor }),
    );
    assert_eq!(other_context["error"]["code"], "file.invalidCursor");

    let other_workspace = env.home().join("other-workspace");
    fs::create_dir_all(&other_workspace).unwrap();
    let wrong_workspace = env.rpc(
        instance,
        "tool",
        &json!({
            "protocol": "rpc",
            "type": "request",
            "id": "3",
            "method": "file_glob",
            "message": {
                "input": { "cursor": cursor },
                "context": {
                    "ctxId": "ctx-a",
                    "source": "mcp",
                    "workspace": other_workspace
                }
            }
        }),
    );
    assert_eq!(wrong_workspace["error"]["code"], "file.invalidCursor");

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_grep_cursor_resumes_the_open_traversal_after_root_replacement() {
    let env = TestEnv::new();
    let instance = "aromatic-file-search-continuation";
    let root = env.workspace().join("search-tree");
    fs::create_dir_all(&root).unwrap();
    for index in 0..25 {
        fs::write(
            root.join(format!("file-{index:03}.txt")),
            format!("needle {index}\n"),
        )
        .unwrap();
    }
    start(&env, instance);

    let first = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_grep",
        json!({
            "paths": ["./search-tree"],
            "pattern": "needle",
            "syntax": "literal",
            "context": 0
        }),
    );
    assert_eq!(first["type"], "reply", "{first}");
    assert_eq!(first["message"]["files"].as_array().unwrap().len(), 20);
    let cursor = first["message"]["nextCursor"].as_str().unwrap().to_string();

    #[cfg(windows)]
    {
        let rename = fs::rename(&root, env.workspace().join("search-tree-original"));
        assert!(
            rename.is_err(),
            "a live Windows cursor must keep its traversal root name stable"
        );
    }
    #[cfg(not(windows))]
    {
        fs::rename(&root, env.workspace().join("search-tree-original")).unwrap();
        fs::create_dir_all(&root).unwrap();
    }

    let second = call(
        &env,
        instance,
        "2",
        "ctx-a",
        "file_grep",
        json!({ "cursor": cursor.clone() }),
    );
    assert_eq!(second["type"], "reply", "{second}");
    let files = second["message"]["files"].as_array().unwrap();
    assert_eq!(files.len(), 5, "{second}");
    assert_eq!(files[0]["path"], "./search-tree/file-020.txt");
    assert_eq!(files[4]["path"], "./search-tree/file-024.txt");
    assert!(second["message"].get("nextCursor").is_none());

    let reused = call(
        &env,
        instance,
        "3",
        "ctx-a",
        "file_grep",
        json!({ "cursor": cursor }),
    );
    assert_eq!(reused["type"], "reply", "{reused}");
    assert_eq!(reused["message"]["files"].as_array().unwrap().len(), 5);

    env.json_command(&["stop", "--instance", instance]);
    #[cfg(windows)]
    fs::rename(&root, env.workspace().join("search-tree-original")).unwrap();
}

#[test]
fn file_glob_cursor_retires_parent_only_after_child_is_used() {
    let env = TestEnv::new();
    let instance = "aromatic-file-find-cursor-ack";
    let root = env.workspace().join("tree");
    fs::create_dir_all(&root).unwrap();
    for index in 0..450 {
        fs::write(root.join(format!("file-{index:03}.txt")), "value\n").unwrap();
    }
    start(&env, instance);

    let first = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_glob",
        json!({ "patterns": ["./tree"], "type": "file" }),
    );
    assert_eq!(first["type"], "reply", "{first}");
    let first_cursor = first["message"]["nextCursor"].as_str().unwrap().to_string();

    let second = call(
        &env,
        instance,
        "2",
        "ctx-a",
        "file_glob",
        json!({ "cursor": first_cursor.clone() }),
    );
    assert_eq!(second["type"], "reply", "{second}");
    let first_count = first["message"]["entries"].as_array().unwrap().len();
    let second_count = second["message"]["entries"].as_array().unwrap().len();
    assert!(first_count > 0 && first_count <= 200, "{first}");
    assert!(second_count > 0 && second_count <= 200, "{second}");
    let second_cursor = second["message"]["nextCursor"]
        .as_str()
        .unwrap()
        .to_string();

    let retry = call(
        &env,
        instance,
        "3",
        "ctx-a",
        "file_glob",
        json!({ "cursor": first_cursor.clone() }),
    );
    assert_eq!(retry["type"], "reply", "{retry}");
    assert_eq!(retry["message"]["entries"], second["message"]["entries"]);

    let third = call(
        &env,
        instance,
        "4",
        "ctx-a",
        "file_glob",
        json!({ "cursor": second_cursor }),
    );
    assert_eq!(third["type"], "reply", "{third}");
    assert!(
        !third["message"]["entries"].as_array().unwrap().is_empty(),
        "{third}"
    );

    let retired = call(
        &env,
        instance,
        "5",
        "ctx-a",
        "file_glob",
        json!({ "cursor": first_cursor }),
    );
    assert_eq!(retired["error"]["code"], "file.invalidCursor", "{retired}");

    let mut paths: Vec<String> = [first, second, third.clone()]
        .iter()
        .flat_map(|page| {
            page["message"]["entries"]
                .as_array()
                .unwrap()
                .iter()
                .map(|entry| entry["path"].as_str().unwrap().to_string())
        })
        .collect();
    let mut next = third["message"]["nextCursor"].as_str().map(str::to_string);
    let mut request_id = 6;
    while let Some(active) = next {
        let page = call(
            &env,
            instance,
            &request_id.to_string(),
            "ctx-a",
            "file_glob",
            json!({ "cursor": active }),
        );
        assert_eq!(page["type"], "reply", "{page}");
        let entries = page["message"]["entries"].as_array().unwrap();
        assert!(!entries.is_empty(), "{page}");
        paths.extend(
            entries
                .iter()
                .map(|entry| entry["path"].as_str().unwrap().to_string()),
        );
        next = page["message"]["nextCursor"].as_str().map(str::to_string);
        request_id += 1;
    }
    assert_eq!(
        paths.len(),
        450,
        "continuation pages must not lose file paths"
    );
    for (index, path) in paths.iter().enumerate() {
        assert_eq!(path, &format!("./tree/file-{index:03}.txt"));
    }
    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_grep_marks_per_file_match_truncation_explicitly() {
    let env = TestEnv::new();
    let instance = "aromatic-file-search-truncated";
    let over_limit = (0..201)
        .map(|index| format!("needle {index}\n"))
        .collect::<String>();
    let at_limit = (0..200)
        .map(|index| format!("needle {index}\n"))
        .collect::<String>();
    fs::write(env.workspace().join("over.txt"), over_limit).unwrap();
    fs::write(env.workspace().join("exact.txt"), at_limit).unwrap();
    start(&env, instance);

    let truncated = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_grep",
        json!({
            "paths": ["./over.txt"],
            "pattern": "needle",
            "syntax": "literal",
            "context": 0
        }),
    );
    assert_eq!(truncated["type"], "reply", "{truncated}");
    assert_eq!(truncated["message"]["files"][0]["truncated"], true);
    assert_eq!(truncated["message"]["files"][0]["nextLine"], 201);

    let continued = call(
        &env,
        instance,
        "1b",
        "ctx-a",
        "file_grep",
        json!({
            "paths": ["./over.txt"],
            "pattern": "needle",
            "syntax": "literal",
            "context": 0,
            "startLine": 201
        }),
    );
    assert_eq!(continued["type"], "reply", "{continued}");
    assert!(
        continued["message"]["files"][0]["content"]
            .as_str()
            .unwrap()
            .contains("*201:needle 200"),
        "{continued}"
    );
    assert!(continued["message"]["files"][0].get("truncated").is_none());
    assert!(continued["message"]["files"][0].get("nextLine").is_none());

    let exact = call(
        &env,
        instance,
        "2",
        "ctx-a",
        "file_grep",
        json!({
            "paths": ["./exact.txt"],
            "pattern": "needle",
            "syntax": "literal",
            "context": 0
        }),
    );
    assert_eq!(exact["type"], "reply", "{exact}");
    assert!(exact["message"]["files"][0].get("truncated").is_none());
    assert!(exact["message"]["files"][0].get("nextLine").is_none());

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_grep_exact_page_does_not_return_an_empty_continuation() {
    let env = TestEnv::new();
    let instance = "aromatic-file-search-exact-page";
    let root = env.workspace().join("exact-page");
    fs::create_dir_all(&root).unwrap();
    for index in 0..20 {
        fs::write(root.join(format!("file-{index:02}.txt")), "needle\n").unwrap();
    }
    start(&env, instance);

    let searched = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_grep",
        json!({
            "paths": ["./exact-page"],
            "pattern": "needle",
            "syntax": "literal",
            "context": 0
        }),
    );
    assert_eq!(searched["type"], "reply", "{searched}");
    assert_eq!(searched["message"]["files"].as_array().unwrap().len(), 20);
    assert!(
        searched["message"].get("nextCursor").is_none(),
        "{searched}"
    );

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_read_batch_keeps_successful_items_when_one_path_fails() {
    let env = TestEnv::new();
    let instance = "aromatic-file-read-partial-batch";
    fs::write(env.workspace().join("first.txt"), "first\n").unwrap();
    fs::write(env.workspace().join("second.txt"), "second\n").unwrap();
    start(&env, instance);

    let response = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_read",
        json!({
            "files": [
                { "path": "first.txt", "selector": "1-1:raw" },
                { "path": "missing.txt" },
                { "path": "second.txt", "selector": "1-1:raw" }
            ]
        }),
    );

    assert_eq!(response["type"], "reply", "{response}");
    let files = response["message"]["files"].as_array().unwrap();
    assert_eq!(files.len(), 3);
    assert_eq!(files[0]["path"], "./first.txt");
    assert_eq!(files[0]["content"], "1:first");
    assert_eq!(files[1]["path"], "./missing.txt");
    assert_eq!(files[1]["error"]["code"], "file.notFound");
    assert!(files[1].get("view").is_none());
    assert_eq!(files[2]["path"], "./second.txt");
    assert_eq!(files[2]["content"], "1:second");

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_edit_canonical_anchors_and_multi_hunk_coverage_survive_move() {
    let env = TestEnv::new();
    let instance = "file-canonical-coverage-move";
    let path = env.workspace().join("source.txt");
    fs::write(&path, "head\nprivate\nanchor\nold\ntail\n").unwrap();
    start(&env, instance);

    for (id, selector) in [("1", "1-1:raw"), ("2", "4-4:raw")] {
        let read = call(
            &env,
            instance,
            id,
            "ctx-a",
            "file_read",
            json!({
                "files": [{"path": "source.txt", "selector": selector}]
            }),
        );
        assert_eq!(read["type"], "reply", "{read}");
    }
    // An unanchored boundary insert requires read coverage on the boundary line.
    // In a patch+move section, failure leaves both source and destination unchanged.
    let denied = call(
        &env,
        instance,
        "3",
        "ctx-a",
        "file_edit",
        json!({
            "changes": "*** Begin Patch\n*** Update File: source.txt\n*** Move to: renamed.txt\n@@\n+last\n*** End of File\n*** End Patch"
        }),
    );
    assert_eq!(denied["type"], "reply", "{denied}");
    assert_eq!(
        denied["message"]["operations"][0]["error"]["code"], "file.unreadRange",
        "{denied}"
    );
    assert_eq!(
        denied["message"]["operations"][1]["status"], "notExecuted",
        "{denied}"
    );
    assert_eq!(
        fs::read_to_string(&path).unwrap(),
        "head\nprivate\nanchor\nold\ntail\n"
    );
    assert!(!env.workspace().join("renamed.txt").exists());

    let read = call(
        &env,
        instance,
        "4",
        "ctx-a",
        "file_read",
        json!({
            "files": [{"path": "source.txt", "selector": "5-5:raw"}]
        }),
    );
    assert_eq!(read["type"], "reply", "{read}");
    let edited = call(
        &env,
        instance,
        "5",
        "ctx-a",
        "file_edit",
        json!({
            "changes": "*** Begin Patch \n*** Update File: source.txt\n*** Move to: renamed.txt\n@@\n+first\n*** Beginning of File\n@@ anchor\n-old\n+new\n@@\n+last\n*** End of File\n\n *** End Patch"
        }),
    );
    assert_eq!(edited["type"], "reply", "{edited}");
    assert!(
        edited["message"]["operations"]
            .as_array()
            .unwrap()
            .iter()
            .all(|op| op["status"] == "applied"),
        "{edited}"
    );
    let renamed = env.workspace().join("renamed.txt");
    assert_eq!(
        fs::read_to_string(&renamed).unwrap(),
        "first\nhead\nprivate\nanchor\nnew\ntail\nlast\n"
    );

    let followup = call(
        &env,
        instance,
        "6",
        "ctx-a",
        "file_edit",
        json!({
            "changes": "*** Begin Patch\n*** Update File: renamed.txt\n@@\n-new\n+newer\n@@\n-last\n+later\n*** End of File\n*** End Patch"
        }),
    );
    assert_eq!(followup["type"], "reply", "{followup}");
    assert_eq!(
        followup["message"]["operations"][0]["status"], "applied",
        "{followup}"
    );
    assert_eq!(
        fs::read_to_string(&renamed).unwrap(),
        "first\nhead\nprivate\nanchor\nnewer\ntail\nlater\n"
    );
    assert!(!path.exists());
    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_edit_canonical_patch_supports_all_operations_and_literal_bodies() {
    let env = TestEnv::new();
    let instance = "aromatic-file-edit-canonical-patch";
    fs::write(env.workspace().join("source.txt"), "same\nanchor\nsame\n").unwrap();
    fs::write(env.workspace().join("rewrite.txt"), "old\n").unwrap();
    fs::write(env.workspace().join("remove.txt"), "remove\n").unwrap();
    start(&env, instance);

    let read = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_read",
        json!({"files": [
            {"path": "source.txt"},
            {"path": "rewrite.txt"},
            {"path": "remove.txt"}
        ]}),
    );
    assert_eq!(read["type"], "reply", "{read}");

    let edited = call(
        &env,
        instance,
        "2",
        "ctx-a",
        "file_edit",
        json!({"changes": concat!(
            "*** Begin Patch\n",
            "*** Add File: literal.txt\n",
            "+*** Delete File: source.txt\n",
            "++plus\n",
            "+-minus\n",
            "+\n",
            "\n",
            "*** Update File: source.txt\n",
            "*** Move to: renamed.txt\n",
            "@@ anchor\n",
            "-same\n",
            "+changed\n",
            "*** Update File: renamed.txt\n",
            "*** Move to: final.txt\n",
            "\n",
            "*** Rewrite File: rewrite.txt\n",
            "+*** End Patch\n",
            "++new\n",
            "*** Delete File: remove.txt\n",
            "*** End Patch"
        )}),
    );
    assert_eq!(edited["type"], "reply", "{edited}");
    assert!(
        edited["message"]["operations"]
            .as_array()
            .unwrap()
            .iter()
            .all(|op| op["status"] == "applied"),
        "{edited}"
    );
    assert_eq!(
        fs::read_to_string(env.workspace().join("literal.txt")).unwrap(),
        "*** Delete File: source.txt\n+plus\n-minus\n\n"
    );
    assert_eq!(
        fs::read_to_string(env.workspace().join("final.txt")).unwrap(),
        "same\nanchor\nchanged\n"
    );
    assert_eq!(
        fs::read_to_string(env.workspace().join("rewrite.txt")).unwrap(),
        "*** End Patch\n+new\n"
    );
    for name in ["source.txt", "renamed.txt", "remove.txt"] {
        assert!(!env.workspace().join(name).exists(), "{name}");
    }
    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_edit_accepts_common_apply_patch_aliases() {
    let env = TestEnv::new();
    let instance = "aromatic-file-edit-aliases";
    fs::write(env.workspace().join("document.txt"), "old\n").unwrap();
    start(&env, instance);

    let read = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_read",
        json!({ "files": [{ "path": "document.txt", "selector": "1-1:raw" }] }),
    );
    assert_eq!(read["type"], "reply", "{read}");

    let edited = call(
        &env,
        instance,
        "2",
        "ctx-a",
        "file_edit",
        json!({
            "changes": concat!(
                "*** Begin Patch\n",
                "*** Update File: document.txt\n",
                "@@\n",
                "-old\n",
                "+new\n",
                "*** Add File: added.txt\n",
                "+first\n",
                "+second\n",
                "*** End Patch"
            )
        }),
    );

    assert_eq!(edited["type"], "reply", "{edited}");
    assert_eq!(
        fs::read_to_string(env.workspace().join("document.txt")).unwrap(),
        "new\n"
    );
    assert_eq!(
        fs::read_to_string(env.workspace().join("added.txt")).unwrap(),
        "first\nsecond\n"
    );

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_edit_accepts_pi_v2_redundant_apply_patch_trailer() {
    let env = TestEnv::new();
    let instance = "aromatic-file-edit-pi-v2-trailer";
    fs::write(env.workspace().join("document.txt"), "old\n").unwrap();
    start(&env, instance);

    let read = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_read",
        json!({ "files": [{ "path": "document.txt", "selector": "1-1:raw" }] }),
    );
    assert_eq!(read["type"], "reply", "{read}");

    let edited = call(
        &env,
        instance,
        "2",
        "ctx-a",
        "file_edit",
        json!({
            "changes": concat!(
                "*** Begin Patch\n",
                "*** Update File: document.txt\n",
                "@@\n",
                "-old\n",
                "+new\n",
                "*** End Patch\n",
                "*** End Edit"
            )
        }),
    );

    assert_eq!(edited["type"], "reply", "{edited}");
    assert_eq!(
        fs::read_to_string(env.workspace().join("document.txt")).unwrap(),
        "new\n"
    );

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_edit_canonical_wrapper_does_not_absorb_end_patch_trailer() {
    let env = TestEnv::new();
    let instance = "aromatic-file-edit-canonical-end-patch";
    fs::write(env.workspace().join("document.txt"), "old\n").unwrap();
    start(&env, instance);

    let read = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_read",
        json!({ "files": [{ "path": "document.txt", "selector": "1-1:raw" }] }),
    );
    assert_eq!(read["type"], "reply", "{read}");

    let edited = call(
        &env,
        instance,
        "2",
        "ctx-a",
        "file_edit",
        json!({
            "changes": concat!(
                "*** Begin Edit\n",
                "*** Patch File: document.txt\n",
                "@@\n",
                "-old\n",
                "+new\n",
                "*** End Patch\n",
                "*** End Edit"
            )
        }),
    );

    assert_eq!(edited["type"], "error", "{edited}");
    assert_eq!(
        fs::read_to_string(env.workspace().join("document.txt")).unwrap(),
        "old\n"
    );

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_tools_normalize_bare_workspace_paths_and_selector_ranges() {
    let env = TestEnv::new();
    let instance = "aromatic-file-path-normalization";
    fs::write(
        env.workspace().join("document.txt"),
        "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\n",
    )
    .unwrap();
    start(&env, instance);

    let read = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_read",
        json!({
            "files": [{
                "path": "document.txt",
                "selector": "6-8,2-4,4-6:raw"
            }]
        }),
    );
    assert_eq!(read["type"], "reply", "{read}");
    assert_eq!(read["message"]["files"][0]["path"], "./document.txt");
    assert_eq!(
        read["message"]["files"][0]["content"],
        "2:two\n3:three\n4:four\n5:five\n6:six\n7:seven\n8:eight"
    );

    let found = call(
        &env,
        instance,
        "2",
        "ctx-a",
        "file_glob",
        json!({ "patterns": ["document.txt"] }),
    );
    assert_eq!(found["type"], "reply", "{found}");
    assert_eq!(found["message"]["entries"][0]["path"], "./document.txt");

    let searched = call(
        &env,
        instance,
        "3",
        "ctx-a",
        "file_grep",
        json!({ "paths": ["document.txt"], "pattern": "six", "syntax": "literal" }),
    );
    assert_eq!(searched["type"], "reply", "{searched}");
    assert_eq!(searched["message"]["files"][0]["path"], "./document.txt");

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_grep_treats_missing_paths_as_empty_and_recovers_malformed_default_regex_as_literal() {
    let env = TestEnv::new();
    let instance = "aromatic-file-grep-tolerant";
    fs::write(
        env.workspace().join("document.txt"),
        "const value = new Server(1);\n",
    )
    .unwrap();
    start(&env, instance);

    let missing = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_grep",
        json!({ "paths": ["missing.txt"], "pattern": "needle", "syntax": "literal" }),
    );
    assert_eq!(missing["type"], "reply", "{missing}");
    assert_eq!(missing["message"]["files"], json!([]));

    let fallback = call(
        &env,
        instance,
        "2",
        "ctx-a",
        "file_grep",
        json!({ "paths": ["document.txt"], "pattern": "new Server(" }),
    );
    assert_eq!(fallback["type"], "reply", "{fallback}");
    assert_eq!(fallback["message"]["files"][0]["path"], "./document.txt");
    assert!(
        fallback["message"]["files"][0]["content"]
            .as_str()
            .is_some_and(|content| content.contains("new Server(1)")),
        "{fallback}"
    );

    let explicit_regex = call(
        &env,
        instance,
        "3",
        "ctx-a",
        "file_grep",
        json!({ "paths": ["document.txt"], "pattern": "new Server(", "syntax": "regex" }),
    );
    assert_eq!(explicit_regex["type"], "error", "{explicit_regex}");
    assert_eq!(explicit_regex["error"]["code"], "file.invalidRegex");

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_edit_semantic_failure_leaves_entire_changeset_unapplied() {
    let env = TestEnv::new();
    let instance = "aromatic-file-edit-semantic-atomic";
    fs::write(env.workspace().join("existing.txt"), "old\n").unwrap();
    start(&env, instance);

    let read = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_read",
        json!({ "files": [{ "path": "existing.txt", "selector": "1-1:raw" }] }),
    );
    assert_eq!(read["type"], "reply", "{read}");

    let edited = call(
        &env,
        instance,
        "2",
        "ctx-a",
        "file_edit",
        json!({
            "changes": concat!(
                "*** Begin Edit\n",
                "*** Write File: created.txt\n",
                "created\n",
                "*** Patch File: existing.txt\n",
                "@@\n",
                "-missing\n",
                "+changed\n",
                "*** End Edit"
            )
        }),
    );

    assert_eq!(edited["type"], "reply", "{edited}");
    assert_eq!(edited["message"]["operations"][0]["status"], "notExecuted");
    assert_eq!(edited["message"]["operations"][1]["status"], "failed");
    assert_eq!(
        edited["message"]["operations"][1]["error"]["code"],
        "file.patchNotFound"
    );
    assert!(!env.workspace().join("created.txt").exists());
    assert_eq!(
        fs::read_to_string(env.workspace().join("existing.txt")).unwrap(),
        "old\n"
    );

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_read_batch_preserves_multiple_successes_around_a_missing_item() {
    let env = TestEnv::new();
    let instance = "aromatic-file-read-partial-mixed";
    fs::write(env.workspace().join("first.txt"), "first\n").unwrap();
    fs::write(env.workspace().join("third.txt"), "third\n").unwrap();
    start(&env, instance);

    let response = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_read",
        json!({
            "files": [
                { "path": "first.txt", "selector": "1-1:raw" },
                { "path": "missing.txt", "selector": "1-1:raw" },
                { "path": "third.txt", "selector": "1-1:raw" }
            ]
        }),
    );

    assert_eq!(response["type"], "reply", "{response}");
    let files = response["message"]["files"].as_array().unwrap();
    assert_eq!(files.len(), 3, "{response}");
    assert_eq!(files[0]["path"], "./first.txt");
    assert_eq!(files[0]["content"], "1:first");
    assert_eq!(files[1]["path"], "./missing.txt");
    assert_eq!(files[1]["error"]["code"], "file.notFound");
    assert_eq!(files[2]["path"], "./third.txt");
    assert_eq!(files[2]["content"], "1:third");

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_glob_and_grep_mix_missing_and_existing_paths_without_losing_results() {
    let env = TestEnv::new();
    let instance = "aromatic-file-discovery-partial-mixed";
    fs::write(env.workspace().join("present.txt"), "needle\n").unwrap();
    start(&env, instance);

    let globbed = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_glob",
        json!({ "patterns": ["missing.txt", "present.txt"], "type": "file" }),
    );
    assert_eq!(globbed["type"], "reply", "{globbed}");
    assert_eq!(
        globbed["message"]["entries"],
        json!([{ "path": "./present.txt", "type": "file" }])
    );

    let searched = call(
        &env,
        instance,
        "2",
        "ctx-a",
        "file_grep",
        json!({ "paths": ["missing.txt", "present.txt"], "pattern": "needle", "syntax": "literal" }),
    );
    assert_eq!(searched["type"], "reply", "{searched}");
    assert_eq!(searched["message"]["files"].as_array().unwrap().len(), 1);
    assert_eq!(searched["message"]["files"][0]["path"], "./present.txt");

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_read_selector_clamps_eof_but_rejects_fully_out_of_bounds_ranges() {
    let env = TestEnv::new();
    let instance = "aromatic-file-read-selector-boundary";
    fs::write(env.workspace().join("document.txt"), "one\ntwo\nthree\n").unwrap();
    start(&env, instance);

    let clamped = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_read",
        json!({ "files": [{ "path": "document.txt", "selector": "2-999:raw" }] }),
    );
    assert_eq!(clamped["type"], "reply", "{clamped}");
    assert_eq!(clamped["message"]["files"][0]["content"], "2:two\n3:three");

    let outside = call(
        &env,
        instance,
        "2",
        "ctx-a",
        "file_read",
        json!({ "files": [{ "path": "document.txt", "selector": "99-120:raw" }] }),
    );
    assert_eq!(outside["type"], "reply", "{outside}");
    assert_eq!(
        outside["message"]["files"][0]["error"]["code"], "file.invalidRange",
        "{outside}"
    );

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_edit_aliases_preserve_dependent_change_set_semantics() {
    let env = TestEnv::new();
    let instance = "aromatic-file-edit-alias-chain";
    start(&env, instance);

    let edited = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_edit",
        json!({
            "changes": concat!(
                "*** Begin Patch\n",
                "*** Add File: chained.txt\n",
                "+one\n",
                "*** Update File: chained.txt\n",
                "@@\n",
                "-one\n",
                "+two\n",
                "*** End Patch"
            )
        }),
    );

    assert_eq!(edited["type"], "reply", "{edited}");
    assert!(
        edited["message"]["operations"]
            .as_array()
            .unwrap()
            .iter()
            .all(|operation| operation["status"] == "applied"),
        "{edited}"
    );
    assert_eq!(
        fs::read_to_string(env.workspace().join("chained.txt")).unwrap(),
        "two\n"
    );

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_edit_semantic_validation_handles_large_existing_files_without_partial_commit() {
    let env = TestEnv::new();
    let instance = "aromatic-file-edit-large-semantic-atomic";
    let large = format!("{}tail\n", "x\n".repeat(2_200_000));
    fs::write(env.workspace().join("large.txt"), &large).unwrap();
    start(&env, instance);

    let read = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_read",
        json!({ "files": [{ "path": "large.txt", "selector": "2200001-2200001:raw" }] }),
    );
    assert_eq!(read["type"], "reply", "{read}");

    let edited = call(
        &env,
        instance,
        "2",
        "ctx-a",
        "file_edit",
        json!({
            "changes": concat!(
                "*** Begin Edit\n",
                "*** Write File: should-not-exist.txt\n",
                "created\n",
                "*** Patch File: large.txt\n",
                "@@\n",
                "-missing-tail\n",
                "+changed\n",
                "*** End Edit"
            )
        }),
    );

    assert_eq!(edited["type"], "reply", "{edited}");
    assert_eq!(edited["message"]["operations"][0]["status"], "notExecuted");
    assert_eq!(edited["message"]["operations"][1]["status"], "failed");
    assert!(!env.workspace().join("should-not-exist.txt").exists());
    assert_eq!(
        fs::metadata(env.workspace().join("large.txt"))
            .unwrap()
            .len(),
        large.len() as u64
    );

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_read_batch_isolates_invalid_range_and_non_text_items() {
    let env = TestEnv::new();
    let instance = "aromatic-file-read-partial-errors";
    fs::write(env.workspace().join("good.txt"), "one\ntwo\n").unwrap();
    fs::write(env.workspace().join("binary.bin"), b"abc\0def\n").unwrap();
    start(&env, instance);

    let response = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_read",
        json!({
            "files": [
                { "path": "good.txt", "selector": "1-1:raw" },
                { "path": "good.txt", "selector": "99-100:raw" },
                { "path": "binary.bin" },
                { "path": "good.txt", "selector": "2-2:raw" }
            ]
        }),
    );

    assert_eq!(response["type"], "reply", "{response}");
    let files = response["message"]["files"].as_array().unwrap();
    assert_eq!(files.len(), 4, "{response}");
    assert_eq!(files[0]["content"], "1:one");
    assert_eq!(files[1]["error"]["code"], "file.invalidRange");
    assert_eq!(files[2]["error"]["code"], "file.notText");
    assert_eq!(files[3]["content"], "2:two");

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_edit_external_revision_failure_before_commit_keeps_prior_operations_unapplied() {
    let env = TestEnv::new();
    let instance = "aromatic-file-edit-revision-semantic-atomic";
    fs::write(env.workspace().join("existing.txt"), "old\n").unwrap();
    start(&env, instance);

    let read = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_read",
        json!({ "files": [{ "path": "existing.txt", "selector": "1-1:raw" }] }),
    );
    assert_eq!(read["type"], "reply", "{read}");
    fs::write(env.workspace().join("existing.txt"), "external\n").unwrap();

    let edited = call(
        &env,
        instance,
        "2",
        "ctx-a",
        "file_edit",
        json!({
            "changes": concat!(
                "*** Begin Edit\n",
                "*** Write File: created.txt\n",
                "created\n",
                "*** Rewrite File: existing.txt\n",
                "ours\n",
                "*** End Edit"
            )
        }),
    );

    assert_eq!(edited["type"], "reply", "{edited}");
    assert_eq!(edited["message"]["operations"][0]["status"], "notExecuted");
    assert_eq!(edited["message"]["operations"][1]["status"], "failed");
    assert_eq!(
        edited["message"]["operations"][1]["error"]["code"],
        "file.revisionMismatch"
    );
    assert!(!env.workspace().join("created.txt").exists());
    assert_eq!(
        fs::read_to_string(env.workspace().join("existing.txt")).unwrap(),
        "external\n"
    );

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_edit_semantic_failure_after_virtual_move_leaves_no_intermediate_paths() {
    let env = TestEnv::new();
    let instance = "aromatic-file-edit-virtual-move-atomic";
    start(&env, instance);

    let edited = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_edit",
        json!({
            "changes": concat!(
                "*** Begin Edit\n",
                "*** Write File: first.txt\n",
                "one\n",
                "*** Move File: first.txt\n",
                "*** To: second.txt\n",
                "*** Patch File: second.txt\n",
                "@@\n",
                "-missing\n",
                "+two\n",
                "*** End Edit"
            )
        }),
    );

    assert_eq!(edited["type"], "reply", "{edited}");
    assert_eq!(edited["message"]["operations"][0]["status"], "notExecuted");
    assert_eq!(edited["message"]["operations"][1]["status"], "notExecuted");
    assert_eq!(edited["message"]["operations"][2]["status"], "failed");
    assert_eq!(
        edited["message"]["operations"][2]["error"]["code"],
        "file.patchNotFound"
    );
    assert!(!env.workspace().join("first.txt").exists());
    assert!(!env.workspace().join("second.txt").exists());

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_edit_semantic_failure_does_not_create_missing_parent_directories() {
    let env = TestEnv::new();
    let instance = "aromatic-file-parent-semantic-atomic";
    fs::write(env.workspace().join("existing.txt"), "old\n").unwrap();
    start(&env, instance);

    let read = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_read",
        json!({ "files": [{ "path": "existing.txt", "selector": "1-1:raw" }] }),
    );
    assert_eq!(read["type"], "reply", "{read}");

    let edited = call(
        &env,
        instance,
        "2",
        "ctx-a",
        "file_edit",
        json!({
            "changes": concat!(
                "*** Begin Edit\n",
                "*** Write File: generated/deep/new.txt\n",
                "new file\n",
                "*** Patch File: existing.txt\n",
                "@@\n",
                "-missing\n",
                "+changed\n",
                "*** End Edit"
            )
        }),
    );

    assert_eq!(edited["type"], "reply", "{edited}");
    assert_eq!(edited["message"]["operations"][0]["status"], "notExecuted");
    assert_eq!(edited["message"]["operations"][1]["status"], "failed");
    assert_eq!(
        edited["message"]["operations"][1]["error"]["code"],
        "file.patchNotFound"
    );
    assert!(!env.workspace().join("generated").exists());
    assert_eq!(
        fs::read_to_string(env.workspace().join("existing.txt")).unwrap(),
        "old\n"
    );

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_edit_semantic_failure_at_operation_limit_leaves_all_prior_writes_unapplied() {
    let env = TestEnv::new();
    let instance = "aromatic-file-edit-semantic-limit";
    fs::write(env.workspace().join("existing.txt"), "old\n").unwrap();
    start(&env, instance);

    let read = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_read",
        json!({ "files": [{ "path": "existing.txt", "selector": "1-1:raw" }] }),
    );
    assert_eq!(read["type"], "reply", "{read}");

    let mut changes = String::from("*** Begin Edit\n");
    for index in 0..255 {
        changes.push_str(&format!(
            "*** Write File: generated-{index:03}.txt\nvalue-{index}\n"
        ));
    }
    changes.push_str("*** Patch File: existing.txt\n@@\n-missing\n+changed\n*** End Edit");

    let edited = call(
        &env,
        instance,
        "2",
        "ctx-a",
        "file_edit",
        json!({ "changes": changes }),
    );

    assert_eq!(edited["type"], "reply", "{edited}");
    let operations = edited["message"]["operations"].as_array().unwrap();
    assert_eq!(operations.len(), 256, "{edited}");
    assert!(
        operations[..255]
            .iter()
            .all(|operation| operation["status"] == "notExecuted"),
        "{edited}"
    );
    assert_eq!(operations[255]["status"], "failed");
    assert_eq!(operations[255]["error"]["code"], "file.patchNotFound");
    for index in 0..255 {
        assert!(
            !env.workspace()
                .join(format!("generated-{index:03}.txt"))
                .exists()
        );
    }
    assert_eq!(
        fs::read_to_string(env.workspace().join("existing.txt")).unwrap(),
        "old\n"
    );

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_read_raw_view_returns_unnumbered_content_and_establishes_edit_coverage() {
    let env = TestEnv::new();
    let instance = "aromatic-file-read-raw-v2";
    let payload = "{\n  \"service\": \"auth\",\n  \"replicas\": 3\n}\n";
    fs::write(env.workspace().join("config.json"), payload).unwrap();
    start(&env, instance);

    let read = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_read",
        json!({ "files": [{ "path": "config.json", "view": "raw" }] }),
    );
    assert_eq!(read["type"], "reply", "{read}");
    let entry = &read["message"]["files"][0];
    assert_eq!(entry["view"], "raw", "{read}");
    let content = entry["content"].as_str().expect("raw content string");
    let parsed: serde_json::Value =
        serde_json::from_str(content).expect("raw content should parse directly as JSON");
    assert_eq!(parsed["service"], "auth");
    assert_eq!(parsed["replicas"], 3);

    // Raw read also establishes file_edit coverage
    let edited = call(
        &env,
        instance,
        "2",
        "ctx-a",
        "file_edit",
        json!({
            "changes": "*** Begin Edit\n*** Patch File: config.json\n@@\n   \"service\": \"auth\",\n-  \"replicas\": 3\n+  \"replicas\": 4\n }\n*** End Edit"
        }),
    );
    assert_eq!(edited["type"], "reply", "{edited}");
    assert_eq!(
        edited["message"]["operations"][0]["status"], "applied",
        "{edited}"
    );

    // Selector works with view=raw as well
    let sliced = call(
        &env,
        instance,
        "3",
        "ctx-a",
        "file_read",
        json!({ "files": [{ "path": "config.json", "view": "raw", "selector": "2-3:raw" }] }),
    );
    assert_eq!(sliced["type"], "reply", "{sliced}");
    assert_eq!(sliced["message"]["files"][0]["view"], "raw");
    assert_eq!(
        sliced["message"]["files"][0]["content"],
        "  \"service\": \"auth\",\n  \"replicas\": 4"
    );

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_read_raw_preserves_leading_blank_lines() {
    let env = TestEnv::new();
    let instance = "file-read-raw-blank-lines";
    fs::write(env.workspace().join("leading.txt"), "\n\nhello").unwrap();
    fs::write(env.workspace().join("sliced.txt"), "header\n\nhello").unwrap();
    start(&env, instance);

    let read = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_read",
        json!({ "files": [
            { "path": "leading.txt", "view": "raw" },
            { "path": "sliced.txt", "view": "raw", "selector": "2-3:raw" }
        ] }),
    );

    assert_eq!(read["type"], "reply", "{read}");
    assert_eq!(
        read["message"]["files"][0]["content"], "\n\nhello",
        "{read}"
    );
    assert_eq!(read["message"]["files"][1]["content"], "\nhello", "{read}");
    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_edit_noop_patch_and_rewrite_do_not_rewrite_file_on_disk() {
    let env = TestEnv::new();
    let instance = "aromatic-file-edit-noop-skip-publish";
    let target = env.workspace().join("steady.txt");
    fs::write(&target, "alpha\nbeta\n").unwrap();
    start(&env, instance);

    let read = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_read",
        json!({ "files": [{ "path": "steady.txt", "selector": "1-2:raw" }] }),
    );
    assert_eq!(read["type"], "reply", "{read}");

    let before_meta = fs::metadata(&target).unwrap();
    #[cfg(unix)]
    let before_ino = {
        use std::os::unix::fs::MetadataExt;
        before_meta.ino()
    };

    let noop_patch = call(
        &env,
        instance,
        "2",
        "ctx-a",
        "file_edit",
        json!({
            "changes": "*** Begin Patch\n*** Update File: steady.txt\n@@\n alpha\n beta\n*** End Patch"
        }),
    );
    assert_eq!(noop_patch["type"], "reply", "{noop_patch}");
    assert_eq!(
        noop_patch["message"]["operations"][0]["status"], "applied",
        "{noop_patch}"
    );
    assert!(
        noop_patch["message"]["operations"][0]
            .get("addedLines")
            .is_none()
    );
    assert!(
        noop_patch["message"]["operations"][0]
            .get("removedLines")
            .is_none()
    );

    let after_patch_meta = fs::metadata(&target).unwrap();
    assert_eq!(
        after_patch_meta.modified().unwrap(),
        before_meta.modified().unwrap()
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        assert_eq!(after_patch_meta.ino(), before_ino);
    }

    let noop_rewrite = call(
        &env,
        instance,
        "3",
        "ctx-a",
        "file_edit",
        json!({
            "changes": "*** Begin Patch\n*** Rewrite File: steady.txt\nalpha\nbeta\n*** End Patch"
        }),
    );
    assert_eq!(noop_rewrite["type"], "reply", "{noop_rewrite}");
    assert_eq!(
        noop_rewrite["message"]["operations"][0]["status"], "applied",
        "{noop_rewrite}"
    );
    assert!(
        noop_rewrite["message"]["operations"][0]
            .get("addedLines")
            .is_none()
    );
    assert!(
        noop_rewrite["message"]["operations"][0]
            .get("removedLines")
            .is_none()
    );

    let after_rewrite_meta = fs::metadata(&target).unwrap();
    assert_eq!(
        after_rewrite_meta.modified().unwrap(),
        before_meta.modified().unwrap()
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        assert_eq!(after_rewrite_meta.ino(), before_ino);
    }

    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_grep_summary_cursor_delivers_every_path_within_the_model_budget() {
    let env = TestEnv::new();
    let instance = "file-grep-summary-budget";
    let mut expected = Vec::new();
    for i in 0..200 {
        let name = format!("feature-{i:03}-{}.txt", "x".repeat(80));
        fs::write(env.workspace().join(&name), "hit\nhit\n").unwrap();
        expected.push(format!("./{name}"));
    }
    start(&env, instance);
    for mode in ["files", "count"] {
        let mut input = json!({ "pattern": "hit", "paths": ["./"], "outputMode": mode });
        let mut paths = Vec::new();
        loop {
            let reply = env.rpc(instance, "tool", &json!({
                "protocol": "rpc", "type": "request", "id": format!("{mode}-{}", paths.len()),
                "method": "file_grep", "message": {
                    "input": input,
                    "context": { "ctxId": "ctx-a", "source": "mcp", "workspace": env.workspace(), "grepPageBytes": 3000 }
                }
            }));
            assert_eq!(reply["type"], "reply", "{reply}");
            let page = &reply["message"];
            assert_eq!(page["outputMode"], mode);
            assert!(serde_json::to_vec(page).unwrap().len() <= 3000);
            let files = page["files"].as_array().unwrap();
            assert!(!files.is_empty());
            for file in files {
                assert_eq!(file["matchCount"].as_u64(), (mode == "count").then_some(2));
                paths.push(file["path"].as_str().unwrap().to_string());
            }
            assert!(paths.len() <= expected.len());
            let Some(cursor) = page["nextCursor"].as_str() else {
                break;
            };
            input = json!({ "cursor": cursor });
        }
        paths.sort();
        assert_eq!(paths, expected);
    }
    env.json_command(&["stop", "--instance", instance]);
}

#[test]
fn file_grep_supports_output_modes_and_max_matches_per_file() {
    let env = TestEnv::new();
    let instance = "aromatic-file-grep-output-modes";
    fs::write(
        env.workspace().join("alpha.txt"),
        "hit one\nmiss\nhit two\nhit three\n",
    )
    .unwrap();
    fs::write(env.workspace().join("beta.txt"), "miss\nhit only\n").unwrap();
    fs::write(env.workspace().join("gamma.txt"), "no match here\n").unwrap();
    start(&env, instance);

    let files_only = call(
        &env,
        instance,
        "1",
        "ctx-a",
        "file_grep",
        json!({
            "pattern": "hit",
            "paths": ["./"],
            "outputMode": "files"
        }),
    );
    assert_eq!(files_only["type"], "reply", "{files_only}");
    assert_eq!(files_only["message"]["outputMode"], "files", "{files_only}");
    let mut file_entries = files_only["message"]["files"].as_array().unwrap().clone();
    file_entries.sort_by(|a, b| a["path"].as_str().cmp(&b["path"].as_str()));
    assert_eq!(file_entries.len(), 2, "{files_only}");
    assert_eq!(file_entries[0]["path"], "./alpha.txt");
    assert!(file_entries[0].get("content").is_none(), "{files_only}");
    assert!(file_entries[0].get("matchCount").is_none(), "{files_only}");
    assert_eq!(file_entries[1]["path"], "./beta.txt");
    assert!(file_entries[1].get("content").is_none(), "{files_only}");

    let counts = call(
        &env,
        instance,
        "2",
        "ctx-a",
        "file_grep",
        json!({
            "pattern": "hit",
            "paths": ["./"],
            "outputMode": "count"
        }),
    );
    assert_eq!(counts["type"], "reply", "{counts}");
    assert_eq!(counts["message"]["outputMode"], "count", "{counts}");
    let mut count_entries = counts["message"]["files"].as_array().unwrap().clone();
    count_entries.sort_by(|a, b| a["path"].as_str().cmp(&b["path"].as_str()));
    assert_eq!(count_entries.len(), 2, "{counts}");
    assert_eq!(count_entries[0]["path"], "./alpha.txt");
    assert_eq!(count_entries[0]["matchCount"], 3);
    assert!(count_entries[0].get("content").is_none(), "{counts}");
    assert_eq!(count_entries[1]["path"], "./beta.txt");
    assert_eq!(count_entries[1]["matchCount"], 1);

    let limited = call(
        &env,
        instance,
        "3",
        "ctx-a",
        "file_grep",
        json!({
            "pattern": "hit",
            "paths": ["./alpha.txt"],
            "context": 0,
            "maxMatchesPerFile": 1
        }),
    );
    assert_eq!(limited["type"], "reply", "{limited}");
    assert!(limited["message"].get("outputMode").is_none(), "{limited}");
    assert_eq!(limited["message"]["files"][0]["content"], "*1:hit one");
    assert_eq!(limited["message"]["files"][0]["truncated"], true);
    assert_eq!(limited["message"]["files"][0]["nextLine"], 3);

    for (id, bad_limit) in [("4", 0), ("5", 501)] {
        let rejected = call(
            &env,
            instance,
            id,
            "ctx-a",
            "file_grep",
            json!({
                "pattern": "hit",
                "paths": ["./alpha.txt"],
                "maxMatchesPerFile": bad_limit
            }),
        );
        assert_eq!(rejected["type"], "error", "{rejected}");
        assert_eq!(
            rejected["error"]["code"], "tool.invalidArguments",
            "{rejected}"
        );
    }

    let cursor_combo = call(
        &env,
        instance,
        "6",
        "ctx-a",
        "file_grep",
        json!({
            "cursor": "dummy-cursor",
            "outputMode": "files"
        }),
    );
    assert_eq!(cursor_combo["type"], "error", "{cursor_combo}");
    assert_eq!(
        cursor_combo["error"]["code"], "tool.invalidArguments",
        "{cursor_combo}"
    );

    env.json_command(&["stop", "--instance", instance]);
}
