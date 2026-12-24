mod support;

use std::cell::Cell;
use std::fs;
use std::path::PathBuf;

use serde_json::{Value, json};
use support::TestEnv;

struct Fx {
    env: TestEnv,
    instance: &'static str,
    next_id: Cell<u64>,
    started: Cell<bool>,
    stopped: Cell<bool>,
}

impl Fx {
    fn new(instance: &'static str) -> Self {
        Self {
            env: TestEnv::new(),
            instance,
            next_id: Cell::new(0),
            started: Cell::new(false),
            stopped: Cell::new(false),
        }
    }

    fn started(instance: &'static str, files: &[(&str, &str)]) -> Self {
        let fx = Self::new(instance);
        for (rel, content) in files {
            fx.write(rel, content);
        }
        fx.start();
        fx
    }

    fn start(&self) {
        self.env.start(self.instance);
        self.started.set(true);
    }

    fn stop(&self) {
        if self.started.get() && !self.stopped.replace(true) {
            self.env.stop(self.instance);
        }
    }

    fn path(&self, rel: &str) -> PathBuf {
        self.env.workspace().join(rel)
    }

    fn write(&self, rel: &str, content: impl AsRef<[u8]>) -> PathBuf {
        self.env.write(rel, content)
    }

    fn text(&self, rel: &str) -> String {
        self.env.read_str(rel)
    }

    fn bytes(&self, rel: &str) -> Vec<u8> {
        fs::read(self.path(rel)).unwrap()
    }

    fn exists(&self, rel: &str) -> bool {
        self.path(rel).exists()
    }

    fn next_id(&self) -> String {
        let n = self.next_id.get() + 1;
        self.next_id.set(n);
        n.to_string()
    }

    fn call(&self, ctx: &str, method: &str, input: Value) -> Value {
        self.env
            .tool(self.instance, &self.next_id(), ctx, method, input)
    }

    fn ok(&self, ctx: &str, method: &str, input: Value) -> Value {
        self.env
            .tool_ok(self.instance, &self.next_id(), ctx, method, input)
    }

    fn err(&self, ctx: &str, method: &str, input: Value, code: &str) {
        let err = self
            .env
            .tool_err(self.instance, &self.next_id(), ctx, method, input);
        assert_eq!(err["code"], code, "{err}");
    }

    fn read(&self, ctx: &str, files: Value) -> Value {
        self.ok(ctx, "file_read", json!({ "files": files }))["files"].clone()
    }

    fn read1(&self, ctx: &str, file: Value) -> Value {
        self.read(ctx, json!([file]))[0].clone()
    }

    fn read_raw(&self, ctx: &str, path: &str, selector: &str) -> Value {
        self.read1(ctx, json!({ "path": path, "selector": selector }))
    }

    fn read_content(&self, ctx: &str, path: &str) -> Value {
        self.read1(ctx, json!({ "path": path, "view": "content" }))
    }

    fn edit(&self, ctx: &str, changes: &str) -> Value {
        self.ok(ctx, "file_edit", json!({ "changes": changes }))
    }

    fn edit_applied(&self, ctx: &str, changes: &str) -> Value {
        let msg = self.edit(ctx, changes);
        let ops = msg["operations"].as_array().unwrap();
        assert!(ops.iter().all(|op| op["status"] == "applied"), "{msg}");
        msg
    }

    fn edit_op_failed(&self, ctx: &str, changes: &str, idx: usize, code: &str) -> Value {
        let msg = self.edit(ctx, changes);
        assert_eq!(msg["operations"][idx]["status"], "failed", "{msg}");
        assert_eq!(msg["operations"][idx]["error"]["code"], code, "{msg}");
        msg
    }

    fn edit_err(&self, ctx: &str, changes: &str, code: &str) {
        self.err(ctx, "file_edit", json!({ "changes": changes }), code);
    }

    fn glob(&self, ctx: &str, input: Value) -> Value {
        self.ok(ctx, "file_glob", input)
    }

    fn grep(&self, ctx: &str, input: Value) -> Value {
        self.ok(ctx, "file_grep", input)
    }

    fn drain_glob(&self, ctx: &str, mut next: Option<String>, paths: &mut Vec<String>) {
        while let Some(cursor) = next {
            let page = self.glob(ctx, json!({ "cursor": cursor }));
            let entries = page["entries"].as_array().unwrap();
            assert!(!entries.is_empty(), "{page}");
            paths.extend(entry_paths(&page));
            next = page["nextCursor"].as_str().map(str::to_string);
        }
    }
}

impl Drop for Fx {
    fn drop(&mut self) {
        self.stop();
    }
}

fn assert_absent(val: &Value, keys: &[&str]) {
    for key in keys {
        assert!(val.get(key).is_none(), "expected `{key}` absent in {val}");
    }
}

fn entry_paths(msg: &Value) -> Vec<String> {
    msg["entries"]
        .as_array()
        .unwrap()
        .iter()
        .map(|entry| entry["path"].as_str().unwrap().to_string())
        .collect()
}

#[test]
fn file_edit_generated_coverage_does_not_expand_another_contexts_partial_read() {
    let fx = Fx::started(
        "file-context-coverage-isolation",
        &[("document.txt", "one\ntwo\nthree\n")],
    );
    for (ctx, sel) in [("ctx-a", "1-3:raw"), ("ctx-b", "1-1:raw")] {
        assert_absent(&fx.read_raw(ctx, "./document.txt", sel), &["error"]);
    }
    fx.edit_applied(
        "ctx-a",
        "*** Begin Edit\n*** Patch File: ./document.txt\n@@\n-two\n+second\n*** End Edit",
    );
    fx.edit_op_failed("ctx-b", "*** Begin Patch\n*** Update File: ./document.txt\n@@\n+third\n*** End of File\n*** End Patch", 0, "file.unreadRange");
    assert_eq!(fx.text("document.txt"), "one\nsecond\nthree\n");
    fx.edit_op_failed(
        "ctx-b",
        "*** Begin Edit\n*** Patch File: ./document.txt\n@@\n-one\n+first\n*** End Edit",
        0,
        "file.revisionMismatch",
    );
    fx.read_raw("ctx-b", "./document.txt", "1-1:raw");
    fx.edit_applied(
        "ctx-b",
        "*** Begin Edit\n*** Patch File: ./document.txt\n@@\n-one\n+first\n*** End Edit",
    );
    assert_eq!(fx.text("document.txt"), "first\nsecond\nthree\n");
}

#[test]
fn file_edit_conflicting_context_recovers_only_after_reading_the_new_revision() {
    let fx = Fx::started(
        "file-context-conflict-recovery",
        &[("document.txt", "one\ntwo\nthree\n")],
    );
    for ctx in ["ctx-a", "ctx-b"] {
        assert_eq!(
            fx.read_content(ctx, "./document.txt")["content"],
            "1:one\n2:two\n3:three"
        );
    }
    fx.edit_applied("ctx-a", "*** Begin Edit\n*** Patch File: ./document.txt\n@@\n one\n-two\n+second\n three\n*** End Edit");
    for _ in 0..2 {
        fx.edit_op_failed("ctx-b", "*** Begin Edit\n*** Patch File: ./document.txt\n@@\n one\n-two\n+other\n three\n*** End Edit", 0, "file.revisionMismatch");
        assert_eq!(fx.text("document.txt"), "one\nsecond\nthree\n");
    }
    assert_eq!(
        fx.read_content("ctx-b", "./document.txt")["content"],
        "1:one\n2:second\n3:three"
    );
    fx.edit_applied("ctx-b", "*** Begin Edit\n*** Patch File: ./document.txt\n@@\n one\n-second\n+other\n three\n*** End Edit");
    assert_eq!(fx.text("document.txt"), "one\nother\nthree\n");
}

#[test]
fn file_read_auto_returns_content_for_small_files_without_snapshot_tokens() {
    let fx = Fx::started(
        "aromatic-file-read-small",
        &[("small.rs", "fn main() {\n    println!(\"hello\");\n}\n")],
    );
    let entry = fx.read1("ctx-a", json!({ "path": "./small.rs" }));
    assert_eq!(entry["path"], "./small.rs");
    assert_eq!(entry["view"], "content");
    assert!(entry["content"].as_str().unwrap().starts_with("1:fn main"));
    assert_absent(
        &entry,
        &[
            "returnedRanges",
            "totalLines",
            "totalBytes",
            "truncated",
            "snapshotId",
            "snapshotTag",
            "revision",
        ],
    );
}

#[test]
fn file_read_batch_reads_multiple_files_and_keeps_paths_in_results() {
    let fx = Fx::started(
        "aromatic-file-read-batch",
        &[("first.txt", "first\n"), ("second.txt", "second\n")],
    );
    let files = fx.read(
        "ctx-a",
        json!([
            { "path": "./first.txt", "view": "content", "selector": "1-1:raw" },
            { "path": "./second.txt" }
        ]),
    );
    assert_eq!(files.as_array().unwrap().len(), 2);
    assert_eq!(
        (&files[0]["path"], &files[0]["content"]),
        (&json!("./first.txt"), &json!("1:first"))
    );
    assert_eq!(
        (&files[1]["path"], &files[1]["content"]),
        (&json!("./second.txt"), &json!("1:second"))
    );
}

#[test]
fn file_read_rejects_the_removed_single_object_wire() {
    let fx = Fx::started(
        "aromatic-file-read-legacy-wire",
        &[("legacy.txt", "legacy\n")],
    );
    fx.err(
        "ctx-a",
        "file_read",
        json!({ "path": "./legacy.txt", "view": "content", "selector": "1-1:raw" }),
        "tool.invalidArguments",
    );
}

