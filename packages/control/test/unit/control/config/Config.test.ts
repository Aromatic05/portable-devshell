import assert from "node:assert/strict";
import { access, readFile, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ControlConfigStore } from "../../../../src/config/store/index.ts";
import { ConfigBatchEditor } from "../../../../src/config/editor/Batch.ts";
import { ConfigEngine } from "../../../../src/config/engine/index.ts";
import { ControlConfigValidator } from "../../../../src/config/engine/Validator.ts";
import { ControlGlobalTomlDocument } from "../../../../src/config/store/document/Global.ts";
import { ControlInstanceTomlDocument } from "../../../../src/config/store/document/Instance.ts";
import { ControlConfigTomlCodec } from "../../../../src/config/store/TomlCodec.ts";
import { normalizeInstanceCreateDraft } from "../../../../src/instance/editor/create/Config.ts";
import { createDefaultControlConfig } from "@portable-devshell/shared";
import {
    ControlPathHome,
    deriveLegacyInstanceUuid,
    normalizeConfigGlobalDraft,
    normalizeConfigInstanceDraft,
    parseConfigInstanceDraft,
    resolveEffectiveInstanceId,
} from "@portable-devshell/shared";
import { createTestTempDirectory } from "../../../../../../test/TestTempDirectory.ts";

const fixturesDir = fileURLToPath(
    new URL("../../../fixtures/", import.meta.url),
);
const toml = new ControlConfigTomlCodec();
const globalDocument = new ControlGlobalTomlDocument();
const instanceDocument = new ControlInstanceTomlDocument();

async function assertRetiredConfigRejected(options: {
    globalSource?: string;
    instanceName?: string;
    instanceSource?: string;
}): Promise<void> {
    const homeDirectory = await createTestTempDirectory("control-legacy");
    try {
        const paths = new ControlPathHome(homeDirectory);
        const configFile = options.instanceName === undefined
            ? paths.configFile
            : paths.instanceConfigFile(options.instanceName);
        const source = options.globalSource ?? options.instanceSource;
        if (source === undefined) throw new Error("missing Config rejection fixture");
        if (options.instanceName !== undefined) {
            await writeFileWithParents(paths.configFile, await readFixture("config-valid.toml"));
            // A malformed/retired Instance must remain inert and untouched,
            // but must not prevent other current Instances from starting.
            const valid = normalizeConfigInstanceDraft({
                enabled: true, name: "current-instance", provider: "local",
            });
            await writeFileWithParents(
                paths.instanceConfigFile(valid.name),
                toml.encode(instanceDocument.encode(valid)),
            );
        }
        await writeFileWithParents(configFile, source);
        if (options.instanceName !== undefined) {
            const config = await new ControlConfigStore().readOrCreate(homeDirectory);
            assert.equal(config.instances.some((entry) =>
                entry.name === options.instanceName), false,
            "retired Instance must not silently inherit current authority");
            assert.ok(config.instances.some((entry) =>
                entry.name === "current-instance"),
            "unrelated valid Instance must remain available");
        } else {
            await assert.rejects(
                new ControlConfigStore().readOrCreate(homeDirectory),
                (error: unknown) => {
                    assert.equal((error as { code?: string }).code, "control.configParseFailed");
                    assert.equal(
                        (error as { details?: { fieldPath?: string } }).details?.fieldPath,
                        "version",
                    );
                    return true;
                },
            );
        }
        assert.equal(await readFile(configFile, "utf8"), source);
    } finally {
        await rm(homeDirectory, { force: true, recursive: true });
    }
}

test("readOrCreate persists a private control config", async () => {
    const homeDirectory = await createTestTempDirectory("control-home");

    try {
        await new ControlConfigStore().readOrCreate(homeDirectory);
        const paths = new ControlPathHome(homeDirectory);

        await access(paths.configFile);
        if (process.platform !== "win32") {
            assert.equal((await stat(paths.configFile)).mode & 0o777, 0o600);
            assert.equal(
                (await stat(paths.controlHomeDir)).mode & 0o777,
                0o700,
            );
        }
    } finally {
        await rm(homeDirectory, { force: true, recursive: true });
    }
});

test("valid global and instance documents are assembled into canonical config", async () => {
    const homeDirectory = await createTestTempDirectory("control-home");

    try {
        const paths = new ControlPathHome(homeDirectory);
        await writeFileWithParents(
            paths.configFile,
            await readFixture("config-valid.toml"),
        );
        await writeFileWithParents(
            paths.instanceConfigFile("demo-local"),
            encodeInstance(createInstanceConfig()),
        );

        const config = await new ControlConfigStore().readOrCreate(
            homeDirectory,
        );
        const instance = config.instances[0];
        assert.equal(instance?.name, "demo-local");
        assert.equal(instance?.mcp.path, "/demo-local/mcp");
        assert.equal(instance?.extensions, undefined);
        assert.equal(instance?.logs?.maxBytes, 33_554_432);
        assert.equal(instance?.approvalPolicy?.rules?.[0]?.source, "mcp");
        assert.equal(instance?.security.mode, "workspace");
    } finally {
        await rm(homeDirectory, { force: true, recursive: true });
    }
});

