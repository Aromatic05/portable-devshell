import assert from "node:assert/strict";
import test from "node:test";

import {
    EXTENSION_API_VERSION,
    EXTENSION_CAPABILITY_IDS,
    EXTENSION_MANIFEST_SCHEMA_VERSION,
    parseExtensionManifest,
    satisfiesExtensionVersionRange,
} from "../../src/index.ts";

const base = {
    activation: "lazy" as const,
    apiVersion: EXTENSION_API_VERSION,
    capabilities: [] as string[],
    entry: "extension.mjs",
    id: "example",
    name: "Example",
    schemaVersion: EXTENSION_MANIFEST_SCHEMA_VERSION,
    version: "1.0.0",
};

test("Extension manifest accepts only the resource capability taxonomy and static point declarations", () => {
    assert.deepEqual(
        parseExtensionManifest({
            ...base,
            capabilities: EXTENSION_CAPABILITY_IDS.filter(
                (capability) => capability !== "config.core",
            ),
            extensions: {
                "capability.objects": [
                    {
                        id: "example",
                        summary: "Run the example",
                        title: "Example",
                    },
                ],
                "web.applications": [{ id: "example", title: "Example" }],
            },
            hostDependencies: { "@modelcontextprotocol/client": "^2.0.0" },
        }),
        {
            ...base,
            capabilities: [
                "artifacts",
                "assets",
                "context.observe",
                "database",
                "instance.events.publish",
                "instance.manage",
                "instance.observe",
                "objects",
                "processes",
                "secrets",
                "toolcall.history",
                "worker.delegate",
                "worker.execute",
                "worker.process",
            ],
            extensions: {
                "capability.objects": [
                    {
                        id: "example",
                        summary: "Run the example",
                        title: "Example",
                    },
                ],
                "web.applications": [{ id: "example", title: "Example" }],
            },
            hostDependencies: { "@modelcontextprotocol/client": "^2.0.0" },
        },
    );
});

test("Extension manifest keeps owned Config separate from scoped config.core authority", () => {
    const config = {
        coreAccess: { "mcp.publicBaseUrl": "read" },
        default: { enabled: false },
        schema: {
            additionalProperties: false,
            properties: { enabled: { type: "boolean" } },
            required: ["enabled"],
            type: "object",
        },
    };

    assert.deepEqual(
        parseExtensionManifest({
            ...base,
            capabilities: ["config.core"],
            config,
        }).config,
        config,
    );
    assert.deepEqual(
        parseExtensionManifest({
            ...base,
            capabilities: ["config.core"],
            config: { coreAccess: { "mcp.listenPort": "read" } },
        }).config,
        { coreAccess: { "mcp.listenPort": "read" } },
    );
    assert.deepEqual(
        parseExtensionManifest({
            ...base,
            config: {
                default: { enabled: false },
                schema: { type: "object" },
            },
        }).capabilities,
        [],
    );
    assert.throws(
        () =>
            parseExtensionManifest({
                ...base,
                config: { coreAccess: { "mcp.listenPort": "read" } },
            }),
        /must be declared together/u,
    );
    assert.throws(
        () =>
            parseExtensionManifest({
                ...base,
                capabilities: ["config.core"],
            }),
        /must be declared together/u,
    );
    assert.throws(
        () =>
            parseExtensionManifest({
                ...base,
                config: { default: false, schema: true },
            }),
        /config\.default/u,
    );
    assert.throws(
        () =>
            parseExtensionManifest({
                ...base,
                config: { default: {}, schema: [] },
            }),
        /config\.schema/u,
    );
    assert.throws(
        () =>
            parseExtensionManifest({
                ...base,
                config: { default: {}, extra: true, schema: true },
            }),
        /Unknown Extension manifest field/u,
    );
    assert.throws(
        () => parseExtensionManifest({ ...base, config: { default: {} } }),
        /config\.schema/u,
    );
    assert.throws(
        () =>
            parseExtensionManifest({
                ...base,
                config: { coreAccess: { mcp: "read" } },
            }),
        /access path/u,
    );
    assert.throws(
        () =>
            parseExtensionManifest({
                ...base,
                config: { coreAccess: { "mcp.listenPort": "write" } },
            }),
        /must be read or read-write/u,
    );
    assert.throws(
        () => parseExtensionManifest({ ...base, config: { coreAccess: {} } }),
        /must not be empty/u,
    );
});