#[test]
fn file_read_batch_establishes_edit_coverage_for_every_returned_file() {
    let fx = Fx::started(
        "aromatic-file-read-batch-snapshots",
        &[("first.txt", "old first\n"), ("second.txt", "old second\n")],
    );
    fx.read(
        "ctx-a",
        json!([{ "path": "./first.txt" }, { "path": "./second.txt" }]),
    );
    fx.edit_applied("ctx-a", "*** Begin Edit\n*** Rewrite File: ./first.txt\nnew first\n*** Rewrite File: ./second.txt\nnew second\n*** End Edit");
    assert_eq!(fx.text("first.txt"), "new first\n");
    assert_eq!(fx.text("second.txt"), "new second\n");
}

#[test]
fn file_read_outline_reports_symbol_ranges_and_hierarchy() {
    let mut source = String::from(
        "pub struct Demo;\n\nimpl Demo {\n    pub fn first() {}\n    pub fn second() {}\n}\n",
    );
    for i in 0..400 {
        source.push_str(&format!("fn filler_{i}() {{}}\n"));
    }
    let fx = Fx::started("aromatic-file-read-outline", &[("large.rs", &source)]);
    let entry = fx.read1("ctx-a", json!({ "path": "./large.rs" }));
    assert_eq!(entry["view"], "outline");
    let content = entry["content"].as_str().unwrap();
    for expected in ["1-1 struct Demo", "3-6 impl Demo", "  4-4 fn first"] {
        assert!(content.contains(expected), "{content}");
    }
    assert_absent(&entry, &["parseStatus", "nextSelector"]);
}

#[test]
fn file_edit_uses_context_scoped_implicit_snapshots() {
    let fx = Fx::started(
        "aromatic-file-context-snapshot",
        &[("document.txt", "one\ntwo\n")],
    );
    fx.read_content("ctx-a", "./document.txt");
    fx.edit_err(
        "ctx-b",
        "*** Begin Edit\n*** Rewrite File: ./document.txt\none\nchanged\n*** End Edit",
        "file.snapshotRequired",
    );
    fx.edit(
        "ctx-a",
        "*** Begin Edit\n*** Patch File: ./document.txt\n@@\n one\n-two\n+changed\n*** End Edit",
    );
    assert_eq!(fx.text("document.txt"), "one\nchanged\n");
}

#[test]
fn file_edit_successful_patch_carries_generated_coverage_across_calls() {
    let fx = Fx::started(
        "aromatic-file-edit-patch-knowledge",
        &[("document.txt", "one\ntwo\nthree\n")],
    );
    fx.read_raw("ctx-a", "document.txt", "2-2:raw");
    fx.edit_applied(
        "ctx-a",
        "*** Begin Edit\n*** Patch File: document.txt\n@@\n-two\n+second\n+inserted\n*** End Edit",
    );
    fx.edit_applied(
        "ctx-a",
        "*** Begin Edit\n*** Patch File: document.txt\n@@\n-inserted\n+replacement\n*** End Edit",
    );
    assert_eq!(fx.text("document.txt"), "one\nsecond\nreplacement\nthree\n");
}

#[test]
fn file_edit_failed_patch_neither_expands_nor_discards_coverage() {
    let fx = Fx::started(
        "aromatic-file-edit-failed-knowledge",
        &[("document.txt", "one\ntwo\nthree\n")],
    );
    fx.read_raw("ctx-a", "document.txt", "1-1:raw");
    for _ in 0..2 {
        fx.edit_op_failed("ctx-a", "*** Begin Patch\n*** Update File: document.txt\n@@\n+fourth\n*** End of File\n*** End Patch", 0, "file.unreadRange");
    }
    fx.edit_applied(
        "ctx-a",
        "*** Begin Edit\n*** Patch File: document.txt\n@@\n-one\n+first\n*** End Edit",
    );
}

#[test]
fn file_edit_write_and_move_carry_knowledge_across_calls() {
    let fx = Fx::started(
        "aromatic-file-edit-write-move-knowledge",
        &[("source.txt", "move me\n")],
    );
    fx.edit(
        "ctx-a",
        "*** Begin Edit\n*** Write File: created.txt\ncreated\n*** End Edit",
    );
    fx.edit_applied(
        "ctx-a",
        "*** Begin Edit\n*** Patch File: created.txt\n@@\n-created\n+updated\n*** End Edit",
    );
    fx.read_raw("ctx-a", "source.txt", "1-1:raw");
    fx.edit(
        "ctx-a",
        "*** Begin Edit\n*** Move File: source.txt\n*** To: moved.txt\n*** End Edit",
    );
    fx.edit_applied(
        "ctx-a",
        "*** Begin Edit\n*** Patch File: moved.txt\n@@\n-move me\n+moved knowledge\n*** End Edit",
    );
}

#[test]
fn file_edit_rewrite_carries_generated_knowledge_across_calls() {
    let fx = Fx::started(
        "aromatic-file-edit-rewrite-knowledge",
        &[("document.txt", "old\n")],
    );
    fx.read_content("ctx-a", "document.txt");
    fx.edit_applied(
        "ctx-a",
        "*** Begin Edit\n*** Rewrite File: document.txt\nfirst\nsecond\n*** End Edit",
    );
    fx.edit_applied(
        "ctx-a",
        "*** Begin Edit\n*** Patch File: document.txt\n@@\n-second\n+changed\n*** End Edit",
    );
}

#[test]
fn file_edit_delete_clears_knowledge_for_a_recreated_path() {
    let fx = Fx::started(
        "aromatic-file-edit-delete-knowledge",
        &[("document.txt", "old\n")],
    );
    fx.read_raw("ctx-a", "document.txt", "1-1:raw");
    fx.edit(
        "ctx-a",
        "*** Begin Edit\n*** Delete File: document.txt\n*** End Edit",
    );
    fx.write("document.txt", "replacement\n");
    fx.edit_err(
        "ctx-a",
        "*** Begin Edit\n*** Rewrite File: document.txt\nchanged\n*** End Edit",
        "file.snapshotRequired",
    );
}

#[test]
fn file_read_outline_establishes_only_rendered_signature_coverage() {
    let fx = Fx::started(
        "aromatic-file-outline-coverage",
        &[(
            "sample.rs",
            "struct Demo;\n\nfn helper() {\n    println!(\"body\");\n}\n",
        )],
    );
    fx.read1("ctx-a", json!({ "path": "sample.rs", "view": "outline" }));
    fx.edit_applied("ctx-a", "*** Begin Edit\n*** Patch File: sample.rs\n@@\n-struct Demo;\n+struct Renamed;\n*** End Edit");
    fx.edit_op_failed("ctx-a", "*** Begin Patch\n*** Update File: sample.rs\n@@\n+// footer\n*** End of File\n*** End Patch", 0, "file.unreadRange");
}

#[test]
fn file_grep_establishes_edit_coverage() {
    let fx = Fx::started(
        "aromatic-file-search-snapshot",
        &[("document.txt", "before\nneedle\nafter\n")],
    );
    let searched = fx.grep(
        "ctx-a",
        json!({ "paths": ["./document.txt"], "pattern": "needle", "syntax": "literal" }),
    );
    assert_absent(&searched["files"][0], &["snapshotId"]);
    fx.edit("ctx-a", "*** Begin Edit\n*** Patch File: ./document.txt\n@@\n before\n-needle\n+changed\n after\n*** End Edit");
}

#[test]
fn file_grep_snapshots_only_files_returned_in_the_current_page() {
    let fx = Fx::new("aromatic-file-search-page");
    let paths: Vec<_> = (1..=21)
        .map(|i| {
            let name = format!("result-{i:02}.txt");
            fx.write(&name, "needle\n");
            format!("./{name}")
        })
        .collect();
    fx.start();

    let searched = fx.grep(
        "ctx-a",
        json!({ "paths": paths, "pattern": "needle", "syntax": "literal" }),
    );
    assert_eq!(searched["files"].as_array().unwrap().len(), 20);
    let cursor = searched["nextCursor"].as_str().unwrap().to_string();

    fx.edit(
        "ctx-a",
        "*** Begin Edit\n*** Rewrite File: ./result-01.txt\nreturned needle\n*** End Edit",
    );
    fx.edit_err(
        "ctx-a",
        "*** Begin Edit\n*** Rewrite File: ./result-21.txt\nhidden\n*** End Edit",
        "file.snapshotRequired",
    );
    assert_eq!(fx.text("result-21.txt"), "needle\n");
    fx.write("result-21.txt", "updated needle\n");

    let second_page = fx.grep("ctx-a", json!({ "cursor": cursor }));
    assert_eq!(second_page["files"].as_array().unwrap().len(), 1);
    assert_eq!(second_page["files"][0]["path"], "./result-21.txt");
    assert!(
        second_page["files"][0]["content"]
            .as_str()
            .is_some_and(|c| c.contains("updated needle")),
        "pending lookahead must be refreshed when the next page is consumed: {second_page}"
    );
    fx.edit(
        "ctx-a",
        "*** Begin Edit\n*** Rewrite File: ./result-21.txt\nvisible\n*** End Edit",
    );
}

#[test]
fn file_edit_static_preflight_prevents_partial_changes() {
    let fx = Fx::started("aromatic-file-preflight-v2", &[("existing.txt", "old\n")]);
    fx.edit_err("ctx-a", "*** Begin Edit\n*** Write File: ./created.txt\ncreated\n*** Rewrite File: ./existing.txt\nupdated\n*** End Edit", "file.snapshotRequired");
    assert!(!fx.exists("created.txt"));
    assert_eq!(fx.text("existing.txt"), "old\n");
}