test("instance TOML retires legacy extensions.model without error and omits it on encode", () => {
    const draft = instanceDocument.decode(toml.decode(`
version = 4
name = "legacy-ext"
provider = "local"
[extensions]
model = ["artifact", "instance"]
[mcp]
path = "/legacy-ext/mcp"
`));
    assert.equal(draft.extensions, undefined);
    const encoded = instanceDocument.encode(normalizeConfigInstanceDraft(draft));
    assert.equal("extensions" in encoded, false);
});

test("instance TOML v4 round-trips per-instance [extensions.<id>] toggles while retiring legacy model array", () => {
    const draft = instanceDocument.decode(toml.decode(`
version = 4
name = "toggle-ext"
provider = "local"
[extensions]
model = ["artifact"]
[extensions.artifact]
enabled = false
[extensions.browser]
enabled = true
[mcp]
path = "/toggle-ext/mcp"
`));
    assert.deepEqual(draft.extensions, {
        artifact: { enabled: false },
        browser: { enabled: true },
    });
    const normalized = normalizeConfigInstanceDraft(draft);
    assert.deepEqual(normalized.extensions, {
        artifact: { enabled: false },
        browser: { enabled: true },
    });
    const encoded = toml.encode(instanceDocument.encode(normalized));
    assert.match(encoded, /\[extensions\.artifact\]/u);
    assert.match(encoded, /enabled = false/u);
    assert.doesNotMatch(encoded, /\bmodel\s*=/u);
    const roundTripped = normalizeConfigInstanceDraft(
        instanceDocument.decode(toml.decode(encoded)),
    );
    assert.deepEqual(roundTripped.extensions, {
        artifact: { enabled: false },
        browser: { enabled: true },
    });
});

test("instance TOML retires the old selector without changing the existing MCP URL or auth", () => {
    const draft = instanceDocument.decode(toml.decode(`
version = 4
name = "chatgpt-local"
provider = "local"
[mcp]
contextMode = "openai-session"
path = "/chatgpt-local/mcp"
auth = "oauth2"
[mcp.oauth2]
resourceName = "existing-mcp"
`));
    const instance = normalizeConfigInstanceDraft(draft);
    assert.equal(instance.mcp.path, "/chatgpt-local/mcp");
    assert.equal(instance.mcp.auth.mode, "oauth2");
    assert.doesNotMatch(toml.encode(instanceDocument.encode(instance)), /contextMode/u);
});


test("instance TOML preserves Workspace feature enablement", () => {
    const instance = normalizeConfigInstanceDraft({
        name: "workspace-local",
        provider: "local",
        workspace: { enabled: false },
    });
    const encoded = toml.encode(instanceDocument.encode(instance));
    assert.match(encoded, /\[workspace\][\s\S]*enabled = false/u);
    assert.equal(
        instanceDocument.decode(toml.decode(encoded)).workspace?.enabled,
        false,
    );
});

test("instance TOML preserves inventory description and tags without version migration", () => {
    const instance = normalizeConfigInstanceDraft({
        description: "Primary production worker",
        name: "prod-web",
        provider: "local",
        tags: ["prod", "web", "prod"],
    });
    const encoded = toml.encode(instanceDocument.encode(instance));
    assert.match(encoded, /description = "Primary production worker"/u);
    assert.match(encoded, /tags = \[ "prod", "web" \]/u);
    const restored = normalizeConfigInstanceDraft(
        instanceDocument.decode(toml.decode(encoded)),
    );
    assert.equal(restored.description, "Primary production worker");
    assert.deepEqual(restored.tags, ["prod", "web"]);
});

test("global MCP model output budgets round-trip through TOML without a version migration", () => {
    const modelOutput = {
        defaultTokens: 8_000,
        maxTokens: 12_000,
        byTool: { bash_run: 4_000, file_read: 6_000 },
    };
    const global = normalizeConfigGlobalDraft({ mcp: { modelOutput } });
    const encoded = toml.encode(globalDocument.encode(global));
    assert.match(encoded, /\[mcp\.modelOutput\.byTool\]/u);
    const restored = globalDocument.decode(toml.decode(encoded));
    assert.deepEqual(restored.mcp?.modelOutput, modelOutput);
});

