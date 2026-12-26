import assert from "node:assert/strict";
import test from "node:test";

import * as A from "../src/index.js";

const eq: typeof assert.equal = assert.equal;
const deq: typeof assert.deepEqual = assert.deepEqual;
const ok: typeof assert.ok = assert.ok;
const th: typeof assert.throws = assert.throws;

test("generateSessionId & isSessionId", () => {
    for (const [len, exp] of [
        [undefined, 8],
        [6, 6],
        [12, 12],
    ] as const) {
        const id = A.generateSessionId(len);
        ok(id.length === exp && A.isSessionId(id) && A.SESSION_ID_PATTERN.test(id));
    }
    const seen = new Set<string>();
    for (let i = 0; i < 64; i += 1) {
        const sid = A.generateSessionId();
        ok(A.isSessionId(sid) && !/[ilouA-Z]/u.test(sid));
        seen.add(sid);
    }
    ok(seen.size > 1);
    for (const bad of [5, 13, 7.5, Number.NaN]) th(() => A.generateSessionId(bad), RangeError);
    for (const id of ["a7k2m9", "0123456789ab"]) eq(A.isSessionId(id), true);
    for (const id of "a7k2m,0123456789abc,a7k2mi,a7k2ml,a7k2mo,a7k2mu,A7K2M9,a7k-m9".split(",")) {
        eq(A.isSessionId(id), false);
    }
});

test("isAgentSegment, createMainAgentPath & createChildAgentPath", () => {
    assert.match("worker-01", A.AGENT_SEGMENT_PATTERN);
    for (const s of ["main", "codex-review", "Agent_1.2", "a".repeat(64)])
        eq(A.isAgentSegment(s), true);
    for (const s of ["", ".", "..", ".hidden", "-dash", "_under", "a/b", "a".repeat(65)]) {
        eq(A.isAgentSegment(s), false);
    }
    const main = A.createMainAgentPath("a7k2m9");
    eq(main, `/a7k2m9/${A.MAIN_AGENT_NAME}`);
    const child = A.createChildAgentPath(main, "codex");
    eq(child, "/a7k2m9/main/codex");
    eq(A.createChildAgentPath(child, "unit.test_1"), "/a7k2m9/main/codex/unit.test_1");

    th(() => A.createMainAgentPath("bad"), /Invalid session ID/u);
    th(() => A.createChildAgentPath("/a7k2m9/other", "codex"));
    for (const bad of ["../escape", ".dot", "a/b"]) th(() => A.createChildAgentPath(main, bad));
    for (const r of ["self", "parent"]) {
        eq(A.RESERVED_AGENT_NAMES.has(r), true);
        th(() => A.createChildAgentPath(main, r), /reserved/iu);
        th(() => A.createChildAgentPath("/a7k2m9/main/impl", r), /reserved/iu);
    }
});

test("parseAgentPath", () => {
    deq(A.parseAgentPath("/a7k2m9/main"), {
        sid: "a7k2m9",
        segments: ["main"],
        isMain: true,
        name: "main",
    });
    deq(A.parseAgentPath("/a7k2m9/main/codex"), {
        sid: "a7k2m9",
        segments: ["main", "codex"],
        isMain: false,
        parentPath: "/a7k2m9/main",
        name: "codex",
    });
    deq(A.parseAgentPath("/a7k2m9/main/impl/test-1.2_a"), {
        sid: "a7k2m9",
        segments: ["main", "impl", "test-1.2_a"],
        isMain: false,
        parentPath: "/a7k2m9/main/impl",
        name: "test-1.2_a",
    });
    const bads =
        "|a7k2m9/main|/a7k2m9|/a7k2m9/|/a7k2m9/main/|/a7k2m9/other|/a7k2m9/main//codex|/a7k2m9/main/..|/a7k2m9/main/.secret|/bad_id/main| /a7k2m9/main|/a7k2m9/main ".split(
            "|",
        );
    for (const bad of bads) th(() => A.parseAgentPath(bad), `Expected "${bad}" to fail`);
});

test("resolveAgentReference", () => {
    const [m, c, g] = ["/a7k2m9/main", "/a7k2m9/main/impl", "/a7k2m9/main/impl/test"];
    const cases: ReadonlyArray<[string, string, string]> = [
        ["self", m, m],
        [".", m, m],
        [" self ", c, c],
        [".", g, g],
        ["parent", c, m],
        ["..", c, m],
        ["parent", g, c],
        [" .. ", g, c],
        ["codex", m, "/a7k2m9/main/codex"],
        ["impl/test", m, g],
        ["a/b/c", c, "/a7k2m9/main/impl/a/b/c"],
        ["  codex  ", m, "/a7k2m9/main/codex"],
        [m, g, m],
        ["/a7k2m9/main/reviewer", c, "/a7k2m9/main/reviewer"],
        ["/b3x9q1/main", m, "/b3x9q1/main"],
        ["/b3x9q1/main/worker/sub", c, "/b3x9q1/main/worker/sub"],
    ];
    for (const [ref, from, exp] of cases) eq(A.resolveAgentReference(ref, from), exp);
    th(() => A.resolveAgentReference("parent", m), /has no parent/u);
    th(() => A.resolveAgentReference("..", m), /has no parent/u);
    const badRefs =
        "|   |../sibling|impl/../other|impl/..|./child|impl/./test|impl//test|impl/|/a7k2m9/main/../other|/a7k2m9/notmain|/bad/main".split(
            "|",
        );
    for (const bad of badRefs) th(() => A.resolveAgentReference(bad, c));
    th(() => A.resolveAgentReference("codex", "/invalid/path"));
});

test("isPathWithinSession & isDescendantPath", () => {
    const [s, c, sub] = ["/a7k2m9/main", "/a7k2m9/main/codex", "/a7k2m9/main/codex/sub"];
    for (const [p, sid, exp] of [
        [s, "a7k2m9", true],
        [sub, "a7k2m9", true],
        ["/b3x9q1/main", "a7k2m9", false],
        ["/a7k2m9/notmain", "a7k2m9", false],
        ["invalid", "a7k2m9", false],
        [s, "bad", false],
    ] as const)
        eq(A.isPathWithinSession(p, sid), exp);
    for (const [d, a, exp] of [
        [c, s, true],
        [sub, s, true],
        [sub, c, true],
        [s, s, false],
        [c, c, false],
        [s, c, false],
        ["/a7k2m9/main/codex-2", c, false],
        ["/b3x9q1/main/codex", s, false],
        ["invalid", s, false],
        [c, "invalid", false],
    ] as const)
        eq(A.isDescendantPath(d, a), exp);
});