test("worker.delegate and worker.execute are independent controlled Worker capabilities", () => {
    assert.deepEqual(
        parseExtensionManifest({ ...base, capabilities: ["worker.delegate"] }).capabilities,
        ["worker.delegate"],
    );
    assert.deepEqual(
        parseExtensionManifest({ ...base, capabilities: ["worker.execute"] }).capabilities,
        ["worker.execute"],
    );
});

test("Extension manifest rejects the retired v4 capability names", () => {
    for (const capability of [
        "contextRuntime",
        "delegatedWorkers",
        "instanceRuntime",
        "instances",
        "toolCallHistory",
        "workers",
    ]) {
        assert.throws(
            () => parseExtensionManifest({ ...base, capabilities: [capability] }),
            /Unknown Extension capability/u,
        );
    }
});

test("Extension manifest always requires activation regardless of schema version", () => {
    assert.equal(parseExtensionManifest({ ...base, activation: "eager" }).activation, "eager");
    assert.throws(() => parseExtensionManifest({ ...base, activation: "startup" }), /activation/u);
    const { activation: _activation, ...withoutActivation } = base;
    assert.throws(() => parseExtensionManifest(withoutActivation), /activation/u);
    assert.throws(
        () =>
            parseExtensionManifest({
                ...withoutActivation,
                schemaVersion: EXTENSION_MANIFEST_SCHEMA_VERSION,
            }),
        /activation/u,
    );
});

test("lazy manifest idle eviction is explicit and requires the compatible schema", () => {
    assert.equal(
        parseExtensionManifest({ ...base, activation: "lazy", idleTimeoutMs: 5000 }).idleTimeoutMs,
        5000,
    );
    assert.equal(parseExtensionManifest(base).idleTimeoutMs, undefined);
    for (const idleTimeoutMs of [0, -1, 1.5, Infinity, 0x8000_0000, "5000"]) {
        assert.throws(
            () => parseExtensionManifest({ ...base, activation: "lazy", idleTimeoutMs }),
            /idleTimeoutMs/u,
        );
    }
    assert.throws(
        () => parseExtensionManifest({ ...base, activation: "eager", idleTimeoutMs: 5000 }),
        /idleTimeoutMs/u,
    );
    assert.throws(
        () =>
            parseExtensionManifest({
                ...base,
                schemaVersion: "1.1.0",
                activation: "lazy",
                idleTimeoutMs: 5000,
            }),
        /schemaVersion/u,
    );
});

test("Extension manifest does not preserve the unreleased v2 or contribution-as-capability ABI", () => {
    assert.throws(() => parseExtensionManifest({ ...base, apiVersion: 2 }), /apiVersion/u);
    for (const capability of [
        "command",
        "rpc",
        "web",
        "worker",
        "child-process",
        "instance-lifecycle",
        "comment",
    ]) {
        assert.throws(
            () => parseExtensionManifest({ ...base, capabilities: [capability] }),
            /Unknown Extension capability/u,
        );
    }
});

test("Extension manifest rejects invalid ids, escaping entry paths and duplicate capabilities", () => {
    assert.throws(() => parseExtensionManifest({ ...base, id: "Bad_ID" }), /id/u);
    assert.throws(() => parseExtensionManifest({ ...base, entry: "../escape.mjs" }), /entry/u);
    assert.throws(
        () =>
            parseExtensionManifest({
                ...base,
                capabilities: ["assets", "assets"],
            }),
        /duplicate/u,
    );
});