test("global v1 MCP auth cannot be loaded or silently upgraded", async () => {
    await assertRetiredConfigRejected({
        globalSource: [
            "version = 1", "[mcp]", "enabled = true",
            "[mcp.auth]", 'mode = "token"',
            'token = "0123456789abcdef0123456789abcdef"',
        ].join("\n"),
    });
});

test("retired instance v3 cannot regain default context authority or disable valid Instances", async () => {
    await assertRetiredConfigRejected({
        instanceName: "legacy-no-auth",
        instanceSource: toml.encode({
            enabled: true, mcp: { enabled: true },
            name: "legacy-no-auth", provider: "local", version: 3,
        }),
    });
});

test("retired instance v2 with workspace and MCP group policy is preserved but inactive", async () => {
    await assertRetiredConfigRejected({
        instanceName: "legacy-default",
        instanceSource: toml.encode({
            enabled: true,
            mcp: { enabled: true, tools: { capabilities: ["read"], groups: ["file", "todo"] } },
            name: "legacy-default", provider: "local", version: 2,
            workspace: "/tmp/legacy-default",
        }),
    });
});

test("retired instance v3 tool policy cannot silently gain current permissions", async () => {
    await assertRetiredConfigRejected({
        instanceName: "canonical-groups",
        instanceSource: toml.encode({
            enabled: true,
            mcp: { enabled: true, tools: { capabilities: ["read"], groups: ["file"] } },
            name: "canonical-groups", provider: "local", version: 3,
        }),
    });
});

test("global TOML round-trips the independent WebUI enable switch", () => {
    const config = normalizeConfigGlobalDraft({
        mcp: { enabled: false },
        web: { enabled: true },
    });

    const encoded = toml.encode(globalDocument.encode(config));
    assert.match(encoded, /\[web\]\nauth = "none"\nenabled = true/u);
    assert.equal(
        globalDocument.decode(toml.decode(encoded)).web?.enabled,
        true,
    );
});

test("fresh defaults use token approval while legacy global config keeps TUI approval", () => {
    assert.deepEqual(createDefaultControlConfig().mcp.oauth2, {
        approval: "token",
    });
    assert.deepEqual(normalizeConfigGlobalDraft({}).mcp.oauth2, {
        approval: "tui",
    });

    const token = "o".repeat(48);
    const config = normalizeConfigGlobalDraft({
        mcp: {
            oauth2: { approval: "token", token },
        },
    });
    const encoded = toml.encode(globalDocument.encode(config));
    assert.match(encoded, /\[mcp\.oauth2\]/u);
    assert.match(encoded, /approval = "token"/u);
    assert.match(encoded, new RegExp(`token = "${token}"`, "u"));

    const decoded = normalizeConfigGlobalDraft(
        globalDocument.decode(toml.decode(encoded)),
    );
    assert.deepEqual(decoded.mcp.oauth2, { approval: "token", token });
});

test("global MCP OAuth2 TUI approval never persists an approval token", () => {
    const config = normalizeConfigGlobalDraft({
        mcp: { oauth2: { approval: "tui" } },
    });
    const encoded = toml.encode(globalDocument.encode(config));

    assert.match(encoded, /\[mcp\.oauth2\]/u);
    assert.match(encoded, /approval = "tui"/u);
    assert.doesNotMatch(encoded, /\[mcp\.oauth2\][\s\S]*token =/u);
});

test("global TOML keeps direct artifact transfer opt-in", () => {
    assert.equal(
        normalizeConfigGlobalDraft({}).control.artifactDirectTransfer,
        false,
    );

    const config = normalizeConfigGlobalDraft({
        control: { artifactDirectTransfer: true },
    });
    const encoded = toml.encode(globalDocument.encode(config));
    assert.match(encoded, /\[control\]\nartifactDirectTransfer = true/u);
    const decoded = normalizeConfigGlobalDraft(
        globalDocument.decode(toml.decode(encoded)),
    );
    assert.equal(decoded.control.artifactDirectTransfer, true);
});

test("global TOML round-trips web token auth without leaking other modes", () => {
    const token = "a".repeat(48);
    const config = normalizeConfigGlobalDraft({
        web: { auth: "token", enabled: true, token },
    });

    const encoded = toml.encode(globalDocument.encode(config));
    assert.match(encoded, /auth = "token"/u);
    assert.match(encoded, new RegExp(`token = "${token}"`, "u"));
    assert.doesNotMatch(encoded, /\[web\.oauth2\]/u);

    const decoded = normalizeConfigGlobalDraft(
        globalDocument.decode(toml.decode(encoded)),
    );
    assert.deepEqual(decoded.web.auth, { mode: "token", token });
});