#[cfg(any(target_os = "linux", target_os = "macos"))]
#[test]
fn file_edit_keeps_applied_operations_and_stops_after_runtime_failure() {
    let fx = Fx::started("aromatic-file-partial-v2", &[]);
    #[cfg(target_os = "linux")]
    let unavailable = format!("/proc/portable-devshell-test-{}", std::process::id());
    #[cfg(target_os = "macos")]
    let unavailable = format!("/System/portable-devshell-test-{}", std::process::id());
    let changes = format!(
        "*** Begin Edit\n*** Write File: ./created.txt\ncreated\n*** Move File: ./created.txt\n*** To: {unavailable}\n*** Write File: ./never.txt\nnever\n*** End Edit"
    );

    let msg = fx.edit("ctx-a", &changes);
    assert_absent(&msg, &["complete"]);
    assert_eq!(msg["operations"][0]["status"], "applied");
    assert_eq!(msg["operations"][1]["status"], "failed");
    assert_eq!(msg["operations"][2]["status"], "notExecuted");
    assert_eq!(fx.text("created.txt"), "created\n");
    assert!(!fx.exists("never.txt"));
}

#[test]
fn file_edit_applies_all_five_operations_in_order() {
    let fx = Fx::started(
        "aromatic-file-all-actions",
        &[
            ("patch.txt", "one\ntwo\n"),
            ("rewrite.txt", "old generated\n"),
            ("move.txt", "move me\n"),
            ("delete.txt", "delete me\n"),
        ],
    );
    for path in ["patch.txt", "rewrite.txt", "move.txt", "delete.txt"] {
        fx.read_content("ctx-a", &format!("./{path}"));
    }
    let msg = fx.edit_applied(
        "ctx-a",
        concat!(
            "*** Begin Edit\n*** Write File: ./new.txt\nnew file\n",
            "*** Patch File: ./patch.txt\n@@\n one\n-two\n+second\n",
            "*** Rewrite File: ./rewrite.txt\nnew generated\n",
            "*** Move File: ./move.txt\n*** To: ./moved.txt\n",
            "*** Delete File: ./delete.txt\n*** End Edit"
        ),
    );
    assert_absent(&msg, &["complete"]);
    let ops = msg["operations"].as_array().unwrap();
    assert_eq!(ops.len(), 5);
    assert!(ops.iter().all(|op| op.get("diff").is_none()));
    for (rel, expected) in [
        ("new.txt", "new file\n"),
        ("patch.txt", "one\nsecond\n"),
        ("rewrite.txt", "new generated\n"),
        ("moved.txt", "move me\n"),
    ] {
        assert_eq!(fx.text(rel), expected);
    }
    assert!(!fx.exists("move.txt") && !fx.exists("delete.txt"));
}

#[test]
fn file_edit_creates_missing_parent_directories_for_write_add_and_move() {
    let fx = Fx::started(
        "aromatic-file-create-parents",
        &[("move-source.txt", "move me\n")],
    );
    fx.read_raw("ctx-a", "move-source.txt", "1-1:raw");
    fx.edit_applied(
        "ctx-a",
        concat!(
            "*** Begin Edit\n*** Write File: generated/deep/new.txt\nnew file\n",
            "*** Add File: generated/add/deep/added.txt\n+added file\n",
            "*** Move File: move-source.txt\n*** To: archive/deep/moved.txt\n*** End Edit"
        ),
    );
    assert_eq!(fx.text("generated/deep/new.txt"), "new file\n");
    assert_eq!(fx.text("generated/add/deep/added.txt"), "added file\n");
    assert_eq!(fx.text("archive/deep/moved.txt"), "move me\n");
    assert!(!fx.exists("move-source.txt"));
}

#[cfg(unix)]
#[test]
fn file_edit_parent_creation_does_not_follow_workspace_symlinks() {
    use std::os::unix::fs::symlink;
    let fx = Fx::new("aromatic-file-create-parent-symlink");
    let outside = tempfile::tempdir().unwrap();
    symlink(outside.path(), fx.path("escape")).unwrap();
    fx.start();
    let edited = fx.call("ctx-a", "file_edit", json!({ "changes": "*** Begin Edit\n*** Write File: escape/deep/new.txt\noutside\n*** End Edit" }));
    assert_eq!(edited["type"], "error", "{edited}");
    assert!(!outside.path().join("deep").exists());
}

#[test]
fn file_edit_allows_self_anchored_patch_without_prior_read_and_guards_conflicts() {
    let fx = Fx::started(
        "aromatic-file-tiered-guard",
        &[("document.txt", "one\ntwo\nthree\nfour\n")],
    );
    // 1. Unread file: unanchored boundary insert, Rewrite, and Delete still require prior read.
    for changes in [
        "*** Begin Patch\n*** Update File: ./document.txt\n@@\n+header\n*** Beginning of File\n*** End Patch",
        "*** Begin Edit\n*** Rewrite File: ./document.txt\nrewritten\n*** End Edit",
        "*** Begin Edit\n*** Delete File: ./document.txt\n*** End Edit",
    ] {
        fx.edit_err("ctx-unread", changes, "file.snapshotRequired");
    }
    // 2. Unread file: self-anchored context Patch succeeds directly and establishes a snapshot.
    fx.edit_applied(
        "ctx-unread",
        "*** Begin Patch\n*** Update File: ./document.txt\n@@\n two\n-three\n+third\n*** End Patch",
    );
    assert_eq!(fx.text("document.txt"), "one\ntwo\nthird\nfour\n");

    // 3. Subsequent concurrent external edit on the same line is caught via the recorded snapshot.
    fx.write("document.txt", "one\ntwo\nexternal\nfour\n");
    fx.edit_op_failed(
        "ctx-unread",
        "*** Begin Patch\n*** Update File: ./document.txt\n@@\n-third\n+stale\n*** End Patch",
        0,
        "file.revisionMismatch",
    );
    assert_eq!(fx.text("document.txt"), "one\ntwo\nexternal\nfour\n");

    // 4. Partial read: anchored patch on another line works, while unanchored EOF insert still requires coverage.
    fx.read1(
        "ctx-partial",
        json!({ "path": "./document.txt", "view": "content", "selector": "1-1:raw" }),
    );
    fx.edit_op_failed("ctx-partial", "*** Begin Patch\n*** Update File: ./document.txt\n@@\n+tail\n*** End of File\n*** End Patch", 0, "file.unreadRange");
    fx.edit_applied(
        "ctx-partial",
        "*** Begin Patch\n*** Update File: ./document.txt\n@@\n-external\n+updated\n*** End Patch",
    );
    assert_eq!(fx.text("document.txt"), "one\ntwo\nupdated\nfour\n");
}

#[test]
fn file_edit_requires_prior_read_for_oversized_unread_patch() {
    let content = format!(
        "header-marker\n{}",
        "padding-line-content\n".repeat(220_000)
    );
    assert!(content.len() > 4 * 1024 * 1024);
    let fx = Fx::started(
        "aromatic-file-oversized-unread-patch",
        &[("large.txt", &content)],
    );
    let patch = "*** Begin Patch\n*** Update File: ./large.txt\n@@\n-header-marker\n+updated-marker\n*** End Patch";
    fx.edit_err("ctx-oversized", patch, "file.snapshotRequired");
    fx.read_raw("ctx-oversized", "./large.txt", "1-2:raw");
    fx.edit_applied("ctx-oversized", patch);
    assert!(fx.text("large.txt").starts_with("updated-marker\n"));
}

#[test]
fn file_glob_and_file_grep_ignore_empty_cursor() {
    let fx = Fx::started(
        "aromatic-file-empty-cursor",
        &[("document.txt", "hello world\n")],
    );
    assert_eq!(
        fx.glob(
            "ctx-empty-cursor",
            json!({ "patterns": ["*.txt"], "cursor": "" })
        )["entries"][0]["path"],
        "./document.txt"
    );
    assert_eq!(
        fx.grep(
            "ctx-empty-cursor",
            json!({ "pattern": "hello", "cursor": "" })
        )["files"][0]["path"],
        "./document.txt"
    );
}

#[test]
fn file_edit_three_way_merges_non_conflicting_external_changes() {
    let fx = Fx::started(
        "aromatic-file-three-way-v2",
        &[("document.txt", "one\ntwo\nthree\n")],
    );
    fx.read_content("ctx-a", "./document.txt");
    fx.write("document.txt", "external\none\ntwo\nthree\n");
    let msg = fx.edit_applied("ctx-a", "*** Begin Edit\n*** Patch File: ./document.txt\n@@\n one\n-two\n+second\n three\n*** End Edit");
    assert_absent(&msg["operations"][0], &["merged"]);
    assert_eq!(fx.text("document.txt"), "external\none\nsecond\nthree\n");
}

#[test]
fn closing_transport_session_does_not_release_context_snapshots() {
    let fx = Fx::started(
        "aromatic-context-session-close",
        &[("document.txt", "old\n")],
    );
    fx.read1("ctx-a", json!({ "path": "./document.txt" }));
    let closed = fx.env.rpc_req(
        fx.instance,
        "tool",
        "2",
        "tool.session.close",
        json!({ "sessionId": "ctx-a" }),
    );
    assert_eq!(closed["type"], "reply", "{closed}");
    fx.edit(
        "ctx-a",
        "*** Begin Edit\n*** Rewrite File: ./document.txt\nnew\n*** End Edit",
    );
    assert_eq!(fx.text("document.txt"), "new\n");
}

#[test]
fn file_edit_keeps_a_call_local_snapshot_chain_for_dependent_operations() {
    let fx = Fx::started("aromatic-file-local-chain", &[]);
    let msg = fx.edit(
        "ctx-a",
        concat!(
            "*** Begin Edit\n*** Write File: ./first.txt\none\n",
            "*** Patch File: ./first.txt\n@@\n-one\n+two\n",
            "*** Move File: ./first.txt\n*** To: ./second.txt\n",
            "*** Patch File: ./second.txt\n@@\n-two\n+three\n*** End Edit"
        ),
    );
    assert_absent(&msg, &["complete"]);
    assert!(!fx.exists("first.txt"));
    assert_eq!(fx.text("second.txt"), "three\n");
}

