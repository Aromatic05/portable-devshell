import assert from "node:assert/strict";
import { test } from "node:test";
import { parseEditChangeSet } from "../../src/provider/pi/render/FileEdit.js";

test("Pi renders canonical file_edit bodies and move results in Worker operation order", () => {
    const changes = [
        "*** Begin Patch ",
        "*** Add File: literal.txt",
        "+*** Delete File: source.txt",
        "++plus",
        "*** Update File: source.txt",
        "*** Move to: moved.txt",
        "@@ anchor",
        "-old",
        "+new",
        "*** Update File: moved.txt",
        "*** Move to: final.txt",
        "",
        "*** Rewrite File: rewrite.txt",
        "+*** End Patch",
        "*** Delete File: remove.txt",
        " *** End Patch",
    ].join("\n");

    assert.deepEqual(parseEditChangeSet(changes), [
        { kind: "write", path: "literal.txt", body: "*** Delete File: source.txt\n+plus" },
        { kind: "patch", path: "source.txt", body: "@@ anchor\n-old\n+new" },
        { kind: "move", path: "moved.txt", source: "source.txt", body: "" },
        { kind: "move", path: "final.txt", source: "moved.txt", body: "" },
        { kind: "rewrite", path: "rewrite.txt", body: "*** End Patch" },
        { kind: "delete", path: "remove.txt", body: "" },
    ]);
});

test("Pi parses canonical file_edit patches with an optional leading instance header", () => {
    const changes = [
        "instance: aromatic-pc",
        "*** Begin Patch",
        "*** Rewrite File: /tmp/demo.txt",
        "+hello",
        "+world",
        "*** End Patch",
    ].join("\n");

    assert.deepEqual(parseEditChangeSet(changes), [
        { kind: "rewrite", path: "/tmp/demo.txt", body: "hello\nworld" },
    ]);
});

test("Pi preserves raw literal Add/Rewrite bodies without stripping isolated leading plus lines", () => {
    const changes = [
        "*** Begin Patch",
        "*** Add File: math.txt",
        "const base = 1;",
        "+2",
        "const total = 3;",
        "*** Rewrite File: notes.md",
        "Summary:",
        "+item",
        "Done",
        "*** End Patch",
    ].join("\n");

    assert.deepEqual(parseEditChangeSet(changes), [
        {
            kind: "write",
            path: "math.txt",
            body: "const base = 1;\n+2\nconst total = 3;",
        },
        {
            kind: "rewrite",
            path: "notes.md",
            body: "Summary:\n+item\nDone",
        },
    ]);
});

test("Pi strips double end trailer (*** End Patch + *** End Edit) and skips blank lines before *** To: on Move File", () => {
    const doubleTrailer = [
        "*** Begin Patch",
        "*** Add File: a.txt",
        "+line1",
        "*** End Patch",
        "",
        "*** End Edit",
    ].join("\n");

    assert.deepEqual(parseEditChangeSet(doubleTrailer), [
        { kind: "write", path: "a.txt", body: "line1" },
    ]);

    const legacyMove = [
        "*** Begin Edit",
        "*** Move File: old.txt",
        "",
        "   ",
        "*** To: new.txt",
        "*** End Edit",
    ].join("\n");

    assert.deepEqual(parseEditChangeSet(legacyMove), [
        { kind: "move", path: "new.txt", source: "old.txt", body: "" },
    ]);
});
