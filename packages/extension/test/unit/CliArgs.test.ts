import assert from "node:assert/strict";
import test from "node:test";

import {
    extractGnuOptions,
    parseGnuArgs,
    resolveCliInstance,
} from "../../src/domain/cli.js";

test("parseGnuArgs permutes flags before, between, and after positionals", () => {
    const schema = {
        domain: { multiple: true, type: "string" as const },
        limit: { short: "n", type: "string" as const },
        verbose: { short: "v", type: "boolean" as const },
    };

    const a = parseGnuArgs(["-v", "hello", "--limit", "5", "world", "--domain=a.com", "--domain", "b.com"], schema);
    assert.deepEqual(a.positionals, ["hello", "world"]);
    assert.equal(a.values.verbose, true);
    assert.equal(a.values.limit, "5");
    assert.deepEqual(a.values.domain, ["a.com", "b.com"]);

    const b = parseGnuArgs(["hello", "world", "--", "--limit", "9"], schema);
    assert.deepEqual(b.positionals, ["hello", "world", "--limit", "9"]);
    assert.equal(b.values.limit, undefined);

    assert.throws(
        () => parseGnuArgs(["--bogus", "hello"], schema),
        /Unknown option/u,
    );
});

test("extractGnuOptions extracts shared options from any position and preserves subcommand flags", () => {
    const schema = {
        help: { short: "h", type: "boolean" as const },
        instance: { short: "i", type: "string" as const },
        profile: { short: "p", type: "string" as const },
    };

    const leading = extractGnuOptions(["--instance", "local", "doctor"], schema);
    assert.equal(leading.values.instance, "local");
    assert.deepEqual(leading.rest, ["doctor"]);

    const trailing = extractGnuOptions(["doctor", "--instance=local"], schema);
    assert.equal(trailing.values.instance, "local");
    assert.deepEqual(trailing.rest, ["doctor"]);

    const mixed = extractGnuOptions(
        ["open", "https://example.com", "--headed", "-pwork", "-i", "local", "--", "--instance", "literal"],
        schema,
    );
    assert.equal(mixed.values.instance, "local");
    assert.equal(mixed.values.profile, "work");
    assert.deepEqual(mixed.rest, [
        "open",
        "https://example.com",
        "--headed",
        "--",
        "--instance",
        "literal",
    ]);

    assert.throws(
        () => extractGnuOptions(["--instance", "a", "--instance", "b", "status"], schema),
        /Duplicate --instance/u,
    );
});

test("resolveCliInstance resolves explicit flag, defaultInstance, and actionable ambiguity errors", () => {
    assert.equal(
        resolveCliInstance({ command: "web", defaultInstance: "local-pc", flag: "remote-1" }),
        "remote-1",
    );
    assert.equal(
        resolveCliInstance({ command: "web", defaultInstance: "local-pc" }),
        "local-pc",
    );
    assert.equal(
        resolveCliInstance({ boundInstance: "worker-a", command: "web" }),
        "worker-a",
    );
    assert.throws(
        () => resolveCliInstance({ boundInstance: "worker-a", command: "web", flag: "other" }),
        /binds to its current instance; omit --instance/u,
    );
    assert.throws(
        () =>
            resolveCliInstance({
                availableInstances: ["box-a", "box-b"],
                command: "web",
            }),
        /Multiple instances available \(box-a, box-b\)/u,
    );
    assert.throws(
        () => resolveCliInstance({ availableInstances: [], command: "web" }),
        /No default instance available/u,
    );
    assert.throws(
        () =>
            resolveCliInstance({
                availableInstances: ["box-a", "box-b"],
                command: "web",
                invalidDefaultInstance: "missing-local",
            }),
        /Configured control\.defaultInstance "missing-local" is disabled or does not exist/u,
    );
    assert.equal(
        resolveCliInstance({
            availableInstances: ["box-a", "box-b"],
            command: "web",
            flag: "box-b",
            invalidDefaultInstance: "missing-local",
        }),
        "box-b",
    );
});