#[test]
fn file_edit_returns_diff_only_when_requested() {
    let fx = Fx::started("aromatic-file-edit-detail", &[]);
    let summary = fx.edit(
        "ctx-a",
        "*** Begin Edit\n*** Write File: ./summary.txt\nsummary\n*** End Edit",
    );
    assert_absent(&summary["operations"][0], &["diff", "truncated"]);
    let detailed = fx.ok(
        "ctx-a",
        "file_edit",
        json!({
            "changes": "*** Begin Edit\n*** Write File: ./detailed.txt\ndetailed\n*** End Edit",
            "resultDetail": "diff"
        }),
    );
    assert!(detailed["operations"][0]["diff"].is_string());
    assert_absent(&detailed["operations"][0], &["truncated"]);
}

#[test]
fn file_read_metadata_returns_complete_metadata_without_content() {
    let fx = Fx::started("aromatic-file-read-metadata", &[("document.txt", "data\n")]);
    let entry = fx.read1(
        "ctx-a",
        json!({ "path": "./document.txt", "view": "metadata" }),
    );
    assert_eq!(
        (&entry["path"], &entry["view"]),
        (&json!("./document.txt"), &json!("metadata"))
    );
    assert_absent(&entry, &["content"]);
    let meta = &entry["metadata"];
    assert_eq!(
        (&meta["exists"], &meta["type"], &meta["sizeBytes"]),
        (&json!(true), &json!("file"), &json!(5))
    );
    assert!(meta["modifiedAtMs"].is_number());
    #[cfg(unix)]
    assert!(meta["mode"].is_number());
}

#[test]
fn file_tools_reject_non_canonical_workspace_paths() {
    let fx = Fx::started("aromatic-file-path-v2", &[("document.txt", "document\n")]);
    fx.err(
        "ctx-a",
        "file_read",
        json!({ "files": [{ "path": "././document.txt" }] }),
        "file.invalidPath",
    );
}

#[test]
fn file_tools_omit_absent_pagination_fields() {
    let fx = Fx::started(
        "aromatic-file-optional-output-v2",
        &[("document.txt", "needle\n")],
    );
    assert_absent(
        &fx.read_raw("ctx-a", "./document.txt", "1-1:raw"),
        &["nextSelector", "truncated"],
    );
    assert_absent(
        &fx.glob("ctx-a", json!({ "patterns": ["./document.txt"] })),
        &["nextCursor", "content"],
    );
    let searched = fx.grep(
        "ctx-a",
        json!({ "paths": ["./document.txt"], "pattern": "needle", "syntax": "literal" }),
    );
    assert_absent(&searched, &["nextCursor"]);
    assert_absent(&searched["files"][0], &["matchCount"]);
}

#[test]
fn file_glob_treats_missing_roots_and_exact_paths_as_empty_results() {
    let fx = Fx::started(
        "aromatic-file-find-missing-glob-root",
        &[(".pi/prompts/release.md", "release\n")],
    );
    let found = fx.glob(
        "ctx-a",
        json!({ "patterns": ["./.pi/skills/**/SKILL.md", "./.pi/prompts/*.md"], "type": "file" }),
    );
    assert_eq!(
        found["entries"],
        json!([{ "path": "./.pi/prompts/release.md", "type": "file" }])
    );
    assert_eq!(
        fx.glob("ctx-a", json!({ "patterns": ["./.pi/skills/SKILL.md"] }))["entries"],
        json!([])
    );
}

#[test]
fn file_glob_max_depth_limits_directory_traversal() {
    let fx = Fx::new("aromatic-file-glob-shallow-directory");
    fs::create_dir_all(fx.path("var/agent-work/alpha/deep")).unwrap();
    fs::create_dir_all(fx.path("var/agent-work/beta")).unwrap();
    fx.write("var/agent-work/alpha/chat.md", "subject");
    fx.write("var/agent-work/alpha/deep/chat.md", "nested");
    fx.start();

    let shallow = fx.glob("ctx-a", json!({ "patterns": ["var/agent-work/**"], "type": "directory", "gitignore": false, "maxDepth": 1 }));
    assert_eq!(
        shallow["entries"],
        json!([
            { "path": "./var/agent-work/alpha", "type": "directory" },
            { "path": "./var/agent-work/beta", "type": "directory" }
        ])
    );
    let outboxes = fx.glob("ctx-a", json!({ "patterns": ["var/agent-work/**"], "type": "file", "gitignore": false, "maxDepth": 2 }));
    assert_eq!(
        outboxes["entries"],
        json!([{ "path": "./var/agent-work/alpha/chat.md", "type": "file" }])
    );
    let unlimited = fx.glob(
        "ctx-a",
        json!({ "patterns": ["var/agent-work/**"], "type": "file", "gitignore": false }),
    );
    assert_eq!(unlimited["entries"].as_array().unwrap().len(), 2);
}

#[test]
fn file_glob_respects_gitignore_and_can_explicitly_include_ignored_files() {
    let fx = Fx::started(
        "aromatic-file-find-ignore-v2",
        &[
            (".gitignore", "ignored.txt\n"),
            ("ignored.txt", "ignored\n"),
            ("visible.txt", "visible\n"),
        ],
    );
    let default_paths = entry_paths(&fx.glob("ctx-a", json!({ "patterns": ["./"] })));
    assert!(default_paths.iter().any(|p| p == "./visible.txt"));
    assert!(!default_paths.iter().any(|p| p == "./ignored.txt"));
    let inclusive_paths =
        entry_paths(&fx.glob("ctx-a", json!({ "patterns": ["./"], "gitignore": false })));
    assert!(inclusive_paths.iter().any(|p| p == "./ignored.txt"));
}

#[test]
fn file_search_stops_at_a_nested_git_worktree_root() {
    let fx = Fx::new("file-search-nested-git-root");
    fs::create_dir(fx.path(".git")).unwrap();
    for (rel, content) in [
        (".gitignore", "*.txt\n"),
        ("nested/.git", "gitdir: ../.git/worktrees/nested\n"),
        ("nested/.gitignore", "local.txt\n"),
        ("nested/local.txt", "needle\n"),
        ("nested/keep.txt", "needle\n"),
    ] {
        fx.write(rel, content);
    }
    fx.start();

    let glob = fx.glob(
        "ctx-a",
        json!({ "patterns": ["./nested/*.txt"], "type": "file" }),
    );
    assert_eq!(
        glob["entries"],
        json!([{ "path": "./nested/keep.txt", "type": "file" }]),
        "{glob}"
    );
    let grep = fx.grep(
        "ctx-a",
        json!({ "paths": ["./nested/*.txt"], "pattern": "needle", "syntax": "literal" }),
    );
    let files = grep["files"].as_array().unwrap();
    assert_eq!(files.len(), 1, "{grep}");
    assert_eq!(files[0]["path"], "./nested/keep.txt");
}

#[cfg(unix)]
#[test]
fn file_read_metadata_reports_missing_entries_and_dangling_symlinks_in_one_batch() {
    use std::os::unix::fs::symlink;
    let fx = Fx::new("aromatic-file-read-metadata-batch");
    symlink("missing-target", fx.path("dangling-link")).unwrap();
    fx.start();

    let files = fx.read(
        "ctx-a",
        json!([
            { "path": "./missing.txt", "view": "metadata" },
            { "path": "./dangling-link", "view": "metadata" }
        ]),
    );
    assert_eq!(
        (&files[0]["path"], &files[0]["metadata"]["exists"]),
        (&json!("./missing.txt"), &json!(false))
    );
    assert_absent(&files[0]["metadata"], &["type"]);
    assert_eq!(
        (
            &files[1]["path"],
            &files[1]["metadata"]["exists"],
            &files[1]["metadata"]["type"]
        ),
        (&json!("./dangling-link"), &json!(true), &json!("symlink"))
    );
    assert_absent(&files[1]["metadata"], &["targetType"]);
}

#[cfg(unix)]
#[test]
fn file_read_metadata_does_not_follow_a_workspace_symlink_outside_the_workspace() {
    use std::os::unix::fs::symlink;
    let fx = Fx::new("aromatic-file-read-metadata-no-follow");
    let outside = tempfile::tempdir().unwrap();
    fs::write(outside.path().join("target.txt"), "outside\n").unwrap();
    symlink(outside.path().join("target.txt"), fx.path("outside-link")).unwrap();
    fx.write("inside-target.txt", "inside\n");
    symlink("inside-target.txt", fx.path("inside-link")).unwrap();
    fx.start();

    let files = fx.read(
        "ctx-a",
        json!([
            { "path": "./outside-link", "view": "metadata" },
            { "path": "./inside-link", "view": "metadata" }
        ]),
    );
    assert_eq!(
        (&files[0]["path"], &files[0]["metadata"]["type"]),
        (&json!("./outside-link"), &json!("symlink"))
    );
    assert!(
        files[0]["metadata"]["sizeBytes"].is_number(),
        "{}",
        files[0]
    );
    assert_absent(&files[0]["metadata"], &["targetType"]);
    assert_eq!(
        (
            &files[1]["metadata"]["type"],
            &files[1]["metadata"]["targetType"]
        ),
        (&json!("symlink"), &json!("file"))
    );

    fs::create_dir_all(outside.path().join("dir")).unwrap();
    symlink(outside.path().join("dir"), fx.path("outside-dir")).unwrap();
    let escaped = fx.call(
        "ctx-a",
        "file_read",
        json!({ "files": [{ "path": "./outside-dir/missing.txt", "view": "metadata" }] }),
    );
    assert_eq!(escaped["type"], "error", "{escaped}");
    let missing_tail = fx.read1(
        "ctx-a",
        json!({ "path": "./missing-dir/missing.txt", "view": "metadata" }),
    );
    assert_eq!(missing_tail["metadata"]["exists"], false);
}

