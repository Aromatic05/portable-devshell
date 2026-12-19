import { randomUUID } from "node:crypto";
import type { ExtensionJsonValue } from "@portable-devshell/extension";
import {
    compileCapabilityToCodeObject,
    objects as capabilityObjects,
} from "@portable-devshell/extension/capability";
import type { CodeObjectBinding, CodeObjectDeclaration } from "@portable-devshell/extension/code";
import type { JsonValue } from "@portable-devshell/shared";
import type {
    CodeExecutionPrincipal,
    CodeMethodInvocationContext,
    CodeObjectDescriptor,
    CodeObjectProvider,
} from "../../../../object/Api.js";
import type { ExtensionRuntime } from "../../../Api.js";
import type { ExtensionGenerationLease } from "../../../registration/Generation.js";
import type { SecretServiceApi } from "../../../../secret/Api.js";
import {
    acquireAndInvokeCapability,
    assertCapabilityAccess,
    filterAccessibleCapabilityMethods,
    isCanonicalCapabilityRegistration,
    isCapabilityEnabledOnInstance,
    withResolvedInstanceId,
    type InstanceExtensionEnableCheck,
    type InstanceIdResolver,
} from "../capability/Guard.js";

/** Projects Extension-contributed `capability.objects` registrations into Code Mode without activating lazy extensions until invoked. */
export class CodeExtensionObjectService implements CodeObjectProvider {
    readonly #extensions: Pick<ExtensionRuntime, "acquireRegistration" | "listDeclarations">;
    readonly #handles = new Map<
        string,
        {
            readonly binding: CodeObjectBinding;
            readonly extensionHandleId: string;
            readonly extensionId: string;
            readonly instance?: string;
            readonly lease: ExtensionGenerationLease;
            readonly scopeLevel: CodeObjectDeclaration["scopeLevel"];
        }
    >();
    readonly #isExtensionEnabled?: InstanceExtensionEnableCheck;
    readonly #resolveInstanceId?: InstanceIdResolver;
    readonly #secretService?: () => SecretServiceApi | undefined;

    constructor(
        extensions: Pick<ExtensionRuntime, "acquireRegistration" | "listDeclarations">,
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
        const isOwner = principal.audience === "native" && principal.localOwner === true;
        for (const { codeDeclaration: decl, extensionId } of this.#listDeclarations()) {
            if (
                principal.audience === "model" &&
                principal.allowedExtensions !== undefined &&
                !principal.allowedExtensions.includes(extensionId)
            )
                continue;
            const enabled = isCapabilityEnabledOnInstance(
                decl.scopeLevel,
                extensionId,
                instanceName,
                this.#isExtensionEnabled,
            );
            if (!enabled && !isOwner) continue;
            const methods = filterAccessibleCapabilityMethods(decl.methods, {
                audience: principal.audience,
                enabled,
                isOwner,
            });
            const handleMethods =
                !enabled || decl.handleMethods === undefined
                    ? undefined
                    : filterAccessibleCapabilityMethods(decl.handleMethods, {
                          audience: principal.audience,
                          enabled: true,
                          isOwner,
                      });
            const callable = !enabled ? undefined : decl.callable;
            if (methods.length === 0 && callable !== true) continue;
            result.push(
                toCodeObjectDescriptor(decl, extensionId, methods, handleMethods, callable),
            );
        }
        return result;
    }

    describeGlobal(): readonly CodeObjectDescriptor[] {
        return this.#listDeclarations()
            .filter(
                ({ codeDeclaration: decl }) => decl.methods.length > 0 || decl.callable === true,
            )
            .map(({ codeDeclaration: decl, extensionId }) =>
                toCodeObjectDescriptor(
                    decl,
                    extensionId,
                    decl.methods,
                    decl.handleMethods,
                    decl.callable,
                ),
            );
    }

    owns(objectId: string, principal: CodeExecutionPrincipal, targetInstance?: string): boolean {
        return this.describe(principal, targetInstance).some((entry) => entry.id === objectId);
    }

    async invoke(
        objectId: string,
        method: string,
        input: JsonValue,
        context: CodeMethodInvocationContext,
    ): Promise<JsonValue | undefined> {
        const declared = this.#findDeclaration(objectId);
        return (await acquireAndInvokeCapability({
            context,
            decl: declared?.codeDeclaration,
            extensionId: declared?.extensionId,
            extensions: this.#extensions,
            input: input as ExtensionJsonValue,
            isExtensionEnabled: this.#isExtensionEnabled,
            method,
            objectId,
            resolveInstanceId: this.#resolveInstanceId,
            secretService: this.#secretService,
            surfaceLabel: "Namespace",
        })) as JsonValue | undefined;
    }

