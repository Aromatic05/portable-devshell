import assert from "node:assert/strict";
import test from "node:test";

import {
    AgentTaskHandleRegistry,
    compactModelInputSchema,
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
    const files = (compacted.properties as Record<string, Record<string, unknown>>)
        .files!;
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