#[test]
fn file_grep_exact_file_reports_non_text_input() {
    let fx = Fx::new("aromatic-file-search-non-text-v2");
    fx.write("binary.dat", [0xff, 0xfe, b'B', b'A', b'D']);
    fx.start();
    fx.err(
        "ctx-a",
        "file_grep",
        json!({ "paths": ["./binary.dat"], "pattern": "BAD", "syntax": "literal" }),
        "file.notText",
    );
}

#[test]
fn file_grep_matches_blank_lines_but_skips_empty_and_bom_only_files() {
    let fx = Fx::new("file-grep-bom");
    let cases: [(&str, &[u8], Option<&str>); 4] = [
        ("empty.txt", b"", None),
        ("bom.txt", b"\xef\xbb\xbf", None),
        ("bom-lf.txt", b"\xef\xbb\xbf\n", Some("*1:")),
        ("bom-crlf.txt", b"\xef\xbb\xbf\r\n", Some("*1:")),
    ];
    for (name, bytes, _) in cases {
        fx.write(name, bytes);
    }
    fx.start();
    for (name, _, expected) in cases {
        let msg = fx.grep("ctx-a", json!({ "paths": [format!("./{name}")], "pattern": "^$", "syntax": "regex", "context": 0 }));
        let files = msg["files"]
            .as_array()
            .expect("file_grep reply contains a files array");
        match expected {
            Some(content) => {
                assert_eq!(files.len(), 1, "{name}: {msg}");
                assert_eq!(files[0]["content"], content, "{name}: {msg}");
            }
            None => assert!(files.is_empty(), "{name}: {msg}"),
        }
    }
}

#[test]
fn file_grep_cursor_continuation_rejects_repeated_query_fields() {
    let fx = Fx::new("aromatic-file-search-cursor-v2");
    let paths: Vec<_> = (1..=21)
        .map(|i| {
            let name = format!("result-{i:02}.txt");
            fx.write(&name, "needle\n");
            format!("./{name}")
        })
        .collect();
    fx.start();
    let first = fx.grep(
        "ctx-a",
        json!({ "paths": paths, "pattern": "needle", "syntax": "literal" }),
    );
    let cursor = first["nextCursor"].as_str().unwrap();
    fx.err(
        "ctx-a",
        "file_grep",
        json!({ "pattern": "needle", "cursor": cursor }),
        "tool.invalidArguments",
    );
}

#[test]
fn file_edit_preserves_the_detected_line_ending_style() {
    let fx = Fx::new("aromatic-file-ending-v2");
    fx.write("document.txt", b"first\r\nsecond\r\n");
    fx.start();
    fx.read_content("ctx-a", "./document.txt");
    let msg = fx.edit("ctx-a", "*** Begin Edit\n*** Patch File: ./document.txt\n@@\n-first\n+updated\n second\n*** End Edit");
    assert_absent(&msg, &["complete"]);
    assert_eq!(fx.bytes("document.txt"), b"updated\r\nsecond\r\n");
}

#[test]
fn file_edit_streams_sparse_patch_for_files_larger_than_the_snapshot_limit() {
    let mut source = String::from("target old\n");
    while source.len() <= 4 * 1024 * 1024 + 64 * 1024 {
        source.push_str("filler line 0123456789abcdef0123456789abcdef\n");
    }
    let original_len = source.len();
    let fx = Fx::started("aromatic-file-sparse-patch", &[("large.txt", &source)]);
    fx.read1(
        "ctx-a",
        json!({ "path": "./large.txt", "view": "content", "selector": "1-1:raw" }),
    );
    let msg = fx.edit_applied("ctx-a", "*** Begin Edit\n*** Patch File: ./large.txt\n@@ BOF\n-target old\n+target new\n*** End Edit");
    let op = &msg["operations"][0];
    assert_eq!(
        (&op["addedLines"], &op["removedLines"]),
        (&json!(1), &json!(1))
    );
    assert_absent(op, &["diff"]);
    let result = fx.text("large.txt");
    assert!(result.starts_with("target new\nfiller line"));
    assert_eq!(result.len(), original_len);
}

#[test]
fn file_edit_sparse_rewrite_preserves_bom_and_crlf_without_old_content_diff() {
    let mut source = b"\xef\xbb\xbfold first\r\n".to_vec();
    while source.len() <= 4 * 1024 * 1024 + 64 * 1024 {
        source.extend_from_slice(b"filler line 0123456789abcdef0123456789abcdef\r\n");
    }
    let fx = Fx::new("aromatic-file-sparse-rewrite");
    fx.write("large.txt", source);
    fx.start();
    fx.read1(
        "ctx-a",
        json!({ "path": "./large.txt", "view": "content", "selector": "1-1:raw" }),
    );
    let msg = fx.edit_applied(
        "ctx-a",
        "*** Begin Edit\n*** Rewrite File: ./large.txt\nnew first\nnew second\n*** End Edit",
    );
    assert_absent(&msg["operations"][0], &["diff"]);
    assert_eq!(
        fx.bytes("large.txt"),
        b"\xef\xbb\xbfnew first\r\nnew second\r\n"
    );
}

#[test]
fn file_edit_rejects_conflicting_external_changes_without_overwriting_them() {
    let fx = Fx::started(
        "aromatic-file-conflict-v2",
        &[("document.txt", "one\ntwo\nthree\n")],
    );
    fx.read_content("ctx-a", "./document.txt");
    fx.write("document.txt", "one\nexternal\nthree\n");
    fx.edit_op_failed("ctx-a", "*** Begin Edit\n*** Patch File: ./document.txt\n@@\n one\n-two\n+second\n three\n*** End Edit", 0, "file.revisionMismatch");
    assert_eq!(fx.text("document.txt"), "one\nexternal\nthree\n");
}

#[test]
fn file_grep_keeps_the_serialized_page_within_the_rpc_output_budget() {
    let fx = Fx::new("aromatic-file-search-budget-v2");
    let line = format!("needle {}\n", "\\\"".repeat(2000));
    for i in 0..40 {
        fx.write(&format!("file-{i:02}.txt"), line.repeat(20));
    }
    fx.start();

    let mut params = json!({ "pattern": "needle", "syntax": "literal" });
    let mut index = 0;
    // Escaping the quote and backslash pairs lets six results fit in a full byte-limited page.
    let page_sizes = [6, 6, 6, 6, 6, 6, 4];
    for (page, expected_size) in page_sizes.into_iter().enumerate() {
        let message = fx.grep("ctx-a", params);
        let size = serde_json::to_vec(&message).unwrap().len();
        assert!(size <= 1024 * 1024, "page {page} is {size} bytes");
        let files = message["files"].as_array().expect("file_grep files array");
        assert_eq!(files.len(), expected_size, "page {page}");
        for file in files {
            assert_eq!(file["path"], format!("./file-{index:02}.txt"));
            index += 1;
        }
        if page + 1 == page_sizes.len() {
            assert_absent(&message, &["nextCursor"]);
            break;
        }
        params = json!({ "cursor": message["nextCursor"].as_str().expect("continuation cursor") });
    }
    assert_eq!(index, 40);

    fx.write("single.txt", line.repeat(200));
    fx.err(
        "ctx-a",
        "file_grep",
        json!({ "paths": ["./single.txt"], "pattern": "needle", "syntax": "literal" }),
        "file.outputTooLarge",
    );
}

#[test]
fn file_glob_cursor_resumes_the_open_traversal_after_root_replacement() {
    let fx = Fx::new("aromatic-file-find-continuation");
    let root = fx.path("tree");
    for i in 0..250 {
        fx.write(&format!("tree/file-{i:03}.txt"), "value\n");
    }
    fx.start();

    let first = fx.glob("ctx-a", json!({ "patterns": ["./tree"], "type": "file" }));
    let first_count = first["entries"].as_array().unwrap().len();
    assert!(first_count > 0 && first_count <= 200, "{first}");
    let cursor = first["nextCursor"].as_str().unwrap().to_string();

    #[cfg(windows)]
    assert!(
        fs::rename(&root, fx.path("tree-original")).is_err(),
        "a live Windows cursor must keep its traversal root name stable"
    );
    #[cfg(not(windows))]
    {
        fs::rename(&root, fx.path("tree-original")).unwrap();
        fs::create_dir_all(&root).unwrap();
    }

    let second = fx.glob("ctx-a", json!({ "cursor": cursor.clone() }));
    let reused = fx.glob("ctx-a", json!({ "cursor": cursor }));
    assert_eq!(reused["entries"], second["entries"]);

    let mut paths = entry_paths(&first);
    paths.extend(entry_paths(&second));
    fx.drain_glob(
        "ctx-a",
        second["nextCursor"].as_str().map(str::to_string),
        &mut paths,
    );
    assert_eq!(
        paths.len(),
        250,
        "cursor must not lose entries after root replacement"
    );
    for (i, path) in paths.iter().enumerate() {
        assert_eq!(path, &format!("./tree/file-{i:03}.txt"));
    }

    fx.stop();
    #[cfg(windows)]
    fs::rename(&root, fx.path("tree-original")).unwrap();
}

#[test]
fn file_glob_cursor_is_bound_to_context_and_workspace() {
    let fx = Fx::new("aromatic-file-find-cursor-scope");
    for i in 0..250 {
        fx.write(&format!("tree/file-{i:03}.txt"), "value\n");
    }
    fx.start();
    let cursor = fx.glob("ctx-a", json!({ "patterns": ["./tree"], "type": "file" }))["nextCursor"]
        .as_str()
        .unwrap()
        .to_string();
    fx.err(
        "ctx-b",
        "file_glob",
        json!({ "cursor": cursor }),
        "file.invalidCursor",
    );

    let other_workspace = fx.env.home().join("other-workspace");
    fs::create_dir_all(&other_workspace).unwrap();
    let wrong_ws = fx.env.rpc_req(
        fx.instance,
        "tool",
        "3",
        "file_glob",
        json!({
            "input": { "cursor": cursor },
            "context": { "ctxId": "ctx-a", "source": "mcp", "workspace": other_workspace }
        }),
    );
    assert_eq!(wrong_ws["error"]["code"], "file.invalidCursor");
}

