import assert from "node:assert/strict";
import test from "node:test";

import {
    AgentTaskHandleRegistry,
    compactModelInputSchema,
    normalizeModelInputSchema,
    projectAgentModelTools,
    summarizeFileEditOperations,
    toolSupportsRemoteInstance,
    toolSupportsTaskHandles,
    type JsonValue,
} from "@portable-devshell/shared";

test("compactModelInputSchema strips metadata, collapses scalar enums, inlines single-use objects, flattens optional nullables, and preserves env map nullability", () => {
    const bashSchema: JsonValue = {
        $schema: "https://json-schema.org/draft/2020-12/schema",
        title: "BashRunParams",
        type: "object",
        additionalProperties: false,
        required: ["command"],
        properties: {
            command: {
                description: "Shell command.",
                minLength: 1,
                type: "string",
            },
            cwd: {
                default: null,
                description: "Working dir.",
                minLength: 1,
                type: ["string", "null"],
            },
            env: {
                additionalProperties: { type: ["string", "null"] },
                default: {},
                description: "Env overrides.",
                type: "object",
            },
            pty: {
                default: false,
                type: "boolean",
            },
            waitMs: {
                default: null,
                maximum: 3_600_000,
                minimum: 0,
                type: ["integer", "null"],
            },
        },
    };

    const compacted = compactModelInputSchema(bashSchema, {
        dropRedundantConstraints: true,
        flattenOptionalNullables: true,
        inlineSingleUseObjectDefs: true,
        preserveInputDescriptions: true,
        stripDefaults: true,
    }) as Record<string, unknown>;

    assert.equal(compacted.$schema, undefined);
    assert.equal(compacted.title, undefined);
    assert.equal(compacted.additionalProperties, undefined);
    assert.deepEqual(compacted.required, ["command"]);

    const preserved = compactModelInputSchema(bashSchema, {
        dropRedundantConstraints: true,
        flattenOptionalNullables: true,
        inlineSingleUseObjectDefs: true,
        preserveAdditionalProperties: true,
        preserveInputDescriptions: true,
        stripDefaults: true,
    }) as Record<string, unknown>;
    assert.equal(preserved.additionalProperties, false);

    const props = compacted.properties as Record<string, Record<string, unknown>>;
    assert.equal(props.command?.minLength, undefined);
    assert.equal(props.cwd?.type, "string");
    assert.equal(props.cwd?.default, undefined);
    assert.equal(props.cwd?.minLength, undefined);
    assert.equal(props.pty?.default, undefined);
    assert.equal(props.waitMs?.type, "integer");
    assert.equal(props.waitMs?.minimum, 0);
    assert.equal(props.waitMs?.maximum, 3_600_000);
    // Crucial: env map values must retain nullability (null unsets an inherited variable).
    assert.deepEqual(props.env?.additionalProperties, {
        type: ["string", "null"],
    });
    assert.equal(props.env?.default, undefined);
});

