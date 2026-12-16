import { randomUUID } from "node:crypto";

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
import type { SecretServiceApi } from "../../../../secret/Api.js";
import { dispatchSecretStoreRequest } from "../../../../secret/Public.js";

interface ActiveHandleEntry {
    readonly binding: CodeObjectBinding;
    readonly extensionHandleId: string;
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
    readonly #secretService?: () => SecretServiceApi | undefined;

    constructor(
        extensions: Pick<
            ExtensionRuntime,
            "acquireRegistration" | "listDeclarations"
        >,
        secretService?: () => SecretServiceApi | undefined,
    ) {
        this.#extensions = extensions;
        this.#secretService = secretService;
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
            const handleMethods =
                decl.handleMethods === undefined
                    ? undefined
                    : decl.handleMethods.filter((method) =>
                          method.audiences.includes(principal.audience),
                      );
            if (methods.length === 0 && decl.callable !== true) continue;
            result.push({
                ...(decl.callable === undefined ? {} : { callable: decl.callable }),
                ...(decl.callableExample === undefined
                    ? {}
                    : { callableExample: decl.callableExample }),
                ...(decl.callableInterface === undefined
                    ? {}
                    : { callableInterface: decl.callableInterface }),
                ...(decl.callableSignature === undefined
                    ? {}
                    : { callableSignature: decl.callableSignature }),
                extensionId: registration.extensionId,
                ...(handleMethods === undefined
                    ? {}
                    : {
                          handleMethods: handleMethods.map((method) => ({
                              audiences: method.audiences,
                              ...("example" in method ? { example: method.example } : {}),
                              inputSchema: method.inputSchema as JsonValue,
                              name: method.name,
                              ...("outputSchema" in method
                                  ? { outputSchema: method.outputSchema as JsonValue }
                                  : {}),
                              summary: method.summary,
                          })),
                      }),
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
                ...(decl.requiresWorkspace === undefined
                    ? {}
                    : { requiresWorkspace: decl.requiresWorkspace }),
                scopeLevel: decl.scopeLevel,
                summary: decl.summary,
            });
        }
        return result;
    }

    describeGlobal(): readonly CodeObjectDescriptor[] {
        const result: CodeObjectDescriptor[] = [];
        for (const registration of this.#extensions.listDeclarations(objects.id)) {
            const decl = registration.declaration as CodeObjectDeclaration;
            if (decl.methods.length === 0 && decl.callable !== true) continue;
            result.push({
                ...(decl.callable === undefined ? {} : { callable: decl.callable }),
                ...(decl.callableExample === undefined
                    ? {}
                    : { callableExample: decl.callableExample }),
                ...(decl.callableInterface === undefined
                    ? {}
                    : { callableInterface: decl.callableInterface }),
                ...(decl.callableSignature === undefined
                    ? {}
                    : { callableSignature: decl.callableSignature }),
                extensionId: registration.extensionId,
                ...(decl.handleMethods === undefined
                    ? {}
                    : {
                          handleMethods: decl.handleMethods.map((method) => ({
                              audiences: method.audiences,
                              ...("example" in method
                                  ? { example: method.example }
                                  : {}),
                              inputSchema: method.inputSchema as JsonValue,
                              name: method.name,
                              ...("outputSchema" in method
                                  ? {
                                        outputSchema:
                                            method.outputSchema as JsonValue,
                                    }
                                  : {}),
                              summary: method.summary,
                          })),
                      }),
                id: decl.id,
                methods: decl.methods.map((method) => ({
                    audiences: method.audiences,
                    ...("example" in method ? { example: method.example } : {}),
                    inputSchema: method.inputSchema as JsonValue,
                    name: method.name,
                    ...("outputSchema" in method
                        ? { outputSchema: method.outputSchema as JsonValue }
                        : {}),
                    summary: method.summary,
                })),
                ...(decl.requiresWorkspace === undefined
                    ? {}
                    : { requiresWorkspace: decl.requiresWorkspace }),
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
            context.signal.throwIfAborted();
            const binding = registration.binding as CodeObjectBinding;
            const service =
                objectId === "secret" ? this.#secretService?.() : undefined;
            const invocationContext =
                service === undefined
                    ? context
                    : Object.freeze({
                          ...context,
                          secretStore: async (request: ExtensionJsonValue) =>
                              (await dispatchSecretStoreRequest(
                                  service,
                                  request,
                                  context.signal,
                                  { localOwner: context.localOwner === true },
                              )) as ExtensionJsonValue,
                      });
            return (await binding.invoke(
                method,
                input as ExtensionJsonValue,
                invocationContext,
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
            context.signal.throwIfAborted();
            const extensionHandleId = await binding.openHandle(
                target as ExtensionJsonValue,
                context,
            );
            const handleId = randomUUID();
            this.#handles.set(`${objectId}\0${handleId}`, { binding, extensionHandleId, lease });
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
            entry.extensionHandleId,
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
            await entry.binding.closeHandle?.(entry.extensionHandleId);
        } finally {
            entry.lease.release();
        }
    }
}