test("global TOML round-trips web oauth2 auth with a flat web.oauth2 table", () => {
    const config = normalizeConfigGlobalDraft({
        web: {
            auth: "oauth2",
            enabled: true,
            oauth2: {
                documentationUrl: "https://docs.example.com/web",
                requiredScopes: ["web", "admin"],
                resourceName: "aromatic-web",
            },
        },
    });

    const encoded = toml.encode(globalDocument.encode(config));
    assert.match(encoded, /auth = "oauth2"/u);
    assert.match(encoded, /\[web\.oauth2\]/u);
    assert.match(encoded, /resourceName = "aromatic-web"/u);
    assert.doesNotMatch(encoded, /token = /u);

    const decoded = normalizeConfigGlobalDraft(
        globalDocument.decode(toml.decode(encoded)),
    );
    assert.deepEqual(decoded.web.auth, {
        mode: "oauth2",
        oauth2: {
            documentationUrl: "https://docs.example.com/web",
            requiredScopes: ["web", "admin"],
            resourceName: "aromatic-web",
        },
    });
});

test("instance alerts survive Control config persistence", async () => {
    const homeDirectory = await createTestTempDirectory("control-alerts");
    const alerts = {
        intervalMs: 2_000,
        maxUncommittedChanges: 7,
        scripts: [
            {
                command: ["check-workspace", "--json"],
                id: "workspace",
                timeoutMs: 3_000,
            },
        ],
        workerMemoryBytes: 536_870_912,
    };
    const config = createDefaultControlConfig();
    config.instances = [{ ...createInstanceConfig(), alerts }];

    try {
        const store = new ControlConfigStore();
        await store.write(config, homeDirectory);
        const loaded = await store.readOrCreate(homeDirectory);

        assert.deepEqual(loaded.instances[0]?.alerts, alerts);
    } finally {
        await rm(homeDirectory, { force: true, recursive: true });
    }
});

test("global TOML decode rejects web token residual alongside auth=none", () => {
    assert.throws(() =>
        globalDocument.decode(
            toml.decode(
                [
                    "version = 2",
                    "[web]",
                    'auth = "none"',
                    `token = "${"a".repeat(48)}"`,
                ].join("\n"),
            ),
        ),
    );
});

test("invalid TOML field type is reported with file and structural path", async () => {
    const homeDirectory = await createTestTempDirectory("control-home");

    try {
        const paths = new ControlPathHome(homeDirectory);
        await writeFileWithParents(
            paths.configFile,
            await readFixture("config-invalid.toml"),
        );

        await assert.rejects(
            new ControlConfigStore().readOrCreate(homeDirectory),
            (error: unknown) => {
                assert.equal(
                    (error as { code?: string }).code,
                    "control.configParseFailed",
                );
                assert.equal(
                    (
                        error as {
                            details?: {
                                configFile?: string;
                                fieldPath?: string;
                            };
                        }
                    ).details?.configFile,
                    paths.configFile,
                );
                assert.equal(
                    (error as { details?: { fieldPath?: string } }).details
                        ?.fieldPath,
                    "mcp.listenPort",
                );
                return true;
            },
        );
    } finally {
        await rm(homeDirectory, { force: true, recursive: true });
    }
});

test("explicitly exposed MCP without auth remains a valid user choice", async () => {
    const homeDirectory = await createTestTempDirectory("control-home");

    try {
        const paths = new ControlPathHome(homeDirectory);
        await writeFileWithParents(
            paths.configFile,
            await readFixture("config-public-no-auth.toml"),
        );
        await assert.doesNotReject(
            new ControlConfigStore().readOrCreate(homeDirectory),
        );
    } finally {
        await rm(homeDirectory, { force: true, recursive: true });
    }
});

test("OAuth2 document structure rejects unsupported external-provider fields", () => {
    assert.throws(() =>
        globalDocument.decode(
            toml.decode(
                [
                    "version = 1",
                    "[control]",
                    'logLevel = "info"',
                    "[mcp]",
                    "enabled = true",
                    'listenHost = "127.0.0.1"',
                    "listenPort = 17890",
                    "[mcp.auth]",
                    'mode = "oauth2"',
                ].join("\n"),
            ),
        ),
    );

    assert.throws(() =>
        globalDocument.decode(
            toml.decode(
                [
                    "version = 1",
                    "[control]",
                    'logLevel = "info"',
                    "[mcp]",
                    "enabled = true",
                    'listenHost = "127.0.0.1"',
                    "listenPort = 17890",
                    "[mcp.auth]",
                    'mode = "oauth2"',
                    "[mcp.auth.oauth2]",
                    'issuer = "http://127.0.0.1:9000"',
                    'resourceName = "aromatic"',
                ].join("\n"),
            ),
        ),
    );
});