test("compactModelInputSchema inlines single-use object $defs and oneOf enums while keeping multi-use and recursive $defs", () => {
    const fileReadSchema: JsonValue = {
        $defs: {
            FileReadRequest: {
                additionalProperties: false,
                properties: {
                    path: { minLength: 1, type: "string" },
                    selector: { minLength: 1, type: ["string", "null"] },
                    view: { $ref: "#/$defs/FileReadView", default: "auto" },
                },
                required: ["path"],
                type: "object",
            },
            FileReadView: {
                oneOf: [
                    { const: "auto", type: "string" },
                    { const: "content", type: "string" },
                    { const: "metadata", type: "string" },
                    { const: "outline", type: "string" },
                    {
                        const: "raw",
                        description: "Exact unnumbered lines.",
                        type: "string",
                    },
                ],
            },
            UnusedDef: {
                enum: ["summary", "diff"],
                type: "string",
            },
        },
        $schema: "https://json-schema.org/draft/2020-12/schema",
        additionalProperties: false,
        properties: {
            files: {
                items: { $ref: "#/$defs/FileReadRequest" },
                minItems: 1,
                type: "array",
            },
        },
        required: ["files"],
        title: "FileReadBatchInput",
        type: "object",
    };

    const compacted = compactModelInputSchema(fileReadSchema, {
        dropRedundantConstraints: true,
        flattenOptionalNullables: true,
        inlineSingleUseObjectDefs: true,
        preserveInputDescriptions: true,
        stripDefaults: true,
    }) as Record<string, unknown>;

    assert.equal(compacted.$defs, undefined);
    const files = (compacted.properties as Record<string, Record<string, unknown>>).files!;
    assert.equal(files.minItems, undefined);
    const item = files.items as Record<string, unknown>;
    assert.equal(item.type, "object");
    assert.equal(item.additionalProperties, undefined);
    const itemProps = item.properties as Record<string, Record<string, unknown>>;
    assert.deepEqual(itemProps.view, {
        enum: ["auto", "content", "metadata", "outline", "raw"],
        type: "string",
    });
    assert.equal(itemProps.selector?.type, "string");
    assert.equal(itemProps.path?.minLength, undefined);

    const multiAndRecursive: JsonValue = {
        $defs: {
            Node: {
                properties: {
                    next: { $ref: "#/$defs/Node" },
                },
                type: "object",
            },
            Shared: {
                properties: { id: { type: "string" } },
                type: "object",
            },
        },
        properties: {
            a: { $ref: "#/$defs/Shared" },
            b: { $ref: "#/$defs/Shared" },
            root: { $ref: "#/$defs/Node" },
        },
        type: "object",
    };

    const kept = compactModelInputSchema(multiAndRecursive, {
        inlineSingleUseObjectDefs: true,
    }) as { $defs?: Record<string, unknown> };
    assert.deepEqual(Object.keys(kept.$defs ?? {}).sort(), ["Node", "Shared"]);
});

test("AgentTaskHandleRegistry maps short integer handles, preserves cursors, and passes through raw task IDs", () => {
    const registry = new AgentTaskHandleRegistry();
    const h1 = registry.register("process-aaa", "tc3_1");
    const h2 = registry.register("process-bbb");
    assert.equal(h1.id, 1);
    assert.equal(h1.cursor, "tc3_1");
    assert.equal(h2.id, 2);
    assert.equal(h2.cursor, undefined);

    // Re-registering preserves the handle id and optionally updates cursor.
    assert.equal(registry.register("process-aaa", "tc3_2", false).cursor, "tc3_1");
    assert.equal(registry.register("process-aaa", "tc3_2", true).cursor, "tc3_2");

    assert.equal(registry.resolveReference(1).taskId, "process-aaa");
    assert.equal(registry.resolveReference("1").handle?.cursor, "tc3_2");
    assert.equal(registry.resolveReference("process-aaa").handle?.id, 1);
    assert.deepEqual(registry.resolveReference("process-external"), {
        taskId: "process-external",
    });

    assert.throws(
        () => registry.resolveReference(99),
        /Unknown task handle: 99.*task_manage\(command="list"\)/u,
    );
    assert.throws(() => registry.resolveReference(0), /Invalid task handle/u);
});

