import assert from "node:assert/strict";
import test from "node:test";
import {
    applyConfigInstancePatch,
    applyConfigMcpPatch,
    createDefaultControlConfig,
    normalizeConfigInstanceDraft,
    type InstanceCreateSchema,
    type InstanceCreateSummary,
    type JsonValue,
} from "@portable-devshell/shared";
import { TuiAppStore } from "../../src/state/store/App.ts";
import { createDefaultInstanceDraft } from "../../src/state/editor/Instance.ts";
import {
    changedTuiConfigFields,
    coerceTuiEditorRecord,
    parseTuiInstanceDraft,
    parseTuiInstancePatch,
    parseTuiMcpPatch,
    tuiEditorRecordsEqual,
} from "../../src/state/editor/Config.ts";
import { buildInstancesPageBoxes } from "../../src/view/page/instance/Instances.ts";
import { TuiTestDomains } from "../support/DomainHarness.js";

{
    const schema: InstanceCreateSchema = {
        container: {
            defaultMode: "preset",
            modes: [
                "preset",
                "dockerfile",
                "compose",
                "existingImage",
                "existingStoppedContainer",
            ],
            presets: [{ image: "archlinux:latest", preset: "arch" }],
        },
        defaultEnabled: true,
        defaultMcpEnabled: true,
        defaultModelExtensions: ["instance"],
        defaultProvider: "local",
        defaultSecurityMode: "disabled",
        providers: ["local", "ssh", "docker", "podman", "reverse"],
    };

    function wizard(step: number, patch: Record<string, JsonValue> = {}) {
        const store = new TuiAppStore();
        const domains = new TuiTestDomains();
        store.setSelectedPage("instances");
        store.setEditor({
            editing: false,
            key: "create-instance",
            kind: "create",
            schema,
            step,
        });
        store.setFormDraft(
            "create-instance",
            deepMerge(createDefaultInstanceDraft(), patch),
            true,
        );
        const box = buildInstancesPageBoxes(
            store.getState(),
            domains.reader,
        )[0];
        assert.ok(box);
        store.toggleExpanded(box.expandedKey);
        const expanded = buildInstancesPageBoxes(
            store.getState(),
            domains.reader,
        )[0];
        assert.ok(expanded?.expanded);
        return expanded.expandedLines
            .map((line) => line.id)
            .filter((id): id is string => id !== undefined);
    }

    function wizardText(
        step: number,
        patch: Record<string, JsonValue>,
        summary?: InstanceCreateSummary,
    ): string {
        const store = new TuiAppStore();
        const domains = new TuiTestDomains();
        store.setSelectedPage("instances");
        store.setEditor({
            editing: false,
            key: "create-instance",
            kind: "create",
            schema,
            step,
            summary,
        });
        store.setFormDraft(
            "create-instance",
            deepMerge(createDefaultInstanceDraft(), patch),
            true,
        );
        const box = buildInstancesPageBoxes(
            store.getState(),
            domains.reader,
        )[0];
        assert.ok(box);
        store.toggleExpanded(box.expandedKey);
        const expanded = buildInstancesPageBoxes(
            store.getState(),
            domains.reader,
        )[0];
        assert.ok(expanded?.expanded);
        return expanded.expandedLines.map((line) => line.text).join("\n");
    }

    test("create provider step exposes only fields relevant to the selected provider and mode", () => {
        assert.equal(
            wizard(2, { provider: "local" }).some((id) =>
                id.includes(":field:ssh.command"),
            ),
            false,
        );
        assert.equal(
            wizard(2, { provider: "local" }).some((id) =>
                id.includes(":field:container.mode"),
            ),
            false,
        );

        const ssh = wizard(2, {
            provider: "ssh",
            ssh: { command: "ssh host" },
        });
        assert.equal(
            ssh.some((id) => id.includes(":field:ssh.command")),
            true,
        );
        assert.equal(
            ssh.some((id) => id.includes(":field:container.mode")),
            false,
        );

        const compose = wizard(2, {
            container: {
                compose: { file: "compose.yml", service: "dev" },
                mode: "compose",
            },
            provider: "docker",
        });
        assert.equal(
            compose.some((id) => id.includes(":field:container.mode")),
            true,
        );
        assert.equal(
            compose.some((id) => id.includes(":field:container.compose.file")),
            true,
        );
        assert.equal(
            compose.some((id) => id.includes(":field:container.build.context")),
            false,
        );
        assert.equal(
            compose.some((id) => id.includes(":field:podmanBinary")),
            false,
        );
    });

    test("create wizard renders object arrays as editable JSON", () => {
        const provider = wizardText(2, {
            container: {
                containerName: "devshell-demo-docker",
                image: "archlinux:latest",
                mode: "existingImage",
                mounts: [{ source: "/host", target: "/container" }],
            },
            name: "demo-docker",
            provider: "docker",
        });
        const approval = wizardText(4, {
            approvalPolicy: {
                mode: "ask",
                rules: [
                    {
                        decision: "ask",
                        match: "exact",
                        source: "mcp",
                        toolName: "bash_run",
                    },
                ],
            },
        });

        assert.equal(
            provider.includes('[{"source":"/host","target":"/container"}]'),
            true,
        );
        assert.equal(
            approval.includes(
                '[{"decision":"ask","match":"exact","source":"mcp","toolName":"bash_run"}]',
            ),
            true,
        );
        assert.equal(provider.includes("[object Object]"), false);
        assert.equal(approval.includes("[object Object]"), false);
    });

    test("create wizard review and validation output redact every secret value", () => {
        const text = wizardText(
            6,
            {
                container: {
                    containerName: "devshell-demo-docker",
                    env: { CONTAINER_TOKEN: "container-secret" },
                    image: "archlinux:latest",
                    mode: "existingImage",
                },
                env: { API_TOKEN: "instance-secret" },
                extensions: { model: ["instance"] },
                mcp: {
                    auth: "token",
                    enabled: true,
                    token: "mcp-secret",
                },
                name: "demo-docker",
                provider: "docker",
            },
            {
                enabled: true,
                env: { API_TOKEN: "summary-secret" },
                extensions: { model: ["instance"] },
                mcp: {
                    auth: { mode: "none" },
                    enabled: true,
                    path: "/demo-docker/mcp",
                },
                name: "demo-docker",
                provider: "docker",
                security: { mode: "disabled" },
            },
        );

        for (const secret of [
            "container-secret",
            "instance-secret",
            "mcp-secret",
            "summary-secret",
        ]) {
            assert.equal(text.includes(secret), false, secret);
        }
        assert.equal(text.includes("********"), true);
    });

    function deepMerge(
        base: Record<string, JsonValue>,
        patch: Record<string, JsonValue>,
    ): Record<string, JsonValue> {
        const result = structuredClone(base);
        for (const [key, value] of Object.entries(patch)) {
            const current = result[key];
            result[key] =
                isRecord(current) && isRecord(value)
                    ? deepMerge(current, value)
                    : value;
        }
        return result;
    }

    function isRecord(
        value: JsonValue | undefined,
    ): value is Record<string, JsonValue> {
        return (
            typeof value === "object" && value !== null && !Array.isArray(value)
        );
    }
}

