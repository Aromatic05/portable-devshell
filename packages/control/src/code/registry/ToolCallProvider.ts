import {
    createToolTransport,
    extractToolResultPresentation,
    type Endpoint,
    type JsonValue,
} from "@portable-devshell/shared";

import type { ToolCallRegistry } from "../../toolcall/Api.js";
import type {
    CodeAudience,
    CodeExecutionPrincipal,
    CodeMethodDescriptor,
    CodeMethodInvocationContext,
    CodeObjectDescriptor,
    CodeObjectProvider,
    ToolCallCodeObjectProviderOptions,
} from "../Api.js";
import { formatMethodSignature } from "../schema/DtsEmitter.js";

const RESERVED_TOOL_NAMESPACES = new Set(["code", "environ", "mcpapp", "workspace"]);

export class ToolCallCodeObjectProvider implements CodeObjectProvider {
    readonly #endpoint: Endpoint;
    readonly #toolRegistry: ToolCallRegistry;

    constructor(options: ToolCallCodeObjectProviderOptions) {
        this.#endpoint = options.endpoint;
        this.#toolRegistry = options.toolRegistry;
    }

    describe(
        principal: CodeExecutionPrincipal,
        instance?: string,
    ): readonly CodeObjectDescriptor[] {
        const grouped = this.#collectObjects(instance, principal.audience);
        return [...grouped.values()].map((entry) => entry.descriptor);
    }

    describeGlobal(): readonly CodeObjectDescriptor[] {
        const grouped = this.#groupEntries(this.#toolRegistry.listAll(), false);
        return [...grouped.values()].map((entry) => entry.descriptor);
    }

    owns(
        objectId: string,
        principal: CodeExecutionPrincipal,
        instance?: string,
    ): boolean {
        return this.#collectObjects(instance, principal.audience).has(objectId);
    }

    async invoke(
        objectId: string,
        method: string,
        input: JsonValue,
        context: CodeMethodInvocationContext,
    ): Promise<JsonValue | undefined> {
        if (context.instance === undefined || context.workspace === undefined) {
            throw new Error(
                `devshell.${objectId}.${method}() requires an active instance and workspace.`,
            );
        }
        const entry = this.#collectObjects(
            context.instance,
            context.audience,
        ).get(objectId);
        const toolName = entry?.toolNames.get(method);
        if (toolName === undefined) {
            throw new TypeError(`Worker method devshell.${objectId}.${method} is unavailable.`);
        }
        const effectiveCtxId = context.toolCtxId ?? context.ctxId;
        const clampedInput = clampToolWaitInputForDeadline(
            toolName,
            input,
            context.deadlineMs,
        );
        const transport = createToolTransport(this.#endpoint, context.instance);
        const rawOutput = await transport.callStreaming(toolName, clampedInput, context.workspace, {
            ...(context.autoRemote === true ? { autoRemote: true } : {}),
            ...(effectiveCtxId === undefined ? {} : { ctxId: effectiveCtxId }),
            operationId: context.parentCallId,
            signal: context.signal,
            ...(context.audience === "model" && effectiveCtxId !== undefined
                ? { source: "mcp" as const }
                : {}),
        });
        const output = extractToolResultPresentation(rawOutput).structured;
        const descriptor = entry?.descriptor.methods.find((item) => item.name === method);
        throwIfWorkerToolError(objectId, method, descriptor, output);
        return output;
    }