test("instance name and audit limits are semantic validation rules", () => {
    const validator = new ControlConfigValidator();
    const invalidName = normalizeConfigInstanceDraft({
        name: "invalidname",
        provider: "local",
    });
    assert.throws(() =>
        validator.validate({
            ...createDefaultControlConfig(),
            instances: [invalidName],
        }),
    );

    const invalidLogs = createInstanceConfig();
    invalidLogs.logs!.maxBytes = 0;
    assert.throws(() =>
        validator.validate({
            ...createDefaultControlConfig(),
            instances: [invalidLogs],
        }),
    );
});

test("instance alert limits are rejected by Control before reaching a worker", () => {
    const validator = new ControlConfigValidator();
    const validateAlerts = (
        alerts: NonNullable<ReturnType<typeof createInstanceConfig>["alerts"]>,
    ) =>
        validator.validate({
            ...createDefaultControlConfig(),
            instances: [{ ...createInstanceConfig(), alerts }],
        });

    assert.throws(() => validateAlerts({ intervalMs: 999 }));
    assert.throws(() =>
        validateAlerts({
            scripts: [{ command: ["check"], id: "check", timeoutMs: 0 }],
        }),
    );
    assert.throws(() => validateAlerts({ maxUncommittedChanges: -1 }));
    assert.throws(() => validateAlerts({ workerMemoryBytes: -1 }));
});

test("unknown and legacy instance fields are rejected instead of silently ignored", () => {
    assert.throws(() =>
        instanceDocument.decode(
            toml.decode(
                [
                    "version = 2",
                    'name = "demo-local"',
                    "enabled = true",
                    'provider = "local"',
                    'workspace = "/tmp/demo"',
                    "[mcp]",
                    "enabled = true",
                    "[mcp.tools]",
                    'groups = ["file"]',
                    'capabilities = ["read", "write"]',
                    "[tools.fileEdit]",
                    'mode = "patch"',
                ].join("\n"),
            ),
        ),
    );

    assert.throws(() =>
        instanceDocument.decode(
            toml.decode(
                [
                    "version = 2",
                    'name = "demo-ssh"',
                    "enabled = true",
                    'provider = "ssh"',
                    'workspace = "/srv/workspace"',
                    'host = "demo"',
                ].join("\n"),
            ),
        ),
    );
});

test("version 3 instance documents reject persistent workspace authority", () => {
    assert.throws(() =>
        instanceDocument.decode(
            toml.decode(
                [
                    "version = 3",
                    'name = "demo-local"',
                    "enabled = true",
                    'provider = "local"',
                    'workspace = "/tmp/demo"',
                ].join("\n"),
            ),
        ),
    );
});

test("SSH instance normalization requires ssh.command", () => {
    assert.throws(() =>
        normalizeConfigInstanceDraft(
            parseConfigInstanceDraft({
                name: "demo-ssh",
                provider: "ssh",
            }),
        ),
    );
});

async function readFixture(name: string): Promise<string> {
    return await readFile(join(fixturesDir, name), "utf8");
}

async function writeFileWithParents(
    path: string,
    source: string,
): Promise<void> {
    const { mkdir } = await import("node:fs/promises");
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, source, "utf8");
}

function encodeInstance(
    instance: ReturnType<typeof createInstanceConfig>,
): string {
    return toml.encode(instanceDocument.encode(instance));
}

test("instance createdAt and control.defaultInstance round-trip, validate, reject forged create timestamps, and update via batch config", async () => {
    const validator = new ControlConfigValidator();
    const created = normalizeInstanceCreateDraft({
        name: "fresh-local",
        provider: "local",
    });
    assert.ok(typeof created.createdAt === "string" && !Number.isNaN(Date.parse(created.createdAt)));
    assert.throws(
        () =>
            normalizeInstanceCreateDraft({
                createdAt: "2020-01-01T00:00:00.000Z",
                name: "forged-local",
                provider: "local",
            }),
        /managed by Control/u,
    );

    const stamped = normalizeConfigInstanceDraft({
        createdAt: "2026-01-02T03:04:05.000Z",
        mcp: { enabled: true },
        name: "demo-local",
        provider: "local",
    });
    const decodedInstance = normalizeConfigInstanceDraft(
        instanceDocument.decode(toml.decode(encodeInstance(stamped))),
    );
    assert.equal(decodedInstance.createdAt, "2026-01-02T03:04:05.000Z");

    const globalConfig = createDefaultControlConfig();
    globalConfig.control.defaultInstance = "demo-local";
    const decodedGlobal = globalDocument.decode(
        toml.decode(toml.encode(globalDocument.encode(globalConfig))),
    );
    assert.equal(decodedGlobal.control?.defaultInstance, "demo-local");
    assert.doesNotThrow(() =>
        validator.validate({
            ...globalConfig,
            instances: [decodedInstance],
        }),
    );

    assert.throws(() =>
        validator.validate({
            ...createDefaultControlConfig(),
            instances: [{ ...decodedInstance, createdAt: "not-a-timestamp" }],
        }),
    );
    assert.throws(() =>
        validator.validate({
            ...createDefaultControlConfig(),
            control: {
                ...createDefaultControlConfig().control,
                defaultInstance: "invalid",
            },
            instances: [decodedInstance],
        }),
    );

    let current = {
        ...createDefaultControlConfig(),
        instances: [decodedInstance],
    };
    const engine = new ConfigEngine({
        configStore: {
            async write(next) {
                current = next;
            },
        },
        getConfig: () => current,
        setConfig: (next) => {
            current = next;
        },
    });
    const batch = new ConfigBatchEditor(engine);
    await batch.updateConfig({ control: { defaultInstance: "demo-local" } });
    assert.equal(current.control.defaultInstance, "demo-local");
    await batch.updateConfig({ control: { defaultInstance: null } });
    assert.equal(current.control.defaultInstance, undefined);
});