for (const name of ["true", "false"]) {
    test(`instance editor preserves the string name ${name} while coercing boolean fields`, () => {
        const draft = {
            ...createDefaultInstanceDraft(),
            enabled: "false",
            env: { FLAG: name },
            mcp: { auth: "none", enabled: "true" },
            name,
        };
        const parsed = parseTuiInstanceDraft(draft);
        assert.equal(parsed.name, name);
        assert.equal(parsed.enabled, false);
        assert.equal(parsed.mcp?.enabled, true);
        assert.equal(parsed.env?.FLAG, name);
        assert.equal(parseTuiInstancePatch(draft).enabled, false);
        assert.equal(tuiEditorRecordsEqual(draft, {
            ...draft,
            enabled: false,
            mcp: { auth: "none", enabled: true },
        }, true), true);
    });
}

test("editor coerces only known boolean fields and preserves other literal strings", () => {
    assert.deepEqual(coerceTuiEditorRecord({
        control: { artifactDirectTransfer: "true" },
        container: { adoptLifecycle: "false", containerName: "true" },
        alerts: { enabled: "false", inlineToolCalls: "true" },
        token: "false",
    }), {
        control: { artifactDirectTransfer: true },
        container: { adoptLifecycle: false, containerName: "true" },
        alerts: { enabled: false, inlineToolCalls: true },
        token: "false",
    });
});