test("Extension manifest validates Extension Point identities while preserving point-specific declaration ids", () => {
    assert.throws(
        () =>
            parseExtensionManifest({
                ...base,
                extensions: { cli: [{ id: "example" }] },
            }),
        /Extension Point id/u,
    );
    assert.equal(
        parseExtensionManifest({
            ...base,
            extensions: { "capability.objects": [{ id: "progress_report" }] },
        }).extensions["capability.objects"]?.[0]?.id,
        "progress_report",
    );
    assert.throws(
        () =>
            parseExtensionManifest({
                ...base,
                extensions: {
                    "capability.objects": [{ id: "example" }, { id: "example" }],
                },
            }),
        /duplicate ids/u,
    );
    assert.throws(
        () =>
            parseExtensionManifest({
                ...base,
                extensions: { "capability.objects": { id: "example" } },
            }),
        /must be an array/u,
    );
});

test("Extension manifest defaults extensions and hostDependencies to empty collections", () => {
    assert.deepEqual(parseExtensionManifest(base).extensions, {});
    assert.deepEqual(parseExtensionManifest(base).hostDependencies, {});
});

test("Extension manifest accepts compatible same-major string versions and rejects legacy integers", () => {
    const [apiMajor, apiMinor] = EXTENSION_API_VERSION.split(".").map(Number);
    const [schemaMajor, schemaMinor] = EXTENSION_MANIFEST_SCHEMA_VERSION.split(".").map(Number);
    assert.equal(
        parseExtensionManifest({
            ...base,
            apiVersion: `${apiMajor}.0.0`,
            schemaVersion: `${schemaMajor}.0.0`,
        }).apiVersion,
        `${apiMajor}.0.0`,
    );
    assert.throws(() => parseExtensionManifest({ ...base, apiVersion: apiMajor }), /apiVersion/u);
    assert.throws(
        () => parseExtensionManifest({ ...base, schemaVersion: schemaMajor }),
        /schemaVersion/u,
    );
    assert.throws(
        () =>
            parseExtensionManifest({
                ...base,
                apiVersion: `${apiMajor}.${apiMinor + 1}.0`,
            }),
        /apiVersion/u,
    );
    assert.throws(
        () =>
            parseExtensionManifest({
                ...base,
                apiVersion: `${apiMajor + 1}.0.0`,
            }),
        /apiVersion/u,
    );
    assert.throws(
        () =>
            parseExtensionManifest({
                ...base,
                schemaVersion: `${schemaMajor}.${schemaMinor + 1}.0`,
            }),
        /schemaVersion/u,
    );
});

test("Extension manifest rejects unknown fields and unsupported schema versions", () => {
    assert.throws(() => parseExtensionManifest({ ...base, extra: true }), /Unknown/u);
    assert.throws(
        () =>
            parseExtensionManifest({
                ...base,
                schemaVersion: "1.5.0",
            }),
        /schemaVersion/u,
    );
});

test("Extension manifest validates static secrets.slots declarations", () => {
    const manifest = parseExtensionManifest({
        ...base,
        capabilities: ["secrets"],
        schemaVersion: EXTENSION_MANIFEST_SCHEMA_VERSION,
        secrets: {
            slots: [
                {
                    key: "BRAVE_API_KEY",
                    optional: true,
                    summary: "Brave Search API key",
                    visibility: "model-hidden",
                },
            ],
        },
    });
    assert.deepEqual(manifest.secrets, {
        slots: [
            {
                key: "BRAVE_API_KEY",
                optional: true,
                summary: "Brave Search API key",
                visibility: "model-hidden",
            },
        ],
    });
    assert.throws(
        () =>
            parseExtensionManifest({
                ...base,
                schemaVersion: EXTENSION_MANIFEST_SCHEMA_VERSION,
                secrets: {
                    slots: [
                        { key: "DUP", summary: "one" },
                        { key: "DUP", summary: "two" },
                    ],
                },
            }),
        /duplicate key/u,
    );
});

