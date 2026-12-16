import { randomUUID } from "node:crypto";

import type { ExtensionJsonValue } from "@portable-devshell/extension";
import {
    compileCapabilityToCodeObject,
    objects as capabilityObjects,
    type CanonicalCapabilityObjectDescriptor,
} from "@portable-devshell/extension/capability";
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
import {
    assertCapabilityMethodAccess,
    assertInstanceExtensionEnabled,
    isCanonicalCapabilityRegistration,
    withResolvedInstanceId,
    type InstanceExtensionEnableCheck,
    type InstanceIdResolver,
} from "../capability/Guard.js";

interface ActiveHandleEntry {
    readonly binding: CodeObjectBinding;
    readonly extensionHandleId: string;
    readonly extensionId: string;
    readonly instance?: string;
    readonly lease: ExtensionGenerationLease;
    readonly scopeLevel: CodeObjectDeclaration["scopeLevel"];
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
    readonly #isExtensionEnabled?: InstanceExtensionEnableCheck;
    readonly #resolveInstanceId?: InstanceIdResolver;
    readonly #secretService?: () => SecretServiceApi | undefined;

    constructor(
        extensions: Pick<
            ExtensionRuntime,
            "acquireRegistration" | "listDeclarations"
        >,
        secretService?: () => SecretServiceApi | undefined,
        options?: {
            readonly isExtensionEnabled?: InstanceExtensionEnableCheck;
            readonly resolveInstanceId?: InstanceIdResolver;
        },
    ) {
        this.#extensions = extensions;
        this.#isExtensionEnabled = options?.isExtensionEnabled;
        this.#resolveInstanceId = options?.resolveInstanceId;
        this.#secretService = secretService;
    }

    describe(
        principal: CodeExecutionPrincipal,
        targetInstance?: string,
    ): readonly CodeObjectDescriptor[] {
        const result: CodeObjectDescriptor[] = [];
        const instanceName = targetInstance ?? principal.instance;
        const isOwner =
            principal.audience === "native" && principal.localOwner === true;
        for (const registration of this.#listAllDeclarations()) {
            if (
                principal.audience === "model" &&
                principal.allowedExtensions !== undefined &&
                !principal.allowedExtensions.includes(registration.extensionId)
            ) {
                continue;
            }
            const decl = registration.codeDeclaration;
            const disabledOnInstance =
                decl.scopeLevel === "instance" &&
                instanceName !== undefined &&
                this.#isExtensionEnabled !== undefined &&
                !this.#isExtensionEnabled(instanceName, registration.extensionId);
            if (disabledOnInstance && !isOwner) {
                continue;
            }
            const methods = decl.methods.filter(
                (method) =>
                    method.audiences.includes(principal.audience) &&
                    (method.visibility !== "owner" || isOwner) &&
                    (!disabledOnInstance ||
                        method.maintenanceWhenDisabled === true),
            );
            const handleMethods =
                disabledOnInstance || decl.handleMethods === undefined
                    ? undefined
                    : decl.handleMethods.filter(
                          (method) =>
                              method.audiences.includes(principal.audience) &&
                              (method.visibility !== "owner" || isOwner),
                      );
            const callable = disabledOnInstance ? undefined : decl.callable;
            if (methods.length === 0 && callable !== true) continue;
            result.push(
                toCodeObjectDescriptor(
                    decl,
                    registration.extensionId,
                    methods,
                    handleMethods,
                    callable,
                ),
            );
        }
        return result;
    }

    describeGlobal(): readonly CodeObjectDescriptor[] {
        const result: CodeObjectDescriptor[] = [];
        for (const registration of this.#listAllDeclarations()) {
            const decl = registration.codeDeclaration;
            if (decl.methods.length === 0 && decl.callable !== true) continue;
            result.push(
                toCodeObjectDescriptor(
                    decl,
                    registration.extensionId,
                    decl.methods,
                    decl.handleMethods,
                    decl.callable,
                ),
            );
        }
        return result;
    }

    owns(
        objectId: string,
        principal: CodeExecutionPrincipal,
        targetInstance?: string,
    ): boolean {
        return this.describe(principal, targetInstance).some(
            (entry) => entry.id === objectId,
        );
    }