test("corrupted instance TOML reports sanitized location without leaking adjacent secrets and clears on ENOENT", async () => {
    const homeDirectory = await createTestTempDirectory("control-sanitized-toml");
    const secretMarker = "DEVSHELL_SYNTHETIC_SECRET_9f8e7d6c";
    try {
        const paths = new ControlPathHome(homeDirectory);
        const store = new ControlConfigStore();
        await store.readOrCreate(homeDirectory);

        const brokenPath = paths.instanceConfigFile("broken-secret");
        await writeFileWithParents(
            brokenPath,
            [
                'version = 2',
                'name = "broken-secret"',
                'provider = "local"',
                `# secret nearby`,
                `[env]`,
                `MCP_TOKEN = "${secretMarker}"`,
                `BROKEN = [1, 2`,
            ].join("\n"),
        );

        await store.readOrCreate(homeDirectory);
        assert.equal(store.instanceLoadFailures.length, 1);
        const failure = store.instanceLoadFailures[0]!;
        assert.equal(failure.instance, "broken-secret");
        assert.match(failure.message, /TOML syntax error at line \d+, column \d+/u);
        assert.equal(failure.message.includes(secretMarker), false);

        // Read-only inspections must not overwrite authoritative load failures.
        await store.inspectReadOnly(homeDirectory);
        assert.equal(store.instanceLoadFailures.length, 1);

        // Structurally invalid TOML with secret-like dynamic keys or newline-injected keys must redact key names.
        const dynamicKeyPath = paths.instanceConfigFile("broken-dynamic-key");
        await writeFileWithParents(
            dynamicKeyPath,
            [
                "version = 4",
                'name = "broken-dynamic-key"',
                'provider = "local"',
                "",
                "[env]",
                `"MCP_TOKEN=${secretMarker}" = true`,
            ].join("\n"),
        );
        const injectedKeyPath = paths.instanceConfigFile("broken-newline-key");
        await writeFileWithParents(
            injectedKeyPath,
            [
                "version = 4",
                'name = "broken-newline-key"',
                'provider = "local"',
                `"unknown\\n${secretMarker}" = 1`,
            ].join("\n"),
        );
        const warned: string[] = [];
        const originalWarn = console.warn;
        console.warn = (...args: unknown[]) => {
            warned.push(args.map((arg) => String(arg)).join(" "));
        };
        try {
            const loaded = await store.readOrCreate(homeDirectory);
            await store.write(loaded, homeDirectory);
        } finally {
            console.warn = originalWarn;
        }
        const byInstance = new Map(
            store.instanceLoadFailures.map((entry) => [entry.instance, entry.message]),
        );
        assert.equal(
            byInstance.get("broken-dynamic-key"),
            "config parse failed (config.type.string) at env.<key>",
        );
        assert.equal(
            byInstance.get("broken-newline-key"),
            "config parse failed (config.field.unknown) at <key>",
        );
        for (const entry of store.instanceLoadFailures) {
            assert.equal(entry.message.includes(secretMarker), false);
            assert.equal(entry.message.includes("\n"), false);
        }
        assert.ok(warned.length >= 4);
        for (const line of warned) {
            assert.equal(line.includes(secretMarker), false);
            assert.equal(line.includes("\n"), false);
        }

        const inspected = await store.inspectReadOnly(homeDirectory);
        assert.equal(inspected.instanceErrors.length, 3);
        for (const entry of inspected.instanceErrors) {
            assert.equal(entry.message.includes(secretMarker), false);
            assert.equal(entry.message.includes("\n"), false);
        }

        // Removing the instances directory (ENOENT) resets recorded load failures.
        await rm(paths.instancesDir, { force: true, recursive: true });
        await store.readOrCreate(homeDirectory);
        assert.deepEqual(store.instanceLoadFailures, []);
    } finally {
        await rm(homeDirectory, { force: true, recursive: true });
    }
});