test("AgentTaskHandleRegistry scopes handles by (instance, taskId), auto-fills missing instance, and rejects mismatches", () => {
    const registry = new AgentTaskHandleRegistry();
    const localBuild = registry.register("build", "c-local", true);
    const boxABuild = registry.register("build", "c-a", true, "box-a");
    const boxBBuild = registry.register("build", "c-b", true, "box-b");

    assert.equal(localBuild.id, 1);
    assert.equal(localBuild.instance, undefined);
    assert.equal(boxABuild.id, 2);
    assert.equal(boxABuild.instance, "box-a");
    assert.equal(boxBBuild.id, 3);
    assert.equal(boxBBuild.instance, "box-b");

    // Re-registering same (instance, taskId) deduplicates without colliding across hosts
    assert.equal(registry.register("build", "c-a2", true, "box-a").id, 2);
    assert.equal(registry.getById(2)?.cursor, "c-a2");
    assert.equal(registry.getById(3)?.cursor, "c-b");

    // Omitting instance on remote handle resolves to its bound instance
    const resolvedA = registry.resolveReference(2);
    assert.equal(resolvedA.taskId, "build");
    assert.equal(resolvedA.instance, "box-a");

    // Explicit conflicting instance throws instead of misrouting
    assert.throws(
        () => registry.resolveReference(2, "box-b"),
        /Task handle 2 belongs to instance "box-a", not "box-b"/u,
    );
    assert.throws(
        () => registry.resolveReference(1, "box-a"),
        /Task handle 1 belongs to the primary instance, not "box-a"/u,
    );
});

test("flattenRootObjectUnion merges discriminator const/enum values across variants", () => {
    const taggedUnion: JsonValue = {
        oneOf: [
            {
                additionalProperties: false,
                properties: {
                    command: { const: "list", type: "string" },
                },
                required: ["command"],
                type: "object",
            },
            {
                additionalProperties: false,
                properties: {
                    command: { const: "create", type: "string" },
                    cwd: { type: "string" },
                },
                required: ["command"],
                type: "object",
            },
            {
                additionalProperties: false,
                properties: {
                    command: { enum: ["close", "list"], type: "string" },
                    task: { type: "string" },
                },
                required: ["command", "task"],
                type: "object",
            },
        ],
    };

    const flattened = normalizeModelInputSchema(taggedUnion) as {
        additionalProperties?: boolean;
        oneOf?: unknown;
        properties?: Record<string, { const?: unknown; enum?: unknown[]; type?: string }>;
        required?: string[];
        type?: string;
    };

    assert.equal(flattened.type, "object");
    assert.equal(flattened.oneOf, undefined);
    assert.equal(flattened.additionalProperties, false);
    assert.deepEqual(flattened.required, ["command"]);
    assert.equal(flattened.properties?.command?.const, undefined);
    assert.deepEqual(flattened.properties?.command?.enum, ["list", "create", "close"]);
    assert.equal(flattened.properties?.cwd?.type, "string");
    assert.equal(flattened.properties?.task?.type, "string");
});

test("compactModelInputSchema flattens optional nullable anyOf both for scalar enums and general schemas", () => {
    const schema: JsonValue = {
        $defs: {
            Mode: { enum: ["fast", "safe"], type: "string" },
        },
        properties: {
            mode: { anyOf: [{ $ref: "#/$defs/Mode" }, { type: "null" }] },
            note: {
                anyOf: [{ type: "string" }, { type: "null" }],
                description: "Optional note.",
            },
            requiredMode: { anyOf: [{ $ref: "#/$defs/Mode" }, { type: "null" }] },
        },
        required: ["requiredMode"],
        type: "object",
    };

    const compacted = compactModelInputSchema(schema, {
        flattenOptionalNullables: true,
        preserveInputDescriptions: true,
    }) as {
        $defs?: unknown;
        properties: Record<string, Record<string, unknown>>;
    };

    assert.equal(compacted.$defs, undefined);
    assert.deepEqual(compacted.properties.mode, {
        enum: ["fast", "safe"],
        type: "string",
    });
    assert.deepEqual(compacted.properties.note, {
        description: "Optional note.",
        type: "string",
    });
    assert.ok(Array.isArray(compacted.properties.requiredMode?.anyOf));
});

