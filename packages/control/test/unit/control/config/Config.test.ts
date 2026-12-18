import assert from "node:assert/strict";
import { access, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ControlConfigStore } from "../../../../src/config/store/index.ts";
import { ConfigBatchEditor } from "../../../../src/config/editor/Batch.ts";
import { ControlConfigValidator } from "../../../../src/config/engine/Validator.ts";
import { ControlGlobalTomlDocument } from "../../../../src/config/store/document/Global.ts";
import { ControlInstanceTomlDocument } from "../../../../src/config/store/document/Instance.ts";
import { ControlConfigTomlCodec } from "../../../../src/config/store/TomlCodec.ts";
import { normalizeInstanceCreateDraft } from "../../../../src/instance/editor/create/Config.ts";
import {
    ControlPathHome,
    createDefaultControlConfig,
    deriveLegacyInstanceUuid,
    normalizeConfigGlobalDraft,
    normalizeConfigInstanceDraft,
    parseConfigInstanceDraft,
    resolveEffectiveInstanceId,
} from "@portable-devshell/shared";
import {
    captureWarnings,
    createEditorHarness,
    withTempDir,
    writeTomlFile,
} from "./EditorHarness.ts";

const fixturesDir = fileURLToPath(new URL("../../../fixtures/", import.meta.url));
const toml = new ControlConfigTomlCodec();
const globalDocument = new ControlGlobalTomlDocument();
const instanceDocument = new ControlInstanceTomlDocument();
const readFixture = (name: string) => readFile(join(fixturesDir, name), "utf8");
const decodeGlobal = (src: string) => globalDocument.decode(toml.decode(src));
const decodeInstance = (src: string) => instanceDocument.decode(toml.decode(src));
const encodeGlobal = (draft: Parameters<typeof normalizeConfigGlobalDraft>[0]) =>
    toml.encode(globalDocument.encode(normalizeConfigGlobalDraft(draft)));
const encodeInstance = (instance: ReturnType<typeof createInstanceConfig>) =>
    toml.encode(instanceDocument.encode(instance));
const stampedToml = (name: string, id: string, comment?: string) =>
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

function createInstanceConfig() {
    return normalizeConfigInstanceDraft({
        approvalPolicy: {
            mode: "ask",
            rules: [{ decision: "deny", match: "exact", source: "mcp", toolName: "bash_run" }],
        },
        env: { DEMO: "1" },
        logs: { eventBufferSize: 50, maxBytes: 33_554_432, retentionDays: 14 },
        mcp: { enabled: true },
        name: "demo-local",
        provider: "local",
        security: { mode: "workspace" },
    });
}