test("instance editor coerces, diffs, and patches 1.1.0 description, tags, and security.remote", () => {
    const base: Record<string, JsonValue> = {
        ...createDefaultInstanceDraft(),
        description: "Primary worker",
        name: "alpha-one",
        security: { mode: "disabled", remote: ["*"] },
        tags: ["gpu", "linux"],
    };

    // Editing values trims/dedupes tags and remote allowlists
    const edited: Record<string, JsonValue> = {
        ...base,
        description: "  Updated worker  ",
        security: { mode: "disabled", remote: "beta-one, gamma-two, beta-one" },
        tags: "gpu, arm64, gpu",
    };
    const updateFields = changedTuiConfigFields(base, edited, "instance");
    assert.deepEqual(updateFields, {
        description: "Updated worker",
        security: { remote: ["beta-one", "gamma-two"] },
        tags: ["gpu", "arm64"],
    });
    const parsedUpdate = parseTuiInstancePatch(updateFields);
    const currentConfig = normalizeConfigInstanceDraft({
        description: "Primary worker",
        name: "alpha-one",
        provider: "local",
        security: { mode: "disabled", remote: ["*"] },
        tags: ["gpu", "linux"],
    });
    const updatedConfig = normalizeConfigInstanceDraft(
        applyConfigInstancePatch(currentConfig, parsedUpdate),
    );
    assert.equal(updatedConfig.description, "Updated worker");
    assert.deepEqual(updatedConfig.tags, ["gpu", "arm64"]);
    assert.deepEqual(updatedConfig.security.remote, ["beta-one", "gamma-two"]);

    // Clearing optional fields emits explicit null and disables remote access as []
    const cleared: Record<string, JsonValue> = {
        ...base,
        description: "   ",
        security: { mode: "disabled", remote: "" },
        tags: " , ",
    };
    const clearFields = changedTuiConfigFields(base, cleared, "instance");
    assert.deepEqual(clearFields, {
        description: null,
        security: { remote: [] },
        tags: null,
    });
    const clearedConfig = normalizeConfigInstanceDraft(
        applyConfigInstancePatch(
            currentConfig,
            parseTuiInstancePatch(clearFields),
        ),
    );
    assert.equal(clearedConfig.description, undefined);
    assert.equal(clearedConfig.tags, undefined);
    assert.deepEqual(clearedConfig.security.remote, []);

    // Equivalent representations stay clean (not dirty)
    assert.equal(
        tuiEditorRecordsEqual(
            base,
            {
                ...base,
                security: { mode: "disabled", remote: "*" },
                tags: "gpu, linux, gpu",
            },
            true,
        ),
        true,
    );
    assert.deepEqual(
        coerceTuiEditorRecord({
            env: { description: "", remote: "origin", tags: "" },
            security: { mode: "disabled", remote: "false" },
        }),
        {
            env: { description: "", remote: "origin", tags: "" },
            security: { mode: "disabled", remote: [] },
        },
    );
});

test("global MCP editor coerces and patches mcp.modelOutput budgets and clears with null", () => {
    const baseMcp = createDefaultControlConfig().mcp;
    const baseRecord: Record<string, JsonValue> = {
        enabled: true,
        listenHost: "127.0.0.1",
        listenPort: 17890,
        modelOutput: {
            byTool: { bash_run: 3000 },
            defaultTokens: 2000,
            maxTokens: 8000,
        },
    };
    const editedRecord: Record<string, JsonValue> = {
        ...baseRecord,
        modelOutput: {
            byTool: { bash_run: 3000 },
            defaultTokens: "4096",
            maxTokens: "",
        },
    };
    const updateFields = changedTuiConfigFields(baseRecord, editedRecord, "mcp");
    assert.deepEqual(updateFields, {
        modelOutput: {
            byTool: { bash_run: 3000 },
            defaultTokens: 4096,
        },
    });
    const appliedUpdate = applyConfigMcpPatch(
        baseMcp,
        parseTuiMcpPatch(updateFields),
    );
    assert.equal(appliedUpdate?.modelOutput?.defaultTokens, 4096);
    assert.equal(appliedUpdate?.modelOutput?.maxTokens, undefined);
    assert.deepEqual(appliedUpdate?.modelOutput?.byTool, { bash_run: 3000 });

    const baseNoByTool: Record<string, JsonValue> = {
        enabled: true,
        listenHost: "127.0.0.1",
        listenPort: 17890,
        modelOutput: { defaultTokens: 2000, maxTokens: 8000 },
    };
    const clearedRecord: Record<string, JsonValue> = {
        ...baseNoByTool,
        modelOutput: { defaultTokens: "", maxTokens: "" },
    };
    const clearFields = changedTuiConfigFields(baseNoByTool, clearedRecord, "mcp");
    assert.deepEqual(clearFields, { modelOutput: null });
    const appliedClear = applyConfigMcpPatch(
        { ...baseMcp, modelOutput: { defaultTokens: 2000, maxTokens: 8000 } },
        parseTuiMcpPatch(clearFields),
    );
    assert.equal(appliedClear?.modelOutput, undefined);
});

test("changedTuiConfigFields coerces and clears mcp.additionalBaseUrls", () => {
    const baseMcp = createDefaultControlConfig().mcp;
    const baseRecord: Record<string, JsonValue> = {
        enabled: true,
        listenHost: "127.0.0.1",
        listenPort: 17890,
    };
    const edited: Record<string, JsonValue> = {
        ...baseRecord,
        additionalBaseUrls: "https://a.example, http://10.0.0.5:17890, https://a.example",
    };
    const updateFields = changedTuiConfigFields(baseRecord, edited, "mcp");
    assert.deepEqual(updateFields, {
        additionalBaseUrls: ["https://a.example", "http://10.0.0.5:17890"],
    });
    const applied = applyConfigMcpPatch(baseMcp, parseTuiMcpPatch(updateFields));
    assert.deepEqual(applied?.additionalBaseUrls, [
        "https://a.example",
        "http://10.0.0.5:17890",
    ]);

    const clearFields = changedTuiConfigFields(
        { ...baseRecord, additionalBaseUrls: ["https://a.example"] },
        { ...baseRecord, additionalBaseUrls: "" },
        "mcp",
    );
    assert.deepEqual(clearFields, { additionalBaseUrls: null });
});