#[test]
fn file_grep_cursor_resumes_the_open_traversal_after_root_replacement() {
    let fx = Fx::new("aromatic-file-search-continuation");
    let root = fx.path("search-tree");
    for i in 0..25 {
        fx.write(
            &format!("search-tree/file-{i:03}.txt"),
            format!("needle {i}\n"),
        );
    }
    fx.start();

    let first = fx.grep("ctx-a", json!({ "paths": ["./search-tree"], "pattern": "needle", "syntax": "literal", "context": 0 }));
    assert_eq!(first["files"].as_array().unwrap().len(), 20);
    let cursor = first["nextCursor"].as_str().unwrap().to_string();

    #[cfg(windows)]
    assert!(
        fs::rename(&root, fx.path("search-tree-original")).is_err(),
        "a live Windows cursor must keep its traversal root name stable"
    );
    #[cfg(not(windows))]
    {
        fs::rename(&root, fx.path("search-tree-original")).unwrap();
        fs::create_dir_all(&root).unwrap();
    }

    let second = fx.grep("ctx-a", json!({ "cursor": cursor.clone() }));
    let files = second["files"].as_array().unwrap();
    assert_eq!(files.len(), 5, "{second}");
    assert_eq!(
        (&files[0]["path"], &files[4]["path"]),
        (
            &json!("./search-tree/file-020.txt"),
            &json!("./search-tree/file-024.txt")
        )
    );
    assert_absent(&second, &["nextCursor"]);
    assert_eq!(
        fx.grep("ctx-a", json!({ "cursor": cursor }))["files"]
            .as_array()
            .unwrap()
            .len(),
        5
    );

    fx.stop();
    #[cfg(windows)]
    fs::rename(&root, fx.path("search-tree-original")).unwrap();
}

#[test]
fn file_glob_cursor_retires_parent_only_after_child_is_used() {
    let fx = Fx::new("aromatic-file-find-cursor-ack");
    for i in 0..450 {
        fx.write(&format!("tree/file-{i:03}.txt"), "value\n");
    }
    fx.start();

    let first = fx.glob("ctx-a", json!({ "patterns": ["./tree"], "type": "file" }));
    let first_cursor = first["nextCursor"].as_str().unwrap().to_string();
    let second = fx.glob("ctx-a", json!({ "cursor": first_cursor.clone() }));
    assert!(
        (1..=200).contains(&first["entries"].as_array().unwrap().len()),
        "{first}"
    );
    assert!(
        (1..=200).contains(&second["entries"].as_array().unwrap().len()),
        "{second}"
    );
    let second_cursor = second["nextCursor"].as_str().unwrap().to_string();

    assert_eq!(
        fx.glob("ctx-a", json!({ "cursor": first_cursor.clone() }))["entries"],
        second["entries"]
    );
    let third = fx.glob("ctx-a", json!({ "cursor": second_cursor }));
    assert!(!third["entries"].as_array().unwrap().is_empty(), "{third}");
    fx.err(
        "ctx-a",
        "file_glob",
        json!({ "cursor": first_cursor }),
        "file.invalidCursor",
    );

    let mut paths: Vec<String> = [&first, &second, &third]
        .into_iter()
        .flat_map(entry_paths)
        .collect();
    fx.drain_glob(
        "ctx-a",
        third["nextCursor"].as_str().map(str::to_string),
        &mut paths,
    );
    assert_eq!(
        paths.len(),
        450,
        "continuation pages must not lose file paths"
    );
    for (i, path) in paths.iter().enumerate() {
        assert_eq!(path, &format!("./tree/file-{i:03}.txt"));
    }
}

#[test]
fn file_grep_marks_per_file_match_truncation_explicitly() {
    let over: String = (0..201).map(|i| format!("needle {i}\n")).collect();
    let at: String = (0..200).map(|i| format!("needle {i}\n")).collect();
    let fx = Fx::started(
        "aromatic-file-search-truncated",
        &[("over.txt", &over), ("exact.txt", &at)],
    );

    let truncated = fx.grep(
        "ctx-a",
        json!({ "paths": ["./over.txt"], "pattern": "needle", "syntax": "literal", "context": 0 }),
    );
    assert_eq!(
        (
            &truncated["files"][0]["truncated"],
            &truncated["files"][0]["nextLine"]
        ),
        (&json!(true), &json!(201))
    );

    let continued = fx.grep("ctx-a", json!({ "paths": ["./over.txt"], "pattern": "needle", "syntax": "literal", "context": 0, "startLine": 201 }));
    assert!(
        continued["files"][0]["content"]
            .as_str()
            .unwrap()
            .contains("*201:needle 200"),
        "{continued}"
    );
    assert_absent(&continued["files"][0], &["truncated", "nextLine"]);

    let exact = fx.grep(
        "ctx-a",
        json!({ "paths": ["./exact.txt"], "pattern": "needle", "syntax": "literal", "context": 0 }),
    );
    assert_absent(&exact["files"][0], &["truncated", "nextLine"]);
}

#[test]
fn file_grep_exact_page_does_not_return_an_empty_continuation() {
    let fx = Fx::new("aromatic-file-search-exact-page");
    for i in 0..20 {
        fx.write(&format!("exact-page/file-{i:02}.txt"), "needle\n");
    }
    fx.start();
    let searched = fx.grep("ctx-a", json!({ "paths": ["./exact-page"], "pattern": "needle", "syntax": "literal", "context": 0 }));
    assert_eq!(searched["files"].as_array().unwrap().len(), 20);
    assert_absent(&searched, &["nextCursor"]);
}

#[test]
fn file_read_batch_keeps_successful_items_when_one_path_fails() {
    let fx = Fx::started(
        "aromatic-file-read-partial-batch",
        &[("first.txt", "first\n"), ("second.txt", "second\n")],
    );
    let files = fx.read(
        "ctx-a",
        json!([
            { "path": "first.txt", "selector": "1-1:raw" },
            { "path": "missing.txt" },
            { "path": "second.txt", "selector": "1-1:raw" }
        ]),
    );
    assert_eq!(files.as_array().unwrap().len(), 3);
    assert_eq!(
        (&files[0]["path"], &files[0]["content"]),
        (&json!("./first.txt"), &json!("1:first"))
    );
    assert_eq!(
        (&files[1]["path"], &files[1]["error"]["code"]),
        (&json!("./missing.txt"), &json!("file.notFound"))
    );
    assert_absent(&files[1], &["view"]);
    assert_eq!(
        (&files[2]["path"], &files[2]["content"]),
        (&json!("./second.txt"), &json!("1:second"))
    );
}

#[test]
fn file_edit_canonical_anchors_and_multi_hunk_coverage_survive_move() {
    let fx = Fx::started(
        "file-canonical-coverage-move",
        &[("source.txt", "head\nprivate\nanchor\nold\ntail\n")],
    );
    for sel in ["1-1:raw", "4-4:raw"] {
        fx.read_raw("ctx-a", "source.txt", sel);
    }
    // Unanchored boundary insert requires coverage; failure leaves both source and destination unchanged.
    let denied = fx.edit_op_failed("ctx-a", "*** Begin Patch\n*** Update File: source.txt\n*** Move to: renamed.txt\n@@\n+last\n*** End of File\n*** End Patch", 0, "file.unreadRange");
    assert_eq!(denied["operations"][1]["status"], "notExecuted", "{denied}");
    assert_eq!(fx.text("source.txt"), "head\nprivate\nanchor\nold\ntail\n");
    assert!(!fx.exists("renamed.txt"));

    fx.read_raw("ctx-a", "source.txt", "5-5:raw");
    fx.edit_applied("ctx-a", "*** Begin Patch \n*** Update File: source.txt\n*** Move to: renamed.txt\n@@\n+first\n*** Beginning of File\n@@ anchor\n-old\n+new\n@@\n+last\n*** End of File\n\n *** End Patch");
    assert_eq!(
        fx.text("renamed.txt"),
        "first\nhead\nprivate\nanchor\nnew\ntail\nlast\n"
    );

    fx.edit_applied("ctx-a", "*** Begin Patch\n*** Update File: renamed.txt\n@@\n-new\n+newer\n@@\n-last\n+later\n*** End of File\n*** End Patch");
    assert_eq!(
        fx.text("renamed.txt"),
        "first\nhead\nprivate\nanchor\nnewer\ntail\nlater\n"
    );
    assert!(!fx.exists("source.txt"));
}

#[test]
fn file_edit_canonical_patch_supports_all_operations_and_literal_bodies() {
    let fx = Fx::started(
        "aromatic-file-edit-canonical-patch",
        &[
            ("source.txt", "same\nanchor\nsame\n"),
            ("rewrite.txt", "old\n"),
            ("remove.txt", "remove\n"),
        ],
    );
    fx.read(
        "ctx-a",
        json!([{"path": "source.txt"}, {"path": "rewrite.txt"}, {"path": "remove.txt"}]),
    );
    fx.edit_applied("ctx-a", concat!(
        "*** Begin Patch\n*** Add File: literal.txt\n+*** Delete File: source.txt\n++plus\n+-minus\n+\n\n",
        "*** Update File: source.txt\n*** Move to: renamed.txt\n@@ anchor\n-same\n+changed\n",
        "*** Update File: renamed.txt\n*** Move to: final.txt\n\n",
        "*** Rewrite File: rewrite.txt\n+*** End Patch\n++new\n",
        "*** Delete File: remove.txt\n*** End Patch"
    ));
    assert_eq!(
        fx.text("literal.txt"),
        "*** Delete File: source.txt\n+plus\n-minus\n\n"
    );
    assert_eq!(fx.text("final.txt"), "same\nanchor\nchanged\n");
    assert_eq!(fx.text("rewrite.txt"), "*** End Patch\n+new\n");
    for name in ["source.txt", "renamed.txt", "remove.txt"] {
        assert!(!fx.exists(name), "{name}");
    }
}