    async invoke(
        objectId: string,
        method: string,
        input: JsonValue,
        context: CodeMethodInvocationContext,
    ): Promise<JsonValue | undefined> {
        const declared = this.#findDeclaration(objectId);
        if (declared !== undefined) {
            this.#assertInvocationAllowedOnInstance(
                declared.codeDeclaration,
                declared.extensionId,
                method,
                context,
            );
        }
        const pointId = declared?.pointId ?? objects.id;
        const { lease, registration } =
            await this.#extensions.acquireRegistration(pointId, objectId);
        try {
            context.signal.throwIfAborted();
            const rawDecl = registration.declaration as
                | CanonicalCapabilityObjectDescriptor
                | CodeObjectDeclaration
                | undefined;
            const resolvedDecl =
                declared?.codeDeclaration ??
                (rawDecl === undefined
                    ? undefined
                    : pointId === capabilityObjects.id
                      ? compileCapabilityToCodeObject(
                            rawDecl as CanonicalCapabilityObjectDescriptor,
                        )
                      : (rawDecl as CodeObjectDeclaration));
            const declaredExtensionId =
                (registration as { readonly extensionId?: string }).extensionId ??
                declared?.extensionId ??
                this.#findDeclaration(objectId)?.extensionId;
            const resolvedExtensionId = declaredExtensionId ?? objectId;
            // Always re-verify after awaiting registration acquisition in case the extension was hot-disabled mid-flight.
            if (resolvedDecl !== undefined) {
                this.#assertInvocationAllowedOnInstance(
                    resolvedDecl,
                    resolvedExtensionId,
                    method,
                    context,
                );
            } else {
                this.#assertHandleAllowedOnInstance(
                    "instance",
                    resolvedExtensionId,
                    objectId,
                    context,
                );
            }
            const binding = registration.binding as CodeObjectBinding;
            const service =
                declaredExtensionId === "secret"
                    ? this.#secretService?.()
                    : undefined;
            const withInstanceId = withResolvedInstanceId(
                context,
                this.#resolveInstanceId,
            );
            const invocationContext =
                service === undefined
                    ? withInstanceId
                    : Object.freeze({
                          ...withInstanceId,
                          secretStore: async (request: ExtensionJsonValue) =>
                              (await dispatchSecretStoreRequest(
                                  service,
                                  request,
                                  context.signal,
                                  {
                                      localOwner: context.localOwner === true,
                                  },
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
        const declared = this.#findDeclaration(objectId);
        if (declared !== undefined) {
            this.#assertHandleAllowedOnInstance(
                declared.codeDeclaration.scopeLevel,
                declared.extensionId,
                objectId,
                context,
            );
        }
        const pointId = declared?.pointId ?? objects.id;
        const { lease, registration } =
            await this.#extensions.acquireRegistration(pointId, objectId);
        const binding = registration.binding as CodeObjectBinding;
        if (typeof binding.openHandle !== "function") {
            lease.release();
            throw new TypeError(`Code object ${objectId} does not support handles.`);
        }
        try {
            context.signal.throwIfAborted();
            const rawDecl = registration.declaration as
                | CanonicalCapabilityObjectDescriptor
                | CodeObjectDeclaration
                | undefined;
            const resolvedDecl =
                declared?.codeDeclaration ??
                (rawDecl === undefined
                    ? undefined
                    : pointId === capabilityObjects.id
                      ? compileCapabilityToCodeObject(
                            rawDecl as CanonicalCapabilityObjectDescriptor,
                        )
                      : (rawDecl as CodeObjectDeclaration));
            const resolvedScopeLevel: CodeObjectDeclaration["scopeLevel"] =
                resolvedDecl?.scopeLevel ?? "instance";
            const resolvedExtensionId =
                declared?.extensionId ??
                this.#findDeclaration(objectId)?.extensionId ??
                objectId;
            // Always re-verify after awaiting registration acquisition in case the extension was hot-disabled mid-flight.
            this.#assertHandleAllowedOnInstance(
                resolvedScopeLevel,
                resolvedExtensionId,
                objectId,
                context,
            );
            const invocationContext = withResolvedInstanceId(
                context,
                this.#resolveInstanceId,
            );
            const extensionHandleId = await binding.openHandle(
                target as ExtensionJsonValue,
                invocationContext,
            );
            const handleId = randomUUID();
            this.#handles.set(`${objectId}\0${handleId}`, {
                binding,
                extensionHandleId,
                extensionId: resolvedExtensionId,
                ...(context.instance === undefined
                    ? {}
                    : { instance: context.instance }),
                lease,
                scopeLevel: resolvedScopeLevel,
            });
            return handleId;
        } catch (error) {
            lease.release();
            throw error;
        }
    }

    #listAllDeclarations(): readonly {
        readonly codeDeclaration: CodeObjectDeclaration;
        readonly extensionId: string;
        readonly id: string;
        readonly pointId: string;
    }[] {
        const seenIds = new Set<string>();
        const entries: Array<{
            readonly codeDeclaration: CodeObjectDeclaration;
            readonly extensionId: string;
            readonly id: string;
            readonly pointId: string;
        }> = [];
        for (const registration of this.#extensions.listDeclarations(
            capabilityObjects.id,
        )) {
            if (!isCanonicalCapabilityRegistration(registration)) continue;
            const id = registration.id ?? registration.declaration.id;
            if (typeof id !== "string" || id.length === 0) continue;
            seenIds.add(id);
            entries.push({
                codeDeclaration: compileCapabilityToCodeObject(
                    registration.declaration,
                ),
                extensionId: registration.extensionId,
                id,
                pointId: capabilityObjects.id,
            });
        }
        for (const registration of this.#extensions.listDeclarations(objects.id)) {
            const decl = registration.declaration as CodeObjectDeclaration;
            const id = registration.id ?? decl?.id;
            if (typeof id !== "string" || id.length === 0 || seenIds.has(id)) {
                continue;
            }
            seenIds.add(id);
            entries.push({
                codeDeclaration: decl,
                extensionId: registration.extensionId,
                id,
                pointId: objects.id,
            });
        }
        return entries;
    }

    #findDeclaration(objectId: string) {
        return this.#listAllDeclarations().find((entry) => entry.id === objectId);
    }

    #assertInvocationAllowedOnInstance(
        decl: CodeObjectDeclaration,
        extensionId: string,
        methodName: string,
        context: CodeMethodInvocationContext,
    ): void {
        assertCapabilityMethodAccess({
            audience: context.audience,
            decl,
            extensionId,
            ...(context.instance === undefined
                ? {}
                : { instance: context.instance }),
            ...(this.#isExtensionEnabled === undefined
                ? {}
                : { isExtensionEnabled: this.#isExtensionEnabled }),
            ...(context.localOwner === undefined
                ? {}
                : { localOwner: context.localOwner }),
            methodName,
            surfaceLabel: "Namespace",
        });
    }

    #assertHandleAllowedOnInstance(
        scopeLevel: CodeObjectDeclaration["scopeLevel"],
        extensionId: string,
        objectId: string,
        context: CodeMethodInvocationContext,
        boundInstance?: string,
    ): void {
        const targetInstance = context.instance ?? boundInstance;
        assertInstanceExtensionEnabled({
            detailKey: "objectId",
            extensionId,
            ...(targetInstance === undefined
                ? {}
                : { instance: targetInstance }),
            ...(this.#isExtensionEnabled === undefined
                ? {}
                : { isExtensionEnabled: this.#isExtensionEnabled }),
            isOwner:
                context.audience === "native" && context.localOwner === true,
            scopeLevel,
            subjectId: objectId,
            surfaceLabel: "Namespace",
        });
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
        this.#assertHandleAllowedOnInstance(
            entry.scopeLevel,
            entry.extensionId,
            objectId,
            context,
            entry.instance,
        );
        const invocationContext = withResolvedInstanceId(
            context,
            this.#resolveInstanceId,
            entry.instance,
        );
        return (await entry.binding.invokeHandle(
            entry.extensionHandleId,
            method,
            input as ExtensionJsonValue,
            invocationContext,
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

function toCodeObjectDescriptor(
    decl: CodeObjectDeclaration,
    extensionId: string,
    methods: CodeObjectDeclaration["methods"],
    handleMethods: CodeObjectDeclaration["handleMethods"],
    callable: boolean | undefined,
): CodeObjectDescriptor {
    const mapMethod = (method: CodeObjectDeclaration["methods"][number]) => ({
        audiences: method.audiences,
        ...("example" in method ? { example: method.example } : {}),
        inputSchema: method.inputSchema as JsonValue,
        name: method.name,
        ...("outputSchema" in method
            ? { outputSchema: method.outputSchema as JsonValue }
            : {}),
        ...(method.requiresWorkspace === undefined
            ? {}
            : { requiresWorkspace: method.requiresWorkspace }),
        summary: method.summary,
    });
    return {
        ...(callable === undefined ? {} : { callable }),
        ...(callable === true && decl.callableExample !== undefined
            ? { callableExample: decl.callableExample }
            : {}),
        ...(callable === true && decl.callableInterface !== undefined
            ? { callableInterface: decl.callableInterface }
            : {}),
        ...(callable === true && decl.callableSignature !== undefined
            ? { callableSignature: decl.callableSignature }
            : {}),
        extensionId,
        ...(handleMethods === undefined
            ? {}
            : { handleMethods: handleMethods.map(mapMethod) }),
        id: decl.id,
        methods: methods.map(mapMethod),
        ...(decl.requiresWorkspace === undefined
            ? {}
            : { requiresWorkspace: decl.requiresWorkspace }),
        scopeLevel: decl.scopeLevel,
        summary: decl.summary,
    };
}