test("Extension manifest validates extensionDependencies and optionalExtensionDependencies", () => {
    const manifest = parseExtensionManifest({
        ...base,
        capabilities: ["objects"],
        extensionDependencies: {
            core: "^1.0.0",
        },
        optionalExtensionDependencies: {
            browser: "^0.1.0",
        },
        schemaVersion: EXTENSION_MANIFEST_SCHEMA_VERSION,
    });
    assert.deepEqual(manifest.extensionDependencies, { core: "^1.0.0" });
    assert.deepEqual(manifest.optionalExtensionDependencies, {
        browser: "^0.1.0",
    });
    assert.throws(
        () =>
            parseExtensionManifest({
                ...base,
                extensionDependencies: { [base.id]: "^1.0.0" },
                schemaVersion: EXTENSION_MANIFEST_SCHEMA_VERSION,
            }),
        /self-dependency/u,
    );
    assert.throws(
        () =>
            parseExtensionManifest({
                ...base,
                extensionDependencies: { browser: "^0.1.0" },
                optionalExtensionDependencies: { browser: "^0.1.0" },
                schemaVersion: EXTENSION_MANIFEST_SCHEMA_VERSION,
            }),
        /both extensionDependencies and optionalExtensionDependencies/u,
    );
    assert.throws(
        () =>
            parseExtensionManifest({
                ...base,
                extensionDependencies: { browser: ">=0.1.0" },
                schemaVersion: EXTENSION_MANIFEST_SCHEMA_VERSION,
            }),
        /version range/u,
    );
});

test("Extension manifest validates host dependency package roots and version ranges", () => {
    assert.throws(
        () =>
            parseExtensionManifest({
                ...base,
                hostDependencies: { "@portable-devshell/control": "*" },
            }),
        /internal packages/u,
    );
    assert.throws(
        () =>
            parseExtensionManifest({
                ...base,
                hostDependencies: { "smol-toml/parser": "*" },
            }),
        /host dependency/u,
    );
    assert.throws(
        () =>
            parseExtensionManifest({
                ...base,
                hostDependencies: { "smol-toml": ">=1.0.0" },
            }),
        /version range/u,
    );
    assert.throws(
        () =>
            parseExtensionManifest({
                ...base,
                hostDependencies: ["smol-toml"],
            }),
        /map package roots to version ranges/u,
    );
});

test("Extension host dependency ranges use the frozen exact caret and tilde rules", () => {
    assert.equal(satisfiesExtensionVersionRange("2.0.0", "*"), true);
    assert.equal(satisfiesExtensionVersionRange("2.0.0", "2.0.0"), true);
    assert.equal(satisfiesExtensionVersionRange("2.0.1", "2.0.0"), false);
    assert.equal(satisfiesExtensionVersionRange("2.8.0", "^2.0.0"), true);
    assert.equal(satisfiesExtensionVersionRange("3.0.0", "^2.0.0"), false);
    assert.equal(satisfiesExtensionVersionRange("2.0.9", "~2.0.0"), true);
    assert.equal(satisfiesExtensionVersionRange("2.1.0", "~2.0.0"), false);
    assert.equal(satisfiesExtensionVersionRange("0.4.9", "^0.4.0"), true);
    assert.equal(satisfiesExtensionVersionRange("0.5.0", "^0.4.0"), false);
    assert.equal(satisfiesExtensionVersionRange("0.0.4", "^0.0.4"), true);
    assert.equal(satisfiesExtensionVersionRange("0.0.5", "^0.0.4"), false);
});

test("Extension manifest validates strict x.y.z semver for version", () => {
    assert.equal(parseExtensionManifest({ ...base, version: "0.0.0" }).version, "0.0.0");
    assert.equal(parseExtensionManifest({ ...base, version: "2.14.3" }).version, "2.14.3");
    for (const version of [
        "",
        "1.0",
        "v1.0.0",
        "1.0.0-alpha.1",
        "1.0.0+build.1",
        "01.0.0",
        "1.0.0 ",
        100,
    ]) {
        assert.throws(
            () => parseExtensionManifest({ ...base, version }),
            /Extension manifest version must be an x\.y\.z version string/u,
        );
    }
});