    #collectObjects(
        instance: string | undefined,
        audience: CodeAudience,
    ): Map<
        string,
        {
            descriptor: CodeObjectDescriptor;
            toolNames: Map<string, string>;
        }
    > {
        if (instance === undefined) return new Map();
        const includeDisabledMcp = audience === "native";
        const entries = includeDisabledMcp
            ? this.#toolRegistry.list(instance, { includeDisabledMcp: true })
            : this.#toolRegistry.list(instance);
        return this.#groupEntries(entries, includeDisabledMcp);
    }

    #groupEntries(
        entries: ReturnType<ToolCallRegistry["list"]>,
        includeDisabledMcp: boolean,
    ): Map<
        string,
        {
            descriptor: CodeObjectDescriptor;
            toolNames: Map<string, string>;
        }
    > {
        const grouped = new Map<
            string,
            {
                methods: CodeMethodDescriptor[];
                toolNames: Map<string, string>;
            }
        >();

        for (const { definition } of entries) {
            const parsed = splitToolName(definition.name);
            if (parsed === undefined) continue;
            if (RESERVED_TOOL_NAMESPACES.has(parsed.namespace)) continue;
            let bucket = grouped.get(parsed.namespace);
            if (bucket === undefined) {
                bucket = { methods: [], toolNames: new Map() };
                grouped.set(parsed.namespace, bucket);
            }
            if (bucket.toolNames.has(parsed.method)) continue;
            bucket.toolNames.set(parsed.method, definition.name);
            bucket.methods.push({
                audiences: includeDisabledMcp ? ["native"] : ["native", "model"],
                ...(definition.description !== undefined &&
                definition.description.trim().length > 0
                    ? { description: definition.description.trim() }
                    : {}),
                inputSchema: (definition.inputSchema ?? {
                    additionalProperties: true,
                    type: "object",
                }) as JsonValue,
                name: parsed.method,
                ...(definition.outputSchema === undefined
                    ? {}
                    : { outputSchema: definition.outputSchema as JsonValue }),
                summary: firstSentence(definition.description),
            });
        }

        const result = new Map<
            string,
            {
                descriptor: CodeObjectDescriptor;
                toolNames: Map<string, string>;
            }
        >();

        for (const [namespace, bucket] of grouped.entries()) {
            result.set(namespace, {
                descriptor: {
                    id: namespace,
                    methods: bucket.methods,
                    scopeLevel: "instance",
                    summary: `Worker ${namespace} operations.`,
                },
                toolNames: bucket.toolNames,
            });
        }
        return result;
    }
}

function clampToolWaitInputForDeadline(
    toolName: string,
    input: JsonValue,
    deadlineMs: number | undefined,
): JsonValue {
    if (
        deadlineMs === undefined ||
        (toolName !== "bash_run" && toolName !== "task_input") ||
        typeof input !== "object" ||
        input === null ||
        Array.isArray(input)
    ) {
        return input;
    }
    const remainingMs = Math.max(0, deadlineMs - Date.now());
    const reserveMs =
        remainingMs <= 2_000
            ? Math.min(250, Math.floor(remainingMs / 4))
            : 2_000;
    const maxWaitMs = Math.max(0, Math.floor(remainingMs - reserveMs));
    const defaultWaitMs = toolName === "bash_run" ? 10_000 : 5_000;
    const requestedWaitMs =
        typeof input.waitMs === "number" && Number.isFinite(input.waitMs)
            ? input.waitMs
            : defaultWaitMs;
    if (requestedWaitMs <= maxWaitMs) {
        return input;
    }
    return {
        ...input,
        waitMs: maxWaitMs,
    };
}

function splitToolName(
    name: string,
): { method: string; namespace: string } | undefined {
    const separator = name.indexOf("_");
    if (separator <= 0 || separator === name.length - 1) return undefined;
    const namespace = name.slice(0, separator);
    const method = name.slice(separator + 1);
    if (!/^[a-z][a-zA-Z0-9]*$/u.test(namespace)) return undefined;
    if (!/^[a-zA-Z][a-zA-Z0-9_]*$/u.test(method)) return undefined;
    return { method, namespace };
}

function firstSentence(text: string | undefined): string {
    if (text === undefined || text.trim().length === 0) return "";
    const trimmed = text.trim();
    const newline = trimmed.indexOf("\n");
    const line = newline === -1 ? trimmed : trimmed.slice(0, newline).trim();
    return line.length <= 160 ? line : `${line.slice(0, 157)}...`;
}

function throwIfWorkerToolError(
    objectId: string,
    methodName: string,
    method: CodeMethodDescriptor | undefined,
    output: JsonValue,
): void {
    if (
        typeof output !== "object" ||
        output === null ||
        Array.isArray(output) ||
        output.result !== null
    ) {
        return;
    }
    const err = output.error;
    if (
        typeof err !== "object" ||
        err === null ||
        Array.isArray(err) ||
        typeof err.message !== "string"
    ) {
        return;
    }
    const code = typeof err.code === "string" ? err.code : "tool.failed";
    const base = `devshell.${objectId}.${methodName} failed [${code}]: ${err.message}`;
    if (code === "tool.invalidArguments" && method !== undefined) {
        const signature = formatMethodSignature(method, `devshell.${objectId}`);
        throw new TypeError(`${base}\nSignature:\n  ${signature}`);
    }
    throw new Error(base);
}