    async openHandle(
        objectId: string,
        target: JsonValue,
        context: CodeMethodInvocationContext,
    ): Promise<string> {
        const declared = this.#findDeclaration(objectId);
        if (declared !== undefined)
            this.#assertAccess(context, declared.extensionId, objectId, declared.codeDeclaration);
        const { lease, registration } = await this.#extensions.acquireRegistration(
            capabilityObjects.id,
            objectId,
        );
        const binding = registration.binding as CodeObjectBinding;
        if (typeof binding.openHandle !== "function") {
            lease.release();
            throw new TypeError(`Code object ${objectId} does not support handles.`);
        }
        try {
            context.signal.throwIfAborted();
            const resolvedDecl =
                declared?.codeDeclaration ??
                (isCanonicalCapabilityRegistration(registration)
                    ? compileCapabilityToCodeObject(registration.declaration)
                    : undefined);
            const resolvedScopeLevel: CodeObjectDeclaration["scopeLevel"] =
                resolvedDecl?.scopeLevel ?? "instance";
            const resolvedExtensionId =
                (registration as { readonly extensionId?: string }).extensionId ??
                declared?.extensionId ??
                objectId;
            this.#assertAccess(
                context,
                resolvedExtensionId,
                objectId,
                undefined,
                undefined,
                resolvedScopeLevel,
            );
            const extensionHandleId = await binding.openHandle(
                target as ExtensionJsonValue,
                withResolvedInstanceId(context, this.#resolveInstanceId),
            );
            const handleId = randomUUID();
            this.#handles.set(`${objectId}\0${handleId}`, {
                binding,
                extensionHandleId,
                extensionId: resolvedExtensionId,
                lease,
                scopeLevel: resolvedScopeLevel,
                ...(context.instance === undefined ? {} : { instance: context.instance }),
            });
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
        if (entry === undefined || typeof entry.binding.invokeHandle !== "function")
            throw new Error(`Code object handle ${objectId}/${handleId} is not open.`);
        this.#assertAccess(
            context,
            entry.extensionId,
            objectId,
            undefined,
            undefined,
            entry.scopeLevel,
            entry.instance,
        );
        return (await entry.binding.invokeHandle(
            entry.extensionHandleId,
            method,
            input as ExtensionJsonValue,
            withResolvedInstanceId(context, this.#resolveInstanceId, entry.instance),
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

    #listDeclarations(): readonly {
        readonly codeDeclaration: CodeObjectDeclaration;
        readonly extensionId: string;
        readonly id: string;
    }[] {
        const entries: Array<{
            readonly codeDeclaration: CodeObjectDeclaration;
            readonly extensionId: string;
            readonly id: string;
        }> = [];
        for (const registration of this.#extensions.listDeclarations(capabilityObjects.id)) {
            if (!isCanonicalCapabilityRegistration(registration)) continue;
            const id = registration.id ?? registration.declaration.id;
            if (typeof id === "string" && id.length > 0) {
                entries.push({
                    codeDeclaration: compileCapabilityToCodeObject(registration.declaration),
                    extensionId: registration.extensionId,
                    id,
                });
            }
        }
        return entries;
    }

    #findDeclaration(objectId: string) {
        return this.#listDeclarations().find((entry) => entry.id === objectId);
    }

    #assertAccess(
        context: CodeMethodInvocationContext,
        extensionId: string,
        objectId: string,
        decl?: CodeObjectDeclaration,
        methodName?: string,
        scopeLevel?: CodeObjectDeclaration["scopeLevel"],
        boundInstance?: string,
    ): void {
        assertCapabilityAccess({
            audience: context.audience,
            decl,
            extensionId,
            instance: context.instance ?? boundInstance,
            isExtensionEnabled: this.#isExtensionEnabled,
            localOwner: context.localOwner,
            methodName,
            scopeLevel,
            subjectId: objectId,
            surfaceLabel: "Namespace",
        });
    }
}

function toCodeObjectDescriptor(
    decl: CodeObjectDeclaration,
    extensionId: string,
    methods: CodeObjectDeclaration["methods"],
    handleMethods: CodeObjectDeclaration["handleMethods"],
    callable: boolean | undefined,
): CodeObjectDescriptor {
    const mapMethod = (m: CodeObjectDeclaration["methods"][number]) => ({
        audiences: m.audiences,
        ...("example" in m ? { example: m.example } : {}),
        inputSchema: m.inputSchema as JsonValue,
        name: m.name,
        ...("outputSchema" in m ? { outputSchema: m.outputSchema as JsonValue } : {}),
        ...(m.requiresWorkspace === undefined ? {} : { requiresWorkspace: m.requiresWorkspace }),
        summary: m.summary,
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
        ...(handleMethods === undefined ? {} : { handleMethods: handleMethods.map(mapMethod) }),
        id: decl.id,
        methods: methods.map(mapMethod),
        ...(decl.requiresWorkspace === undefined
            ? {}
            : { requiresWorkspace: decl.requiresWorkspace }),
        scopeLevel: decl.scopeLevel,
        summary: decl.summary,
    };
}