#[test]
fn file_edit_accepts_common_apply_patch_aliases() {
    let fx = Fx::started("aromatic-file-edit-aliases", &[("document.txt", "old\n")]);
    fx.read_raw("ctx-a", "document.txt", "1-1:raw");
    fx.edit("ctx-a", "*** Begin Patch\n*** Update File: document.txt\n@@\n-old\n+new\n*** Add File: added.txt\n+first\n+second\n*** End Patch");
    assert_eq!(fx.text("document.txt"), "new\n");
    assert_eq!(fx.text("added.txt"), "first\nsecond\n");
}

#[test]
fn file_edit_accepts_pi_v2_redundant_apply_patch_trailer() {
    let fx = Fx::started(
        "aromatic-file-edit-pi-v2-trailer",
        &[("document.txt", "old\n")],
    );
    fx.read_raw("ctx-a", "document.txt", "1-1:raw");
    fx.edit("ctx-a", "*** Begin Patch\n*** Update File: document.txt\n@@\n-old\n+new\n*** End Patch\n*** End Edit");
    assert_eq!(fx.text("document.txt"), "new\n");
}

#[test]
fn file_edit_canonical_wrapper_does_not_absorb_end_patch_trailer() {
    let fx = Fx::started(
        "aromatic-file-edit-canonical-end-patch",
        &[("document.txt", "old\n")],
    );
    fx.read_raw("ctx-a", "document.txt", "1-1:raw");
    let edited = fx.call("ctx-a", "file_edit", json!({ "changes": "*** Begin Edit\n*** Patch File: document.txt\n@@\n-old\n+new\n*** End Patch\n*** End Edit" }));
    assert_eq!(edited["type"], "error", "{edited}");
    assert_eq!(fx.text("document.txt"), "old\n");
}

#[test]
fn file_tools_normalize_bare_workspace_paths_and_selector_ranges() {
    let fx = Fx::started(
        "aromatic-file-path-normalization",
        &[(
            "document.txt",
            "one\ntwo\nthree\nfour\nfive\nsix\nseven\neight\nnine\nten\n",
        )],
    );
    let entry = fx.read_raw("ctx-a", "document.txt", "6-8,2-4,4-6:raw");
    assert_eq!(entry["path"], "./document.txt");
    assert_eq!(
        entry["content"],
        "2:two\n3:three\n4:four\n5:five\n6:six\n7:seven\n8:eight"
    );
    assert_eq!(
        fx.glob("ctx-a", json!({ "patterns": ["document.txt"] }))["entries"][0]["path"],
        "./document.txt"
    );
    assert_eq!(
        fx.grep(
            "ctx-a",
            json!({ "paths": ["document.txt"], "pattern": "six", "syntax": "literal" })
        )["files"][0]["path"],
        "./document.txt"
    );
}

#[test]
fn file_grep_treats_missing_paths_as_empty_and_recovers_malformed_default_regex_as_literal() {
    let fx = Fx::started(
        "aromatic-file-grep-tolerant",
        &[("document.txt", "const value = new Server(1);\n")],
    );
    assert_eq!(
        fx.grep(
            "ctx-a",
            json!({ "paths": ["missing.txt"], "pattern": "needle", "syntax": "literal" })
        )["files"],
        json!([])
    );
    let fallback = fx.grep(
        "ctx-a",
        json!({ "paths": ["document.txt"], "pattern": "new Server(" }),
    );
    assert_eq!(fallback["files"][0]["path"], "./document.txt");
    assert!(
        fallback["files"][0]["content"]
            .as_str()
            .is_some_and(|c| c.contains("new Server(1)")),
        "{fallback}"
    );
    fx.err(
        "ctx-a",
        "file_grep",
        json!({ "paths": ["document.txt"], "pattern": "new Server(", "syntax": "regex" }),
        "file.invalidRegex",
    );
}

#[test]
fn file_edit_semantic_failure_leaves_entire_changeset_unapplied() {
    let fx = Fx::started(
        "aromatic-file-edit-semantic-atomic",
        &[("existing.txt", "old\n")],
    );
    fx.read_raw("ctx-a", "existing.txt", "1-1:raw");
    let msg = fx.edit_op_failed("ctx-a", "*** Begin Edit\n*** Write File: created.txt\ncreated\n*** Patch File: existing.txt\n@@\n-missing\n+changed\n*** End Edit", 1, "file.patchNotFound");
    assert_eq!(msg["operations"][0]["status"], "notExecuted");
    assert!(!fx.exists("created.txt"));
    assert_eq!(fx.text("existing.txt"), "old\n");
}

#[test]
fn file_read_batch_preserves_multiple_successes_around_a_missing_item() {
    let fx = Fx::started(
        "aromatic-file-read-partial-mixed",
        &[("first.txt", "first\n"), ("third.txt", "third\n")],
    );
    let files = fx.read(
        "ctx-a",
        json!([
            { "path": "first.txt", "selector": "1-1:raw" },
            { "path": "missing.txt", "selector": "1-1:raw" },
            { "path": "third.txt", "selector": "1-1:raw" }
        ]),
    );
    assert_eq!(files.as_array().unwrap().len(), 3, "{files}");
    assert_eq!(
        (&files[0]["path"], &files[0]["content"]),
        (&json!("./first.txt"), &json!("1:first"))
    );
    assert_eq!(
        (&files[1]["path"], &files[1]["error"]["code"]),
        (&json!("./missing.txt"), &json!("file.notFound"))
    );
    assert_eq!(
        (&files[2]["path"], &files[2]["content"]),
        (&json!("./third.txt"), &json!("1:third"))
    );
}

#[test]
fn file_glob_and_grep_mix_missing_and_existing_paths_without_losing_results() {
    let fx = Fx::started(
        "aromatic-file-discovery-partial-mixed",
        &[("present.txt", "needle\n")],
    );
    assert_eq!(
        fx.glob(
            "ctx-a",
            json!({ "patterns": ["missing.txt", "present.txt"], "type": "file" })
        )["entries"],
        json!([{ "path": "./present.txt", "type": "file" }])
    );
    let searched = fx.grep("ctx-a", json!({ "paths": ["missing.txt", "present.txt"], "pattern": "needle", "syntax": "literal" }));
    assert_eq!(searched["files"].as_array().unwrap().len(), 1);
    assert_eq!(searched["files"][0]["path"], "./present.txt");
}

#[test]
fn file_read_selector_clamps_eof_but_rejects_fully_out_of_bounds_ranges() {
    let fx = Fx::started(
        "aromatic-file-read-selector-boundary",
        &[("document.txt", "one\ntwo\nthree\n")],
    );
    assert_eq!(
        fx.read_raw("ctx-a", "document.txt", "2-999:raw")["content"],
        "2:two\n3:three"
    );
    assert_eq!(
        fx.read_raw("ctx-a", "document.txt", "99-120:raw")["error"]["code"],
        "file.invalidRange"
    );
}

#[test]
fn file_edit_aliases_preserve_dependent_change_set_semantics() {
    let fx = Fx::started("aromatic-file-edit-alias-chain", &[]);
    fx.edit_applied("ctx-a", "*** Begin Patch\n*** Add File: chained.txt\n+one\n*** Update File: chained.txt\n@@\n-one\n+two\n*** End Patch");
    assert_eq!(fx.text("chained.txt"), "two\n");
}

#[test]
fn file_edit_semantic_validation_handles_large_existing_files_without_partial_commit() {
    let large = format!("{}tail\n", "x\n".repeat(2_200_000));
    let fx = Fx::started(
        "aromatic-file-edit-large-semantic-atomic",
        &[("large.txt", &large)],
    );
    fx.read_raw("ctx-a", "large.txt", "2200001-2200001:raw");
    let msg = fx.edit("ctx-a", "*** Begin Edit\n*** Write File: should-not-exist.txt\ncreated\n*** Patch File: large.txt\n@@\n-missing-tail\n+changed\n*** End Edit");
    assert_eq!(
        (
            &msg["operations"][0]["status"],
            &msg["operations"][1]["status"]
        ),
        (&json!("notExecuted"), &json!("failed"))
    );
    assert!(!fx.exists("should-not-exist.txt"));
    assert_eq!(
        fs::metadata(fx.path("large.txt")).unwrap().len(),
        large.len() as u64
    );
}

#[test]
fn file_read_batch_isolates_invalid_range_and_non_text_items() {
    let fx = Fx::new("aromatic-file-read-partial-errors");
    fx.write("good.txt", "one\ntwo\n");
    fx.write("binary.bin", b"abc\0def\n");
    fx.start();
    let files = fx.read(
        "ctx-a",
        json!([
            { "path": "good.txt", "selector": "1-1:raw" },
            { "path": "good.txt", "selector": "99-100:raw" },
            { "path": "binary.bin" },
            { "path": "good.txt", "selector": "2-2:raw" }
        ]),
    );
    assert_eq!(files.as_array().unwrap().len(), 4, "{files}");
    assert_eq!(files[0]["content"], "1:one");
    assert_eq!(files[1]["error"]["code"], "file.invalidRange");
    assert_eq!(files[2]["error"]["code"], "file.notText");
    assert_eq!(files[3]["content"], "2:two");
}

#[test]
fn file_edit_external_revision_failure_before_commit_keeps_prior_operations_unapplied() {
    let fx = Fx::started(
        "aromatic-file-edit-revision-semantic-atomic",
        &[("existing.txt", "old\n")],
    );
    fx.read_raw("ctx-a", "existing.txt", "1-1:raw");
    fx.write("existing.txt", "external\n");
    let msg = fx.edit_op_failed("ctx-a", "*** Begin Edit\n*** Write File: created.txt\ncreated\n*** Rewrite File: existing.txt\nours\n*** End Edit", 1, "file.revisionMismatch");
    assert_eq!(msg["operations"][0]["status"], "notExecuted");
    assert!(!fx.exists("created.txt"));
    assert_eq!(fx.text("existing.txt"), "external\n");
}