async function assertRetiredConfigRejected(options: {
    globalSource?: string;
    instanceName?: string;
    instanceSource?: string;
}): Promise<void> {
    await withTempDir("control-legacy", async (homeDirectory) => {
        const paths = new ControlPathHome(homeDirectory);
        const configFile =
            options.instanceName === undefined
                ? paths.configFile
                : paths.instanceConfigFile(options.instanceName);
        const source = options.globalSource ?? options.instanceSource;
        if (source === undefined) throw new Error("missing Config rejection fixture");
        if (options.instanceName !== undefined) {
            await writeTomlFile(paths.configFile, await readFixture("config-valid.toml"));
            const valid = normalizeConfigInstanceDraft({
                enabled: true,
                name: "current-instance",
                provider: "local",
            });
            await writeTomlFile(paths.instanceConfigFile(valid.name), encodeInstance(valid));
        }
        await writeTomlFile(configFile, source);
        if (options.instanceName !== undefined) {
            const config = await new ControlConfigStore().readOrCreate(homeDirectory);
            assert.equal(
                config.instances.some((e) => e.name === options.instanceName),
                false,
                "retired Instance must not silently inherit current authority",
            );
            assert.ok(
                config.instances.some((e) => e.name === "current-instance"),
                "unrelated valid Instance must remain available",
            );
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
    });
}

test("readOrCreate persists a private control config", async () => {
    await withTempDir("control-home", async (homeDirectory) => {
        await new ControlConfigStore().readOrCreate(homeDirectory);
        const paths = new ControlPathHome(homeDirectory);
        await access(paths.configFile);
        if (process.platform !== "win32") {
            assert.equal((await stat(paths.configFile)).mode & 0o777, 0o600);
            assert.equal((await stat(paths.controlHomeDir)).mode & 0o777, 0o700);
        }
    });
});

test("valid global and instance documents are assembled into canonical config", async () => {
    await withTempDir("control-home", async (homeDirectory) => {
        const paths = new ControlPathHome(homeDirectory);
        await writeTomlFile(paths.configFile, await readFixture("config-valid.toml"));
        await writeTomlFile(
            paths.instanceConfigFile("demo-local"),
            encodeInstance(createInstanceConfig()),
        );
        const instance = (await new ControlConfigStore().readOrCreate(homeDirectory)).instances[0];
        assert.equal(instance?.name, "demo-local");
        assert.equal(instance?.mcp.path, "/demo-local/mcp");
        assert.equal(instance?.extensions, undefined);
        assert.equal(instance?.logs?.maxBytes, 33_554_432);
        assert.equal(instance?.approvalPolicy?.rules?.[0]?.source, "mcp");
        assert.equal(instance?.security.mode, "workspace");
    });
});

test("instance TOML retires legacy extensions.model without error and omits it on encode", () => {
    const draft = decodeInstance(`
version = 4
name = "legacy-ext"
provider = "local"
[extensions]
model = ["artifact", "instance"]
[mcp]
path = "/legacy-ext/mcp"
`);
    assert.equal(draft.extensions, undefined);
    assert.equal(
        "extensions" in instanceDocument.encode(normalizeConfigInstanceDraft(draft)),
        false,
    );
});

test("instance TOML v4 round-trips per-instance [extensions.<id>] toggles while retiring legacy model array", () => {
    const expected = { artifact: { enabled: false }, browser: { enabled: true } };
    const draft = decodeInstance(`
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
`);
    assert.deepEqual(draft.extensions, expected);
    const normalized = normalizeConfigInstanceDraft(draft);
    assert.deepEqual(normalized.extensions, expected);
    const encoded = encodeInstance(normalized);
    assert.match(encoded, /\[extensions\.artifact\]/u);
    assert.match(encoded, /enabled = false/u);
    assert.doesNotMatch(encoded, /\bmodel\s*=/u);
    assert.deepEqual(normalizeConfigInstanceDraft(decodeInstance(encoded)).extensions, expected);
});

test("instance TOML retires the old selector without changing the existing MCP URL or auth", () => {
    const instance = normalizeConfigInstanceDraft(
        decodeInstance(`
version = 4
name = "chatgpt-local"
provider = "local"
[mcp]
contextMode = "openai-session"
path = "/chatgpt-local/mcp"
auth = "oauth2"
[mcp.oauth2]
resourceName = "existing-mcp"
`),
    );
    assert.equal(instance.mcp.path, "/chatgpt-local/mcp");
    assert.equal(instance.mcp.auth.mode, "oauth2");
    assert.doesNotMatch(encodeInstance(instance), /contextMode/u);
});

test("instance TOML preserves Workspace feature enablement", () => {
    const encoded = encodeInstance(
        normalizeConfigInstanceDraft({
            name: "workspace-local",
            provider: "local",
            workspace: { enabled: false },
        }),
    );
    assert.match(encoded, /\[workspace\][\s\S]*enabled = false/u);
    assert.equal(decodeInstance(encoded).workspace?.enabled, false);
});

test("instance TOML preserves inventory description and tags without version migration", () => {
    const encoded = encodeInstance(
        normalizeConfigInstanceDraft({
            description: "Primary production worker",
            name: "prod-web",
            provider: "local",
            tags: ["prod", "web", "prod"],
        }),
    );
    assert.match(encoded, /description = "Primary production worker"/u);
    assert.match(encoded, /tags = \[ "prod", "web" \]/u);
    const restored = normalizeConfigInstanceDraft(decodeInstance(encoded));
    assert.equal(restored.description, "Primary production worker");
    assert.deepEqual(restored.tags, ["prod", "web"]);
});

test("global MCP model output budgets round-trip through TOML without a version migration", () => {
    const modelOutput = {
        defaultTokens: 8_000,
        maxTokens: 12_000,
        byTool: { bash_run: 4_000, file_read: 6_000 },
    };
    const encoded = encodeGlobal({ mcp: { modelOutput } });
    assert.match(encoded, /\[mcp\.modelOutput\.byTool\]/u);
    assert.deepEqual(decodeGlobal(encoded).mcp?.modelOutput, modelOutput);
});

for (const [title, options] of [
    [
        "global v1 MCP auth cannot be loaded or silently upgraded",
        {
            globalSource:
                'version = 1\n[mcp]\nenabled = true\n[mcp.auth]\nmode = "token"\ntoken = "0123456789abcdef0123456789abcdef"',
        },
    ],
    [
        "retired instance v3 cannot regain default context authority or disable valid Instances",
        {
            instanceName: "legacy-no-auth",
            instanceSource: toml.encode({
                enabled: true,
                mcp: { enabled: true },
                name: "legacy-no-auth",
                provider: "local",
                version: 3,
            }),
        },
    ],
    [
        "retired instance v2 with workspace and MCP group policy is preserved but inactive",
        {
            instanceName: "legacy-default",
            instanceSource: toml.encode({
                enabled: true,
                mcp: { enabled: true, tools: { capabilities: ["read"], groups: ["file", "todo"] } },
                name: "legacy-default",
                provider: "local",
                version: 2,
                workspace: "/tmp/legacy-default",
            }),
        },
    ],
    [
        "retired instance v3 tool policy cannot silently gain current permissions",
        {
            instanceName: "canonical-groups",
            instanceSource: toml.encode({
                enabled: true,
                mcp: { enabled: true, tools: { capabilities: ["read"], groups: ["file"] } },
                name: "canonical-groups",
                provider: "local",
                version: 3,
            }),
        },
    ],
] as const) {
    test(title, async () => {
        await assertRetiredConfigRejected(options);
    });
}

test("global TOML round-trips the independent WebUI enable switch", () => {
    const encoded = encodeGlobal({ mcp: { enabled: false }, web: { enabled: true } });
    assert.match(encoded, /\[web\]\nauth = "none"\nenabled = true/u);
    assert.equal(decodeGlobal(encoded).web?.enabled, true);
});

test("fresh defaults use token approval while legacy global config keeps TUI approval", () => {
    assert.deepEqual(createDefaultControlConfig().mcp.oauth2, { approval: "token" });
    assert.deepEqual(normalizeConfigGlobalDraft({}).mcp.oauth2, { approval: "tui" });
    const token = "o".repeat(48);
    const encoded = encodeGlobal({ mcp: { oauth2: { approval: "token", token } } });
    assert.match(encoded, /\[mcp\.oauth2\]/u);
    assert.match(encoded, /approval = "token"/u);
    assert.match(encoded, new RegExp(`token = "${token}"`, "u"));
    assert.deepEqual(normalizeConfigGlobalDraft(decodeGlobal(encoded)).mcp.oauth2, {
        approval: "token",
        token,
    });
});

test("global MCP OAuth2 TUI approval never persists an approval token", () => {
    const encoded = encodeGlobal({ mcp: { oauth2: { approval: "tui" } } });
    assert.match(encoded, /\[mcp\.oauth2\]/u);
    assert.match(encoded, /approval = "tui"/u);
    assert.doesNotMatch(encoded, /\[mcp\.oauth2\][\s\S]*token =/u);
});

test("global TOML keeps direct artifact transfer opt-in", () => {
    assert.equal(normalizeConfigGlobalDraft({}).control.artifactDirectTransfer, false);
    const encoded = encodeGlobal({ control: { artifactDirectTransfer: true } });
    assert.match(encoded, /\[control\]\nartifactDirectTransfer = true/u);
    assert.equal(
        normalizeConfigGlobalDraft(decodeGlobal(encoded)).control.artifactDirectTransfer,
        true,
    );
});

test("global TOML round-trips web token auth without leaking other modes", () => {
    const token = "a".repeat(48);
    const encoded = encodeGlobal({ web: { auth: "token", enabled: true, token } });
    assert.match(encoded, /auth = "token"/u);
    assert.match(encoded, new RegExp(`token = "${token}"`, "u"));
    assert.doesNotMatch(encoded, /\[web\.oauth2\]/u);
    assert.deepEqual(normalizeConfigGlobalDraft(decodeGlobal(encoded)).web.auth, {
        mode: "token",
        token,
    });
});

test("global TOML round-trips web oauth2 auth with a flat web.oauth2 table", () => {
    const oauth2 = {
        documentationUrl: "https://docs.example.com/web",
        requiredScopes: ["web", "admin"],
        resourceName: "aromatic-web",
    };
    const encoded = encodeGlobal({ web: { auth: "oauth2", enabled: true, oauth2 } });
    assert.match(encoded, /auth = "oauth2"/u);
    assert.match(encoded, /\[web\.oauth2\]/u);
    assert.match(encoded, /resourceName = "aromatic-web"/u);
    assert.doesNotMatch(encoded, /token = /u);
    assert.deepEqual(normalizeConfigGlobalDraft(decodeGlobal(encoded)).web.auth, {
        mode: "oauth2",
        oauth2,
    });
});

test("instance alerts survive Control config persistence", async () => {
    await withTempDir("control-alerts", async (homeDirectory) => {
        const alerts = {
            intervalMs: 2_000,
            maxUncommittedChanges: 7,
            scripts: [
                { command: ["check-workspace", "--json"], id: "workspace", timeoutMs: 3_000 },
            ],
            workerMemoryBytes: 536_870_912,
        };
        const config = {
            ...createDefaultControlConfig(),
            instances: [{ ...createInstanceConfig(), alerts }],
        };
        const store = new ControlConfigStore();
        await store.write(config, homeDirectory);
        assert.deepEqual((await store.readOrCreate(homeDirectory)).instances[0]?.alerts, alerts);
    });
});

test("global TOML decode rejects web token residual alongside auth=none", () => {
    assert.throws(() =>
        decodeGlobal(`version = 2\n[web]\nauth = "none"\ntoken = "${"a".repeat(48)}"`),
    );
});

test("invalid TOML field type is reported with file and structural path", async () => {
    await withTempDir("control-home", async (homeDirectory) => {
        const paths = new ControlPathHome(homeDirectory);
        await writeTomlFile(paths.configFile, await readFixture("config-invalid.toml"));
        await assert.rejects(
            new ControlConfigStore().readOrCreate(homeDirectory),
            (error: unknown) => {
                const err = error as {
                    code?: string;
                    details?: { configFile?: string; fieldPath?: string };
                };
                assert.equal(err.code, "control.configParseFailed");
                assert.equal(err.details?.configFile, paths.configFile);
                assert.equal(err.details?.fieldPath, "mcp.listenPort");
                return true;
            },
        );
    });
});

test("explicitly exposed MCP without auth remains a valid user choice", async () => {
    await withTempDir("control-home", async (homeDirectory) => {
        const paths = new ControlPathHome(homeDirectory);
        await writeTomlFile(paths.configFile, await readFixture("config-public-no-auth.toml"));
        await assert.doesNotReject(new ControlConfigStore().readOrCreate(homeDirectory));
    });
});

test("OAuth2 document structure rejects unsupported external-provider fields", () => {
    const base =
        'version = 1\n[control]\nlogLevel = "info"\n[mcp]\nenabled = true\nlistenHost = "127.0.0.1"\nlistenPort = 17890\n[mcp.auth]\nmode = "oauth2"';
    assert.throws(() => decodeGlobal(base));
    assert.throws(() =>
        decodeGlobal(
            `${base}\n[mcp.auth.oauth2]\nissuer = "http://127.0.0.1:9000"\nresourceName = "aromatic"`,
        ),
    );
});

test("instance name and audit limits are semantic validation rules", () => {
    const validator = new ControlConfigValidator();
    const invalidName = normalizeConfigInstanceDraft({ name: "invalidname", provider: "local" });
    assert.throws(() =>
        validator.validate({ ...createDefaultControlConfig(), instances: [invalidName] }),
    );
    const invalidLogs = createInstanceConfig();
    invalidLogs.logs!.maxBytes = 0;
    assert.throws(() =>
        validator.validate({ ...createDefaultControlConfig(), instances: [invalidLogs] }),
    );
});

test("instance alert limits are rejected by Control before reaching a worker", () => {
    const validator = new ControlConfigValidator();
    for (const alerts of [
        { intervalMs: 999 },
        { scripts: [{ command: ["check"], id: "check", timeoutMs: 0 }] },
        { maxUncommittedChanges: -1 },
        { workerMemoryBytes: -1 },
    ]) {
        assert.throws(() =>
            validator.validate({
                ...createDefaultControlConfig(),
                instances: [{ ...createInstanceConfig(), alerts }],
            }),
        );
    }
});

test("unknown and legacy instance fields are rejected instead of silently ignored", () => {
    for (const source of [
        'version = 2\nname = "demo-local"\nenabled = true\nprovider = "local"\nworkspace = "/tmp/demo"\n[mcp]\nenabled = true\n[mcp.tools]\ngroups = ["file"]\ncapabilities = ["read", "write"]\n[tools.fileEdit]\nmode = "patch"',
        'version = 2\nname = "demo-ssh"\nenabled = true\nprovider = "ssh"\nworkspace = "/srv/workspace"\nhost = "demo"',
    ]) {
        assert.throws(() => decodeInstance(source));
    }
});

test("version 3 instance documents reject persistent workspace authority", () => {
    assert.throws(() =>
        decodeInstance(
            'version = 3\nname = "demo-local"\nenabled = true\nprovider = "local"\nworkspace = "/tmp/demo"',
        ),
    );
});

test("SSH instance normalization requires ssh.command", () => {
    assert.throws(() =>
        normalizeConfigInstanceDraft(
            parseConfigInstanceDraft({ name: "demo-ssh", provider: "ssh" }),
        ),
    );
});

test("instance createdAt and control.defaultInstance round-trip, validate, reject forged create timestamps, and update via batch config", async () => {
    const validator = new ControlConfigValidator();
    const created = normalizeInstanceCreateDraft({ name: "fresh-local", provider: "local" });
    assert.ok(
        typeof created.createdAt === "string" && !Number.isNaN(Date.parse(created.createdAt)),
    );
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
    const decodedInstance = normalizeConfigInstanceDraft(decodeInstance(encodeInstance(stamped)));
    assert.equal(decodedInstance.createdAt, "2026-01-02T03:04:05.000Z");

    const globalConfig = createDefaultControlConfig();
    globalConfig.control.defaultInstance = "demo-local";
    const decodedGlobal = decodeGlobal(toml.encode(globalDocument.encode(globalConfig)));
    assert.equal(decodedGlobal.control?.defaultInstance, "demo-local");
    assert.doesNotThrow(() =>
        validator.validate({ ...globalConfig, instances: [decodedInstance] }),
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
            control: { ...createDefaultControlConfig().control, defaultInstance: "invalid" },
            instances: [decodedInstance],
        }),
    );

    const harness = createEditorHarness({
        config: { ...createDefaultControlConfig(), instances: [decodedInstance] },
    });
    const batch = new ConfigBatchEditor(harness.engine);
    await batch.updateConfig({ control: { defaultInstance: "demo-local" } });
    assert.equal(harness.config.control.defaultInstance, "demo-local");
    await batch.updateConfig({ control: { defaultInstance: null } });
    assert.equal(harness.config.control.defaultInstance, undefined);
});

