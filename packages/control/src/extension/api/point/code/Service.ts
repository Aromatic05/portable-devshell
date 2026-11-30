import type { ExtensionJsonValue } from "@portable-devshell/extension";
import {
    objects,
    type CodeObjectBinding,
    type CodeObjectDeclaration,
} from "@portable-devshell/extension/code";
import type { JsonValue } from "@portable-devshell/shared";

import type {
    CodeExecutionPrincipal,
    CodeMethodInvocationContext,
    CodeObjectDescriptor,
    CodeObjectProvider,
} from "../../../../code/Api.js";
import type { ExtensionRuntime } from "../../../Api.js";
import type { ExtensionGenerationLease } from "../../../registration/Generation.js";

interface ActiveHandleEntry {
    readonly binding: CodeObjectBinding;
    readonly lease: ExtensionGenerationLease;
}

/**
 * Projects Extension-contributed `code.objects` registrations into Code Mode
 * as native structured objects without activating lazy extensions until invoked.
 */
export class CodeExtensionObjectService implements CodeObjectProvider {
    readonly #extensions: Pick<
        ExtensionRuntime,
        "acquireRegistration" | "listDeclarations"
    >;
    readonly #handles = new Map<string, ActiveHandleEntry>();

    constructor(
        extensions: Pick<
            ExtensionRuntime,
            "acquireRegistration" | "listDeclarations"
        >,
    ) {
        this.#extensions = extensions;
    }

    describe(principal: CodeExecutionPrincipal): readonly CodeObjectDescriptor[] {
        const result: CodeObjectDescriptor[] = [];
        for (const registration of this.#extensions.listDeclarations(objects.id)) {
            if (
                principal.audience === "model" &&
                principal.allowedExtensions !== undefined &&
                !principal.allowedExtensions.includes(registration.extensionId)
            ) {
                continue;
            }
            const decl = registration.declaration as CodeObjectDeclaration;
            const methods = decl.methods.filter((method) =>
                method.audiences.includes(principal.audience),
            );
            if (methods.length === 0 && decl.callable !== true) continue;
            const mcpCallableMeta =
                decl.id === "mcp" && decl.callable === true
                    ? {
                          callableExample:
                              'const remote = devshell.mcp("ops"); await remote.help(); const res = await remote.some_tool({ arg: 1 });',
                          callableInterface: [
                              "interface McpToolResult {",
                              "  content: Array<{ type: string; text?: string; [k: string]: unknown }>;",
                              "  structuredContent?: unknown;",
                              "  isError?: boolean;",
                              "}",
                              "interface McpProfileHandle {",
                              "  /** Render TypeScript signatures for remote MCP tools (optional substring filter). */",
                              "  help(filter?: string | { filter?: string }): Promise<string>;",
                              "  /** List raw MCP tool definitions from the connected server. */",
                              "  tools(): Promise<{ tools: unknown[] }>;",
                              "  /** Call any remote MCP tool directly by name as a method (reuses one MCP connection). */",
                              "  [toolName: string]: (args?: Record<string, unknown>) => Promise<McpToolResult>;",
                              "}",
                          ].join("\n"),
                          callableSignature:
                              "(target: string | { name: string }): McpProfileHandle",
                      }
                    : {};
            result.push({
                ...(decl.callable === undefined ? {} : { callable: decl.callable }),
                ...mcpCallableMeta,
                extensionId: registration.extensionId,
                id: decl.id,
                methods: methods.map((method) => ({
                    audiences: method.audiences,
                    ...("example" in method ? { example: method.example } : {}),
                    inputSchema: method.inputSchema as JsonValue,
                    name: method.name,
                    ...("outputSchema" in method
                        ? { outputSchema: method.outputSchema as JsonValue }
                        : {}),
                    summary: method.summary,
                })),
                scopeLevel: decl.scopeLevel,
                summary: decl.summary,
            });
        }
        return result;
    }

    owns(objectId: string, principal: CodeExecutionPrincipal): boolean {
        return this.describe(principal).some((entry) => entry.id === objectId);
    }

    async invoke(
        objectId: string,
        method: string,
        input: JsonValue,
        context: CodeMethodInvocationContext,
    ): Promise<JsonValue | undefined> {
        const { lease, registration } =
            await this.#extensions.acquireRegistration(objects.id, objectId);
        try {
            const binding = registration.binding as CodeObjectBinding;
            return (await binding.invoke(
                method,
                input as ExtensionJsonValue,
                context,
            )) as JsonValue | undefined;
        } finally {
            lease.release();
        }
    }

    async openHandle(
        objectId: string,
        target: JsonValue,
        context: CodeMethodInvocationContext,
    ): Promise<string> {
        const { lease, registration } =
            await this.#extensions.acquireRegistration(objects.id, objectId);
        const binding = registration.binding as CodeObjectBinding;
        if (typeof binding.openHandle !== "function") {
            lease.release();
            throw new TypeError(`Code object ${objectId} does not support handles.`);
        }
        try {
            const handleId = await binding.openHandle(
                target as ExtensionJsonValue,
                context,
            );
            this.#handles.set(`${objectId}\0${handleId}`, { binding, lease });
            return handleId;
        } catch (error) {
            lease.release();
            throw error;
        }
    }

    async invokeHandle(
        objectId: string,
        handleId: string,
        method: string,
        input: JsonValue,
        context: CodeMethodInvocationContext,
    ): Promise<JsonValue | undefined> {
        const entry = this.#handles.get(`${objectId}\0${handleId}`);
        if (entry === undefined || typeof entry.binding.invokeHandle !== "function") {
            throw new Error(`Code object handle ${objectId}/${handleId} is not open.`);
        }
        return (await entry.binding.invokeHandle(
            handleId,
            method,
            input as ExtensionJsonValue,
            context,
        )) as JsonValue | undefined;
    }

    async closeHandle(objectId: string, handleId: string): Promise<void> {
        const key = `${objectId}\0${handleId}`;
        const entry = this.#handles.get(key);
        if (entry === undefined) return;
        this.#handles.delete(key);
        try {
            await entry.binding.closeHandle?.(handleId);
        } finally {
            entry.lease.release();
        }
    }
}
