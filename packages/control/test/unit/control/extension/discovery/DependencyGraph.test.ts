import assert from "node:assert/strict";
import test from "node:test";

import {
    EXTENSION_API_VERSION,
    EXTENSION_MANIFEST_SCHEMA_VERSION,
    type ExtensionManifest,
} from "@portable-devshell/extension";

import {
    assertNoDependencyCycle,
    assertStrongDependenciesSatisfied,
    assertUpgradePreservesDependents,
    listDirectStrongDependents,
    resolveCascadeDisableOrder,
    resolveStartupDependencyPlan,
} from "../../../../../src/extension/discovery/DependencyGraph.ts";

function makeManifest(
    id: string,
    options: {
        extensionDependencies?: Record<string, string>;
        optionalExtensionDependencies?: Record<string, string>;
        version?: string;
    } = {},
): ExtensionManifest {
    return {
        activation: "lazy",
        apiVersion: EXTENSION_API_VERSION,
        capabilities: [],
        entry: "index.mjs",
        ...(options.extensionDependencies === undefined
            ? {}
            : { extensionDependencies: options.extensionDependencies }),
        extensions: {},
        hostDependencies: {},
        id,
        name: id,
        ...(options.optionalExtensionDependencies === undefined
            ? {}
            : {
                  optionalExtensionDependencies:
                      options.optionalExtensionDependencies,
              }),
        schemaVersion: EXTENSION_MANIFEST_SCHEMA_VERSION,
        version: options.version ?? "1.0.0",
    };
}

test("assertNoDependencyCycle detects direct and transitive cycles across strong and optional edges", () => {
    const valid = new Map<string, ExtensionManifest>([
        ["a", makeManifest("a", { extensionDependencies: { b: "^1.0.0" } })],
        [
            "b",
            makeManifest("b", {
                optionalExtensionDependencies: { c: "^1.0.0" },
            }),
        ],
        ["c", makeManifest("c")],
    ]);
    assert.doesNotThrow(() => assertNoDependencyCycle(valid));

    const cyclic = new Map<string, ExtensionManifest>([
        ["a", makeManifest("a", { extensionDependencies: { b: "^1.0.0" } })],
        [
            "b",
            makeManifest("b", {
                optionalExtensionDependencies: { c: "^1.0.0" },
            }),
        ],
        ["c", makeManifest("c", { extensionDependencies: { a: "^1.0.0" } })],
    ]);
    assert.throws(
        () => assertNoDependencyCycle(cyclic),
        /circular extension dependency: a -> b -> c -> a/u,
    );
});

test("assertStrongDependenciesSatisfied enforces presence and semver compatibility", () => {
    const active = new Map<string, ExtensionManifest>([
        ["browser", makeManifest("browser", { version: "1.2.0" })],
    ]);
    assert.doesNotThrow(() =>
        assertStrongDependenciesSatisfied(
            "web",
            makeManifest("web", {
                extensionDependencies: { browser: "^1.0.0" },
            }),
            active,
        ),
    );
    assert.throws(
        () =>
            assertStrongDependenciesSatisfied(
                "web",
                makeManifest("web", {
                    extensionDependencies: { missing: "^1.0.0" },
                }),
                active,
            ),
        /requires enabled Extension missing/u,
    );
    assert.throws(
        () =>
            assertStrongDependenciesSatisfied(
                "web",
                makeManifest("web", {
                    extensionDependencies: { browser: "^2.0.0" },
                }),
                active,
            ),
        /requires Extension browser matching \^2\.0\.0, found 1\.2\.0/u,
    );
});

test("assertUpgradePreservesDependents blocks breaking upgrades for strong dependents only", () => {
    const active = new Map<string, ExtensionManifest>([
        ["provider", makeManifest("provider", { version: "1.0.0" })],
        [
            "strong-consumer",
            makeManifest("strong-consumer", {
                extensionDependencies: { provider: "^1.0.0" },
            }),
        ],
        [
            "optional-consumer",
            makeManifest("optional-consumer", {
                optionalExtensionDependencies: { provider: "^1.0.0" },
            }),
        ],
    ]);
    assert.doesNotThrow(() =>
        assertUpgradePreservesDependents(
            "provider",
            makeManifest("provider", { version: "1.5.0" }),
            active,
        ),
    );
    assert.throws(
        () =>
            assertUpgradePreservesDependents(
                "provider",
                makeManifest("provider", { version: "2.0.0" }),
                active,
            ),
        /incompatible with enabled dependent strong-consumer/u,
    );

    const optionalOnly = new Map<string, ExtensionManifest>([
        ["provider", makeManifest("provider", { version: "1.0.0" })],
        [
            "optional-consumer",
            makeManifest("optional-consumer", {
                optionalExtensionDependencies: { provider: "^1.0.0" },
            }),
        ],
    ]);
    assert.doesNotThrow(() =>
        assertUpgradePreservesDependents(
            "provider",
            makeManifest("provider", { version: "2.0.0" }),
            optionalOnly,
        ),
    );
});

test("resolveCascadeDisableOrder returns transitive strong dependents in reverse topological order", () => {
    const active = new Map<string, ExtensionManifest>([
        ["base", makeManifest("base")],
        [
            "mid",
            makeManifest("mid", { extensionDependencies: { base: "^1.0.0" } }),
        ],
        [
            "top",
            makeManifest("top", { extensionDependencies: { mid: "^1.0.0" } }),
        ],
        [
            "opt",
            makeManifest("opt", {
                optionalExtensionDependencies: { base: "^1.0.0" },
            }),
        ],
    ]);
    assert.deepEqual(listDirectStrongDependents("base", active), ["mid"]);
    assert.deepEqual(resolveCascadeDisableOrder("base", active), [
        "top",
        "mid",
        "base",
    ]);
});

test("resolveStartupDependencyPlan isolates cyclic and unsatisfied subgraphs and orders healthy nodes topologically", () => {
    const manifests = new Map<string, ExtensionManifest>([
        [
            "alpha",
            makeManifest("alpha", {
                extensionDependencies: { beta: "^1.0.0" },
            }),
        ],
        [
            "beta",
            makeManifest("beta", {
                extensionDependencies: { gamma: "^1.0.0" },
            }),
        ],
        ["gamma", makeManifest("gamma")],
        [
            "optional-only",
            makeManifest("optional-only", {
                optionalExtensionDependencies: { absent: "^1.0.0" },
            }),
        ],
        [
            "broken-leaf",
            makeManifest("broken-leaf", {
                extensionDependencies: { absent: "^1.0.0" },
            }),
        ],
        [
            "broken-parent",
            makeManifest("broken-parent", {
                extensionDependencies: { "broken-leaf": "^1.0.0" },
            }),
        ],
        [
            "cycle-a",
            makeManifest("cycle-a", {
                extensionDependencies: { "cycle-b": "^1.0.0" },
            }),
        ],
        [
            "cycle-b",
            makeManifest("cycle-b", {
                extensionDependencies: { "cycle-a": "^1.0.0" },
            }),
        ],
    ]);

    const plan = resolveStartupDependencyPlan(manifests);
    assert.deepEqual(plan.order, ["gamma", "beta", "alpha", "optional-only"]);
    assert.deepEqual([...plan.failures.keys()].sort(), [
        "broken-leaf",
        "broken-parent",
        "cycle-a",
        "cycle-b",
    ]);
});