test("corrupted instance TOML reports sanitized location without leaking adjacent secrets and clears on ENOENT", async () => {
    await withTempDir("control-sanitized-toml", async (homeDirectory) => {
        const secretMarker = "DEVSHELL_SYNTHETIC_SECRET_9f8e7d6c";
        const paths = new ControlPathHome(homeDirectory);
        const store = new ControlConfigStore();
        await store.readOrCreate(homeDirectory);

        await writeTomlFile(
            paths.instanceConfigFile("broken-secret"),
            [
                "version = 2",
                'name = "broken-secret"',
                'provider = "local"',
                "# secret nearby",
                "[env]",
                `MCP_TOKEN = "${secretMarker}"`,
                "BROKEN = [1, 2",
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
        await writeTomlFile(
            paths.instanceConfigFile("broken-dynamic-key"),
            `version = 4\nname = "broken-dynamic-key"\nprovider = "local"\n\n[env]\n"MCP_TOKEN=${secretMarker}" = true`,
        );
        await writeTomlFile(
            paths.instanceConfigFile("broken-newline-key"),
            `version = 4\nname = "broken-newline-key"\nprovider = "local"\n"unknown\\n${secretMarker}" = 1`,
        );
        const warned = await captureWarnings(async () => {
            const loaded = await store.readOrCreate(homeDirectory);
            await store.write(loaded, homeDirectory);
        });
        const byInstance = new Map(store.instanceLoadFailures.map((e) => [e.instance, e.message]));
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
        for (const line of warned.map(String)) {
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
    });
});

test("instance UUID persists through TOML, preserves unstamped legacy files untouched, rejects duplicate template ids, and survives rename", async () => {
    await withTempDir("control-instance-uuid", async (homeDirectory) => {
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
        await writeTomlFile(legacyFile, legacySource);

        const loadedLegacy = await store.readOrCreate(homeDirectory);
        assert.equal(await readFile(legacyFile, "utf8"), legacySource);
        const legacyEntry = loadedLegacy.instances.find((i) => i.name === "legacy-box")!;
        assert.equal(legacyEntry.id, undefined);
        assert.equal(
            resolveEffectiveInstanceId(legacyEntry),
            deriveLegacyInstanceUuid("legacy-box"),
        );

        // 2. Copied template TOML sharing the same UUID rejects ALL conflicting files regardless of order.
        const sharedUuid = "22222222-3333-4444-8555-666666666666";
        const makeEncoded = (name: string, id: string) =>
            encodeInstance(normalizeConfigInstanceDraft({ id, name, provider: "local" }));
        await writeTomlFile(paths.instanceConfigFile("copy-z"), makeEncoded("copy-z", sharedUuid));
        await writeTomlFile(paths.instanceConfigFile("copy-a"), makeEncoded("copy-a", sharedUuid));

        const loadedWithDup = await store.readOrCreate(homeDirectory);
        assert.deepEqual(loadedWithDup.instances.map((i) => i.name).sort(), ["legacy-box"]);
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
        await writeTomlFile(
            paths.instanceConfigFile("renamed-a"),
            makeEncoded("renamed-a", sharedUuid),
        );
        const loadedRenamed = await store.readOrCreate(homeDirectory);
        assert.equal(store.instanceLoadFailures.length, 0);
        assert.equal(loadedRenamed.instances.find((i) => i.name === "renamed-a")!.id, sharedUuid);
    });
});

test("store.write detects and protects duplicate-UUID conflict files created on disk after last read", async () => {
    await withTempDir("control-postload-conflict", async (homeDirectory) => {
        const store = new ControlConfigStore();
        const paths = new ControlPathHome(homeDirectory);
        const sharedUuid = "99999999-9999-4999-8999-999999999999";
        const freshUuid = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
        const healthyUuid = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";

        await writeTomlFile(paths.instanceConfigFile("copy-a"), stampedToml("copy-a", sharedUuid));
        await writeTomlFile(
            paths.instanceConfigFile("healthy-box"),
            stampedToml("healthy-box", healthyUuid),
        );

        // Initial clean read succeeds before copy-z.toml exists on disk.
        const loaded = await store.readOrCreate(homeDirectory);
        assert.equal(loaded.instances.length, 2);
        const healthy = loaded.instances.find((i) => i.name === "healthy-box")!;

        // User manually duplicates copy-a.toml -> copy-z.toml with same UUID AFTER last load.
        const copyZContent = stampedToml("copy-z", sharedUuid, "user-note-keep-me");
        await writeTomlFile(paths.instanceConfigFile("copy-z"), copyZContent);

        // 1. Saving previously loaded config MUST NOT delete copy-z.toml or overwrite copy-a.toml.
        await assert.rejects(
            () => store.write(loaded, homeDirectory),
            /Cannot overwrite conflicting instance configuration copy-a\.toml/u,
        );
        assert.equal(await readFile(paths.instanceConfigFile("copy-z"), "utf8"), copyZContent);

        // 2. Trying to create a new same-name copy-z with a fresh UUID MUST NOT overwrite copy-z.toml.
        const draftInstance = (name: string, id: string) =>
            normalizeConfigInstanceDraft({
                createdAt: "2026-04-01T00:00:00.000Z",
                id,
                name,
                provider: "local",
                security: { mode: "workspace" },
            });
        await assert.rejects(
            () =>
                store.write(
                    { ...loaded, instances: [healthy, draftInstance("copy-z", freshUuid)] },
                    homeDirectory,
                ),
            /Cannot overwrite conflicting instance configuration copy-z\.toml/u,
        );
        assert.equal(await readFile(paths.instanceConfigFile("copy-z"), "utf8"), copyZContent);

        // 3. Saving ONLY unrelated healthy-box instance succeeds AND preserves both conflicting files.
        await store.write({ ...loaded, instances: [healthy] }, homeDirectory);
        assert.equal(await readFile(paths.instanceConfigFile("copy-z"), "utf8"), copyZContent);
        assert.match(
            await readFile(paths.instanceConfigFile("copy-a"), "utf8"),
            new RegExp(sharedUuid),
        );

        // 4. Independent-UUID file added on disk after load MUST NOT be silently overwritten.
        const distinctUuid = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
        const otherFreshUuid = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
        const droppedContent = stampedToml("dropped-box", distinctUuid, "keep-dropped");
        await writeTomlFile(paths.instanceConfigFile("dropped-box"), droppedContent);
        await assert.rejects(
            () =>
                store.write(
                    {
                        ...loaded,
                        instances: [healthy, draftInstance("dropped-box", otherFreshUuid)],
                    },
                    homeDirectory,
                ),
            /Cannot overwrite conflicting instance configuration dropped-box\.toml/u,
        );
        assert.equal(
            await readFile(paths.instanceConfigFile("dropped-box"), "utf8"),
            droppedContent,
        );
    });
});