test("instance UUID persists through TOML, preserves unstamped legacy files untouched, rejects duplicate template ids, and survives rename", async () => {
    const homeDirectory = await createTestTempDirectory("control-instance-uuid");
    try {
        const paths = new ControlPathHome(homeDirectory);
        const store = new ControlConfigStore();
        await store.readOrCreate(homeDirectory);

        // 1. Legacy TOML without `id` is not rewritten on load and resolves deterministic fallback.
        const legacySource = [
            "# user comment must stay intact",
            "version = 4",
            'name = "legacy-box"',
            'provider = "local"',
            "enabled = true",
            "",
            "[mcp]",
            "enabled = true",
            'path = "/legacy-box/mcp"',
            'auth = "none"',
            "",
            "[security]",
            'mode = "workspace"',
            'remote = ["*"]',
            "",
            "[workspace]",
            "enabled = false",
            "inlineToolCalls = false",
            "",
        ].join("\n");
        const legacyFile = paths.instanceConfigFile("legacy-box");
        await writeFileWithParents(legacyFile, legacySource);

        const loadedLegacy = await store.readOrCreate(homeDirectory);
        assert.equal(await readFile(legacyFile, "utf8"), legacySource);
        const legacyEntry = loadedLegacy.instances.find((i) => i.name === "legacy-box")!;
        assert.equal(legacyEntry.id, undefined);
        assert.equal(
            resolveEffectiveInstanceId(legacyEntry),
            deriveLegacyInstanceUuid("legacy-box"),
        );

        // 2. Copied template TOML sharing the same UUID rejects ALL conflicting
        // files regardless of alphabetical order without breaking unrelated instances.
        const sharedUuid = "22222222-3333-4444-8555-666666666666";
        const makeStampedToml = (name: string, id: string) =>
            toml.encode(
                instanceDocument.encode(
                    normalizeConfigInstanceDraft({
                        id,
                        name,
                        provider: "local",
                    }),
                ),
            );
        await writeFileWithParents(
            paths.instanceConfigFile("copy-z"),
            makeStampedToml("copy-z", sharedUuid),
        );
        await writeFileWithParents(
            paths.instanceConfigFile("copy-a"),
            makeStampedToml("copy-a", sharedUuid),
        );

        const loadedWithDup = await store.readOrCreate(homeDirectory);
        assert.deepEqual(
            loadedWithDup.instances.map((i) => i.name).sort(),
            ["legacy-box"],
        );
        assert.deepEqual(store.instanceLoadFailures, [
            {
                instance: "copy-a",
                message: "config validation failed (config.instance.duplicateId) at id",
            },
            {
                instance: "copy-z",
                message: "config validation failed (config.instance.duplicateId) at id",
            },
        ]);

        // Writing a new same-named instance must NOT silently overwrite a protected conflicting file on disk.
        const copyABefore = await readFile(paths.instanceConfigFile("copy-a"), "utf8");
        await assert.rejects(
            store.write(
                {
                    ...loadedWithDup,
                    instances: [
                        ...loadedWithDup.instances,
                        normalizeConfigInstanceDraft({
                            id: "99999999-8888-4777-8666-555555555555",
                            name: "copy-a",
                            provider: "local",
                        }),
                    ],
                },
                homeDirectory,
            ),
            /Cannot overwrite conflicting instance configuration copy-a\.toml/u,
        );
        assert.equal(await readFile(paths.instanceConfigFile("copy-a"), "utf8"), copyABefore);

        // 3. Removing the duplicate copy restores the original file cleanly; renaming preserves its UUID.
        await rm(paths.instanceConfigFile("copy-a"), { force: true });
        await rm(paths.instanceConfigFile("copy-z"), { force: true });
        await writeFileWithParents(
            paths.instanceConfigFile("renamed-a"),
            makeStampedToml("renamed-a", sharedUuid),
        );
        const loadedRenamed = await store.readOrCreate(homeDirectory);
        assert.equal(store.instanceLoadFailures.length, 0);
        const renamed = loadedRenamed.instances.find((i) => i.name === "renamed-a")!;
        assert.equal(renamed.id, sharedUuid);
    } finally {
        await rm(homeDirectory, { force: true, recursive: true });
    }
});