#[test]
fn file_edit_semantic_failure_after_virtual_move_leaves_no_intermediate_paths() {
    let fx = Fx::started("aromatic-file-edit-virtual-move-atomic", &[]);
    let msg = fx.edit_op_failed("ctx-a", "*** Begin Edit\n*** Write File: first.txt\none\n*** Move File: first.txt\n*** To: second.txt\n*** Patch File: second.txt\n@@\n-missing\n+two\n*** End Edit", 2, "file.patchNotFound");
    assert_eq!(
        (
            &msg["operations"][0]["status"],
            &msg["operations"][1]["status"]
        ),
        (&json!("notExecuted"), &json!("notExecuted"))
    );
    assert!(!fx.exists("first.txt") && !fx.exists("second.txt"));
}

#[test]
fn file_edit_semantic_failure_does_not_create_missing_parent_directories() {
    let fx = Fx::started(
        "aromatic-file-parent-semantic-atomic",
        &[("existing.txt", "old\n")],
    );
    fx.read_raw("ctx-a", "existing.txt", "1-1:raw");
    let msg = fx.edit_op_failed("ctx-a", "*** Begin Edit\n*** Write File: generated/deep/new.txt\nnew file\n*** Patch File: existing.txt\n@@\n-missing\n+changed\n*** End Edit", 1, "file.patchNotFound");
    assert_eq!(msg["operations"][0]["status"], "notExecuted");
    assert!(!fx.exists("generated"));
    assert_eq!(fx.text("existing.txt"), "old\n");
}

#[test]
fn file_edit_semantic_failure_at_operation_limit_leaves_all_prior_writes_unapplied() {
    let fx = Fx::started(
        "aromatic-file-edit-semantic-limit",
        &[("existing.txt", "old\n")],
    );
    fx.read_raw("ctx-a", "existing.txt", "1-1:raw");
    let mut changes = String::from("*** Begin Edit\n");
    for i in 0..255 {
        changes.push_str(&format!(
            "*** Write File: generated-{i:03}.txt\nvalue-{i}\n"
        ));
    }
    changes.push_str("*** Patch File: existing.txt\n@@\n-missing\n+changed\n*** End Edit");

    let msg = fx.edit_op_failed("ctx-a", &changes, 255, "file.patchNotFound");
    let ops = msg["operations"].as_array().unwrap();
    assert_eq!(ops.len(), 256, "{msg}");
    assert!(
        ops[..255].iter().all(|op| op["status"] == "notExecuted"),
        "{msg}"
    );
    for i in 0..255 {
        assert!(!fx.exists(&format!("generated-{i:03}.txt")));
    }
    assert_eq!(fx.text("existing.txt"), "old\n");
}

#[test]
fn file_read_raw_view_returns_unnumbered_content_and_establishes_edit_coverage() {
    let fx = Fx::started(
        "aromatic-file-read-raw-v2",
        &[(
            "config.json",
            "{\n  \"service\": \"auth\",\n  \"replicas\": 3\n}\n",
        )],
    );
    let entry = fx.read1("ctx-a", json!({ "path": "config.json", "view": "raw" }));
    assert_eq!(entry["view"], "raw", "{entry}");
    let parsed: Value =
        serde_json::from_str(entry["content"].as_str().expect("raw content string"))
            .expect("raw content should parse directly as JSON");
    assert_eq!(
        (&parsed["service"], &parsed["replicas"]),
        (&json!("auth"), &json!(3))
    );

    fx.edit_applied("ctx-a", "*** Begin Edit\n*** Patch File: config.json\n@@\n   \"service\": \"auth\",\n-  \"replicas\": 3\n+  \"replicas\": 4\n }\n*** End Edit");
    let sliced = fx.read1(
        "ctx-a",
        json!({ "path": "config.json", "view": "raw", "selector": "2-3:raw" }),
    );
    assert_eq!(sliced["view"], "raw");
    assert_eq!(
        sliced["content"],
        "  \"service\": \"auth\",\n  \"replicas\": 4"
    );
}

#[test]
fn file_read_raw_preserves_leading_blank_lines() {
    let fx = Fx::started(
        "file-read-raw-blank-lines",
        &[
            ("leading.txt", "\n\nhello"),
            ("sliced.txt", "header\n\nhello"),
        ],
    );
    let files = fx.read(
        "ctx-a",
        json!([
            { "path": "leading.txt", "view": "raw" },
            { "path": "sliced.txt", "view": "raw", "selector": "2-3:raw" }
        ]),
    );
    assert_eq!(
        (&files[0]["content"], &files[1]["content"]),
        (&json!("\n\nhello"), &json!("\nhello"))
    );
}

#[test]
fn file_edit_noop_patch_and_rewrite_do_not_rewrite_file_on_disk() {
    let fx = Fx::started(
        "aromatic-file-edit-noop-skip-publish",
        &[("steady.txt", "alpha\nbeta\n")],
    );
    let target = fx.path("steady.txt");
    fx.read_raw("ctx-a", "steady.txt", "1-2:raw");
    let before_meta = fs::metadata(&target).unwrap();
    #[cfg(unix)]
    let before_ino = std::os::unix::fs::MetadataExt::ino(&before_meta);

    for changes in [
        "*** Begin Patch\n*** Update File: steady.txt\n@@\n alpha\n beta\n*** End Patch",
        "*** Begin Patch\n*** Rewrite File: steady.txt\nalpha\nbeta\n*** End Patch",
    ] {
        let msg = fx.edit_applied("ctx-a", changes);
        assert_absent(&msg["operations"][0], &["addedLines", "removedLines"]);
        let after_meta = fs::metadata(&target).unwrap();
        assert_eq!(
            after_meta.modified().unwrap(),
            before_meta.modified().unwrap()
        );
        #[cfg(unix)]
        assert_eq!(std::os::unix::fs::MetadataExt::ino(&after_meta), before_ino);
    }
}

#[test]
fn file_grep_summary_cursor_delivers_every_path_within_the_model_budget() {
    let fx = Fx::new("file-grep-summary-budget");
    let mut expected = Vec::new();
    for i in 0..200 {
        let name = format!("feature-{i:03}-{}.txt", "x".repeat(80));
        fx.write(&name, "hit\nhit\n");
        expected.push(format!("./{name}"));
    }
    fx.start();
    for mode in ["files", "count"] {
        let mut input = json!({ "pattern": "hit", "paths": ["./"], "outputMode": mode });
        let mut paths = Vec::new();
        loop {
            let reply = fx.env.rpc_req(fx.instance, "tool", &format!("{mode}-{}", paths.len()), "file_grep", json!({
                "input": input,
                "context": { "ctxId": "ctx-a", "source": "mcp", "workspace": fx.env.workspace(), "grepPageBytes": 3000 }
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
}

#[test]
fn file_grep_supports_output_modes_and_max_matches_per_file() {
    let fx = Fx::started(
        "aromatic-file-grep-output-modes",
        &[
            ("alpha.txt", "hit one\nmiss\nhit two\nhit three\n"),
            ("beta.txt", "miss\nhit only\n"),
            ("gamma.txt", "no match here\n"),
        ],
    );

    let files_only = fx.grep(
        "ctx-a",
        json!({ "pattern": "hit", "paths": ["./"], "outputMode": "files" }),
    );
    assert_eq!(files_only["outputMode"], "files", "{files_only}");
    let mut entries = files_only["files"].as_array().unwrap().clone();
    entries.sort_by(|a, b| a["path"].as_str().cmp(&b["path"].as_str()));
    assert_eq!(entries.len(), 2, "{files_only}");
    assert_eq!(
        (&entries[0]["path"], &entries[1]["path"]),
        (&json!("./alpha.txt"), &json!("./beta.txt"))
    );
    assert_absent(&entries[0], &["content", "matchCount"]);
    assert_absent(&entries[1], &["content"]);

    let counts = fx.grep(
        "ctx-a",
        json!({ "pattern": "hit", "paths": ["./"], "outputMode": "count" }),
    );
    assert_eq!(counts["outputMode"], "count", "{counts}");
    let mut count_entries = counts["files"].as_array().unwrap().clone();
    count_entries.sort_by(|a, b| a["path"].as_str().cmp(&b["path"].as_str()));
    assert_eq!(count_entries.len(), 2, "{counts}");
    assert_eq!(
        (&count_entries[0]["path"], &count_entries[0]["matchCount"]),
        (&json!("./alpha.txt"), &json!(3))
    );
    assert_absent(&count_entries[0], &["content"]);
    assert_eq!(
        (&count_entries[1]["path"], &count_entries[1]["matchCount"]),
        (&json!("./beta.txt"), &json!(1))
    );

    let limited = fx.grep(
        "ctx-a",
        json!({ "pattern": "hit", "paths": ["./alpha.txt"], "context": 0, "maxMatchesPerFile": 1 }),
    );
    assert_absent(&limited, &["outputMode"]);
    assert_eq!(
        (
            &limited["files"][0]["content"],
            &limited["files"][0]["truncated"],
            &limited["files"][0]["nextLine"]
        ),
        (&json!("*1:hit one"), &json!(true), &json!(3))
    );

    for bad_limit in [0, 501] {
        fx.err(
            "ctx-a",
            "file_grep",
            json!({ "pattern": "hit", "paths": ["./alpha.txt"], "maxMatchesPerFile": bad_limit }),
            "tool.invalidArguments",
        );
    }
    fx.err(
        "ctx-a",
        "file_grep",
        json!({ "cursor": "dummy-cursor", "outputMode": "files" }),
        "tool.invalidArguments",
    );
}
