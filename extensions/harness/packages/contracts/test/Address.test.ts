import assert from "node:assert/strict";
import { describe, it } from "node:test";

import {
    AGENT_SEGMENT_PATTERN,
    MAIN_AGENT_NAME,
    RESERVED_AGENT_NAMES,
    SESSION_ID_PATTERN,
    createChildAgentPath,
    createMainAgentPath,
    generateSessionId,
    isAgentSegment,
    isDescendantPath,
    isPathWithinSession,
    isSessionId,
    parseAgentPath,
    resolveAgentReference,
} from "../src/index.js";

describe("Address", () => {
    describe("generateSessionId & isSessionId", () => {
        it("generates valid Crockford Base32 session IDs with default and custom lengths", () => {
            const defaultId = generateSessionId();
            assert.equal(defaultId.length, 8);
            assert.equal(isSessionId(defaultId), true);
            assert.match(defaultId, SESSION_ID_PATTERN);

            const minId = generateSessionId(6);
            assert.equal(minId.length, 6);
            assert.equal(isSessionId(minId), true);

            const maxId = generateSessionId(12);
            assert.equal(maxId.length, 12);
            assert.equal(isSessionId(maxId), true);

            const seen = new Set<string>();
            for (let i = 0; i < 64; i += 1) {
                const sid = generateSessionId();
                assert.equal(isSessionId(sid), true);
                assert.equal(/[ilouA-Z]/u.test(sid), false);
                seen.add(sid);
            }
            assert.ok(seen.size > 1);
        });

        it("rejects out-of-range or non-integer session ID lengths", () => {
            assert.throws(() => generateSessionId(5), RangeError);
            assert.throws(() => generateSessionId(13), RangeError);
            assert.throws(() => generateSessionId(7.5), RangeError);
            assert.throws(() => generateSessionId(Number.NaN), RangeError);
        });

        it("validates session IDs strictly", () => {
            assert.equal(isSessionId("a7k2m9"), true);
            assert.equal(isSessionId("0123456789ab"), true);
            assert.equal(isSessionId("a7k2m"), false);
            assert.equal(isSessionId("0123456789abc"), false);
            assert.equal(isSessionId("a7k2mi"), false);
            assert.equal(isSessionId("a7k2ml"), false);
            assert.equal(isSessionId("a7k2mo"), false);
            assert.equal(isSessionId("a7k2mu"), false);
            assert.equal(isSessionId("A7K2M9"), false);
            assert.equal(isSessionId("a7k-m9"), false);
        });
    });

    describe("isAgentSegment", () => {
        it("accepts valid segments and rejects invalid ones", () => {
            assert.equal(isAgentSegment("main"), true);
            assert.equal(isAgentSegment("codex-review"), true);
            assert.equal(isAgentSegment("Agent_1.2"), true);
            assert.equal(isAgentSegment("a".repeat(64)), true);
            assert.match("worker-01", AGENT_SEGMENT_PATTERN);

            assert.equal(isAgentSegment(""), false);
            assert.equal(isAgentSegment("."), false);
            assert.equal(isAgentSegment(".."), false);
            assert.equal(isAgentSegment(".hidden"), false);
            assert.equal(isAgentSegment("-dash"), false);
            assert.equal(isAgentSegment("_under"), false);
            assert.equal(isAgentSegment("a/b"), false);
            assert.equal(isAgentSegment("a".repeat(65)), false);
        });
    });

    describe("createMainAgentPath & createChildAgentPath", () => {
        it("constructs canonical main and child agent paths", () => {
            const mainPath = createMainAgentPath("a7k2m9");
            assert.equal(mainPath, `/a7k2m9/${MAIN_AGENT_NAME}`);

            const childPath = createChildAgentPath(mainPath, "codex");
            assert.equal(childPath, "/a7k2m9/main/codex");

            const grandChildPath = createChildAgentPath(childPath, "unit.test_1");
            assert.equal(grandChildPath, "/a7k2m9/main/codex/unit.test_1");
        });

        it("rejects invalid session IDs, parent paths, and child names", () => {
            assert.throws(() => createMainAgentPath("bad"), /Invalid session ID/u);
            assert.throws(() => createChildAgentPath("/a7k2m9/other", "codex"));
            assert.throws(() => createChildAgentPath("/a7k2m9/main", "../escape"));
            assert.throws(() => createChildAgentPath("/a7k2m9/main", ".dot"));
            assert.throws(() => createChildAgentPath("/a7k2m9/main", "a/b"));
        });

        it("rejects reserved child agent names self and parent", () => {
            assert.equal(RESERVED_AGENT_NAMES.has("self"), true);
            assert.equal(RESERVED_AGENT_NAMES.has("parent"), true);
            assert.throws(() => createChildAgentPath("/a7k2m9/main", "self"), /reserved/iu);
            assert.throws(() => createChildAgentPath("/a7k2m9/main", "parent"), /reserved/iu);
            assert.throws(() => createChildAgentPath("/a7k2m9/main/impl", "self"), /reserved/iu);
            assert.throws(() => createChildAgentPath("/a7k2m9/main/impl", "parent"), /reserved/iu);
        });
    });

    describe("parseAgentPath", () => {
        it("parses main, child, and deeply nested paths", () => {
            assert.deepEqual(parseAgentPath("/a7k2m9/main"), {
                sid: "a7k2m9",
                segments: ["main"],
                isMain: true,
                name: "main",
            });

            assert.deepEqual(parseAgentPath("/a7k2m9/main/codex"), {
                sid: "a7k2m9",
                segments: ["main", "codex"],
                isMain: false,
                parentPath: "/a7k2m9/main",
                name: "codex",
            });

            assert.deepEqual(parseAgentPath("/a7k2m9/main/impl/test-1.2_a"), {
                sid: "a7k2m9",
                segments: ["main", "impl", "test-1.2_a"],
                isMain: false,
                parentPath: "/a7k2m9/main/impl",
                name: "test-1.2_a",
            });
        });

        it("rejects malformed agent paths", () => {
            for (const invalid of [
                "",
                "a7k2m9/main",
                "/a7k2m9",
                "/a7k2m9/",
                "/a7k2m9/main/",
                "/a7k2m9/other",
                "/a7k2m9/main//codex",
                "/a7k2m9/main/..",
                "/a7k2m9/main/.secret",
                "/bad_id/main",
                " /a7k2m9/main",
                "/a7k2m9/main ",
            ]) {
                assert.throws(() => parseAgentPath(invalid), `Expected "${invalid}" to fail`);
            }
        });
    });

    describe("resolveAgentReference", () => {
        const mainPath = "/a7k2m9/main";
        const childPath = "/a7k2m9/main/impl";
        const grandChildPath = "/a7k2m9/main/impl/test";

        it("resolves self and dot references", () => {
            assert.equal(resolveAgentReference("self", mainPath), mainPath);
            assert.equal(resolveAgentReference(".", mainPath), mainPath);
            assert.equal(resolveAgentReference(" self ", childPath), childPath);
            assert.equal(resolveAgentReference(".", grandChildPath), grandChildPath);
        });

        it("resolves parent and double-dot references", () => {
            assert.equal(resolveAgentReference("parent", childPath), mainPath);
            assert.equal(resolveAgentReference("..", childPath), mainPath);
            assert.equal(resolveAgentReference("parent", grandChildPath), childPath);
            assert.equal(resolveAgentReference(" .. ", grandChildPath), childPath);
        });

        it("throws when resolving parent from main root", () => {
            assert.throws(() => resolveAgentReference("parent", mainPath), /has no parent/u);
            assert.throws(() => resolveAgentReference("..", mainPath), /has no parent/u);
        });

        it("resolves relative single-segment and multi-level child references", () => {
            assert.equal(resolveAgentReference("codex", mainPath), "/a7k2m9/main/codex");
            assert.equal(resolveAgentReference("impl/test", mainPath), "/a7k2m9/main/impl/test");
            assert.equal(resolveAgentReference("a/b/c", childPath), "/a7k2m9/main/impl/a/b/c");
            assert.equal(resolveAgentReference("  codex  ", mainPath), "/a7k2m9/main/codex");
        });

        it("resolves absolute same-session and cross-session paths", () => {
            assert.equal(resolveAgentReference("/a7k2m9/main", grandChildPath), "/a7k2m9/main");
            assert.equal(
                resolveAgentReference("/a7k2m9/main/reviewer", childPath),
                "/a7k2m9/main/reviewer",
            );
            assert.equal(resolveAgentReference("/b3x9q1/main", mainPath), "/b3x9q1/main");
            assert.equal(
                resolveAgentReference("/b3x9q1/main/worker/sub", childPath),
                "/b3x9q1/main/worker/sub",
            );
        });

        it("rejects traversal, empty refs, and invalid paths", () => {
            for (const badRef of [
                "",
                "   ",
                "../sibling",
                "impl/../other",
                "impl/..",
                "./child",
                "impl/./test",
                "impl//test",
                "impl/",
                "/a7k2m9/main/../other",
                "/a7k2m9/notmain",
                "/bad/main",
            ]) {
                assert.throws(
                    () => resolveAgentReference(badRef, childPath),
                    `Expected reference "${badRef}" to throw`,
                );
            }

            assert.throws(() => resolveAgentReference("codex", "/invalid/path"));
        });
    });

    describe("isPathWithinSession", () => {
        it("checks whether a valid path belongs to the given session", () => {
            assert.equal(isPathWithinSession("/a7k2m9/main", "a7k2m9"), true);
            assert.equal(isPathWithinSession("/a7k2m9/main/codex/sub", "a7k2m9"), true);
            assert.equal(isPathWithinSession("/b3x9q1/main", "a7k2m9"), false);
            assert.equal(isPathWithinSession("/a7k2m9/notmain", "a7k2m9"), false);
            assert.equal(isPathWithinSession("invalid", "a7k2m9"), false);
            assert.equal(isPathWithinSession("/a7k2m9/main", "bad"), false);
        });
    });

    describe("isDescendantPath", () => {
        it("checks strict descendant relationships safely", () => {
            assert.equal(isDescendantPath("/a7k2m9/main/codex", "/a7k2m9/main"), true);
            assert.equal(isDescendantPath("/a7k2m9/main/codex/sub", "/a7k2m9/main"), true);
            assert.equal(isDescendantPath("/a7k2m9/main/codex/sub", "/a7k2m9/main/codex"), true);

            assert.equal(isDescendantPath("/a7k2m9/main", "/a7k2m9/main"), false);
            assert.equal(isDescendantPath("/a7k2m9/main/codex", "/a7k2m9/main/codex"), false);
            assert.equal(isDescendantPath("/a7k2m9/main", "/a7k2m9/main/codex"), false);
            assert.equal(isDescendantPath("/a7k2m9/main/codex-2", "/a7k2m9/main/codex"), false);
            assert.equal(isDescendantPath("/b3x9q1/main/codex", "/a7k2m9/main"), false);
            assert.equal(isDescendantPath("invalid", "/a7k2m9/main"), false);
            assert.equal(isDescendantPath("/a7k2m9/main/codex", "invalid"), false);
        });
    });
});