test("store.write detects and protects duplicate-UUID conflict files created on disk after last read", async () => {
    const homeDirectory = await createTestTempDirectory("control-postload-conflict");
    try {
        const store = new ControlConfigStore();
        const paths = new ControlPathHome(homeDirectory);
        const sharedUuid = "99999999-9999-4999-8999-999999999999";
        const freshUuid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        const healthyUuid = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

        const makeStampedToml = (name: string, id: string, comment?: string) =>
            [
                ...(comment ? [`# ${comment}`] : []),
                "version = 4",
                `id = "${id}"`,
                `name = "${name}"`,
                'createdAt = "2026-04-01T00:00:00.000Z"',
                'provider = "local"',
                "enabled = true",
                "",
                "[security]",
                'mode = "workspace"',
                "",
            ].join("\n");

        await writeFileWithParents(
            paths.instanceConfigFile("copy-a"),
            makeStampedToml("copy-a", sharedUuid),
        );
        await writeFileWithParents(
            paths.instanceConfigFile("healthy-box"),
            makeStampedToml("healthy-box", healthyUuid),
        );

        // Initial clean read succeeds before copy-z.toml exists on disk.
        const loaded = await store.readOrCreate(homeDirectory);
        assert.equal(loaded.instances.length, 2);

        // User manually duplicates copy-a.toml -> copy-z.toml with same UUID AFTER last load.
        const copyZContent = makeStampedToml("copy-z", sharedUuid, "user-note-keep-me");
        await writeFileWithParents(paths.instanceConfigFile("copy-z"), copyZContent);

        // 1. Saving previously loaded config MUST NOT delete copy-z.toml or overwrite copy-a.toml.
        await assert.rejects(
            () => store.write(loaded, homeDirectory),
            /Cannot overwrite conflicting instance configuration copy-a\.toml/u,
        );
        assert.equal(await readFile(paths.instanceConfigFile("copy-z"), "utf8"), copyZContent);

        // 2. Trying to create a new same-name copy-z with a fresh UUID MUST NOT overwrite copy-z.toml.
        const newCopyZ = normalizeConfigInstanceDraft({
            createdAt: "2026-04-01T00:00:00.000Z",
            id: freshUuid,
            name: "copy-z",
            provider: "local",
            security: { mode: "workspace" },
        });
        await assert.rejects(
            () =>
                store.write(
                    {
                        ...loaded,
                        instances: [
                            loaded.instances.find((i) => i.name === "healthy-box")!,
                            newCopyZ,
                        ],
                    },
                    homeDirectory,
                ),
            /Cannot overwrite conflicting instance configuration copy-z\.toml/u,
        );
        assert.equal(await readFile(paths.instanceConfigFile("copy-z"), "utf8"), copyZContent);

        // 3. Saving ONLY unrelated healthy-box instance succeeds AND preserves both conflicting files.
        await store.write(
            {
                ...loaded,
                instances: [loaded.instances.find((i) => i.name === "healthy-box")!],
            },
            homeDirectory,
        );
        assert.equal(await readFile(paths.instanceConfigFile("copy-z"), "utf8"), copyZContent);
        assert.match(await readFile(paths.instanceConfigFile("copy-a"), "utf8"), new RegExp(sharedUuid));

        // 4. Independent-UUID file added on disk after load MUST NOT be silently overwritten
        // by an incoming instance with the same name and a different UUID.
        const distinctUuid = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
        const otherFreshUuid = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
        const droppedContent = makeStampedToml("dropped-box", distinctUuid, "keep-dropped");
        await writeFileWithParents(paths.instanceConfigFile("dropped-box"), droppedContent);
        const replacementDropped = normalizeConfigInstanceDraft({
            createdAt: "2026-04-01T00:00:00.000Z",
            id: otherFreshUuid,
            name: "dropped-box",
            provider: "local",
            security: { mode: "workspace" },
        });
        await assert.rejects(
            () =>
                store.write(
                    {
                        ...loaded,
                        instances: [
                            loaded.instances.find((i) => i.name === "healthy-box")!,
                            replacementDropped,
                        ],
                    },
                    homeDirectory,
                ),
            /Cannot overwrite conflicting instance configuration dropped-box\.toml/u,
        );
        assert.equal(
            await readFile(paths.instanceConfigFile("dropped-box"), "utf8"),
            droppedContent,
        );
    } finally {
        await rm(homeDirectory, { force: true, recursive: true });
    }
});

function createInstanceConfig() {
    return normalizeConfigInstanceDraft({
        approvalPolicy: {
            mode: "ask",
            rules: [
                {
                    decision: "deny",
                    match: "exact",
                    source: "mcp",
                    toolName: "bash_run",
                },
            ],
        },
        env: { DEMO: "1" },
        logs: {
            eventBufferSize: 50,
            maxBytes: 33_554_432,
            retentionDays: 14,
        },
        mcp: {
            enabled: true,
        },
        name: "demo-local",
        provider: "local",
        security: { mode: "workspace" },
    });
}