test("summarizeFileEditOperations counts applied, failed, and camelCase notExecuted statuses", () => {
    const summary = summarizeFileEditOperations([
        { action: "patch", path: "a.ts", status: "applied", addedLines: 5, removedLines: 2 },
        {
            action: "patch",
            path: "b.ts",
            status: "failed",
            error: { code: "file.conflict", message: "conflict at line 4" },
        },
        { action: "delete", path: "c.ts", status: "notExecuted" },
        { action: "rewrite", path: "d.ts", status: "notExecuted" },
    ]);

    assert.deepEqual(summary, {
        totalOperations: 4,
        appliedOperations: 1,
        failedOperations: 1,
        notExecutedOperations: 2,
        addedLines: 5,
        removedLines: 2,
        failures: ["b.ts: conflict at line 4"],
    });
    assert.equal(toolSupportsRemoteInstance("bash_run"), true);
    assert.equal(toolSupportsRemoteInstance("devshell_file_read"), true);
    assert.equal(toolSupportsRemoteInstance("code_eval"), false);
    assert.equal(toolSupportsRemoteInstance("environ_info"), false);
    assert.equal(toolSupportsTaskHandles("task_input"), true);
    assert.equal(toolSupportsTaskHandles("devshell_task_manage"), true);
    assert.equal(toolSupportsTaskHandles("bash_run"), false);
});

test("projectAgentModelTools names the command discriminator on task_manage, strips additionalProperties: false by default, and preserves it when opted in", () => {
    const rawTools: Parameters<typeof projectAgentModelTools>[0] = [
        {
            name: "task_manage",
            description: "Raw task manage description",
            inputSchema: {
                $schema: "https://json-schema.org/draft/2020-12/schema",
                type: "object",
                additionalProperties: false,
                required: ["command"],
                properties: {
                    command: { enum: ["list", "create", "close"], type: "string" },
                    cwd: { minLength: 1, type: ["string", "null"] },
                    name: { minLength: 1, type: ["string", "null"] },
                    state: { enum: ["running", "exited"], type: ["string", "null"] },
                    task: { minLength: 1, type: ["string", "null"] },
                },
            },
        },
        {
            name: "file_read",
            description: "Raw file read description",
            inputSchema: {
                $schema: "https://json-schema.org/draft/2020-12/schema",
                type: "object",
                additionalProperties: false,
                properties: {
                    path: { minLength: 1, type: "string" },
                    files: {
                        type: "array",
                        minItems: 1,
                        items: {
                            type: "object",
                            additionalProperties: false,
                            required: ["path"],
                            properties: {
                                path: { minLength: 1, type: "string" },
                            },
                        },
                    },
                },
            },
        },
    ];

    const projected = projectAgentModelTools(rawTools);

    const taskManage = projected.find((t) => t.name === "task_manage");
    assert.ok(taskManage);
    assert.match(taskManage.description, /command="list"/u);
    assert.match(taskManage.description, /command="create"/u);
    assert.match(taskManage.description, /command="close"/u);
    const taskManageSchema = taskManage.inputSchema as Record<string, unknown>;
    assert.equal(taskManageSchema.additionalProperties, undefined);

    const fileRead = projected.find((t) => t.name === "file_read");
    assert.ok(fileRead);
    const fileReadSchema = fileRead.inputSchema as {
        additionalProperties?: unknown;
        properties?: { files?: { items?: { additionalProperties?: unknown } } };
    };
    assert.equal(fileReadSchema.additionalProperties, undefined);
    assert.equal(fileReadSchema.properties?.files?.items?.additionalProperties, undefined);

    const strictProjected = projectAgentModelTools(rawTools, {
        preserveAdditionalProperties: true,
    });
    const strictTaskManage = strictProjected.find((t) => t.name === "task_manage");
    assert.equal(
        (strictTaskManage?.inputSchema as Record<string, unknown> | undefined)
            ?.additionalProperties,
        false,
    );
    const strictFileRead = strictProjected.find((t) => t.name === "file_read");
    const strictFileReadSchema = strictFileRead?.inputSchema as {
        additionalProperties?: unknown;
        properties?: { files?: { items?: { additionalProperties?: unknown } } };
    };
    assert.equal(strictFileReadSchema.additionalProperties, false);
    assert.equal(strictFileReadSchema.properties?.files?.items?.additionalProperties, false);
});
