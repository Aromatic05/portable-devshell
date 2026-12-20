import {
    satisfiesExtensionVersionRange,
    type ExtensionJsonValue,
    type ExtensionManifest,
} from "@portable-devshell/extension";
import {
    objects as capabilityObjects,
    type CanonicalCapabilityObjectDescriptor,
} from "@portable-devshell/extension/capability";
import type {
    CodeObjectBinding,
    CodeObjectInvocationContext,
} from "@portable-devshell/extension/code";
import type {
    ExtensionObjectCapability,
    ExtensionObjectInvokeInput,
} from "@portable-devshell/extension/object";
import { controlErrorCodes, createRemoteError, toRemoteErrorBody } from "@portable-devshell/shared";
import type { ExtensionRegistrationLease } from "../../../Api.js";
import type {
    ExtensionCatalogGeneration,
    ExtensionCatalogRegistration,
} from "../../../discovery/Catalog.js";
import { extensionDependencyUnavailable, extensionInvalid } from "../../../Errors.js";
import {
    assertCapabilityAccess,
    type InstanceExtensionEnableCheck,
} from "../../point/capability/Guard.js";

interface ExtensionObjectHostPort {
    acquireRegistrationForCaller(
        callerExtensionId: string | undefined,
        pointId: string,
        id: string,
        expected?: Pick<ExtensionCatalogRegistration, "extensionId" | "declaration">,
    ): Promise<ExtensionRegistrationLease>;
    getCatalogExtension(id: string): ExtensionCatalogGeneration | undefined;
    listDeclarations(pointId: string): readonly ExtensionCatalogRegistration[];
}

function parseCapabilityTarget(
    path: string,
):
    | { readonly extensionId?: string; readonly instance?: string; readonly objectId: string }
    | undefined {
    const trimmed = path.trim();
    if (trimmed.length === 0) return undefined;
    const inst = /^\/instances\/([^/]+)\/([^/]+)$/u.exec(trimmed);
    if (inst !== null) return { instance: inst[1]!, objectId: inst[2]! };
    const ctrl = /^\/extensions\/([^/]+)(?:\/([^/]+))?$/u.exec(trimmed);
    if (ctrl !== null) return { extensionId: ctrl[1]!, objectId: ctrl[2] ?? ctrl[1]! };
    const bare = /^\/?([a-z][a-z0-9._-]*)$/u.exec(trimmed);
    return bare === null ? undefined : { objectId: bare[1]! };
}

export class ExtensionObjectCapabilityControl implements ExtensionObjectCapability {
    readonly #allowed: boolean;
    readonly #callerExtensionId: string;
    readonly #declaredDependencies: ReadonlyMap<string, string>;
    readonly #host: () => ExtensionObjectHostPort | undefined;
    readonly #isExtensionEnabled?: InstanceExtensionEnableCheck | undefined;

    constructor(options: {
        readonly allowed: boolean;
        readonly callerExtensionId: string;
        readonly host: () => ExtensionObjectHostPort | undefined;
        readonly isExtensionEnabled?: InstanceExtensionEnableCheck | undefined;
        readonly manifest: ExtensionManifest;
    }) {
        this.#allowed = options.allowed;
        this.#callerExtensionId = options.callerExtensionId;
        this.#host = options.host;
        this.#isExtensionEnabled = options.isExtensionEnabled;
        this.#declaredDependencies = new Map([
            ...Object.entries(options.manifest.extensionDependencies ?? {}),
            ...Object.entries(options.manifest.optionalExtensionDependencies ?? {}),
        ]);
    }

    async has(path: string, method?: string): Promise<boolean> {
        this.#assertAllowed();
        const target = parseCapabilityTarget(path);
        const entry =
            target === undefined
                ? undefined
                : this.#resolveDeclaredEntry(target.objectId, target.extensionId);
        if (entry === undefined) return false;
        if (method === undefined) return true;
        const decl = entry.declaration as CanonicalCapabilityObjectDescriptor;
        return Array.isArray(decl.methods) && decl.methods.some((m) => m.name === method);
    }

    async invoke(input: ExtensionObjectInvokeInput): Promise<ExtensionJsonValue | undefined> {
        this.#assertAllowed();
        const target = parseCapabilityTarget(input.path);
        if (target === undefined)
            throw extensionInvalid(
                this.#callerExtensionId,
                `Invalid object target path "${input.path}".`,
            );
        const host = this.#host();
        const entry =
            host === undefined
                ? undefined
                : this.#resolveDeclaredEntry(target.objectId, target.extensionId);
        if (host === undefined || entry === undefined)
            throw extensionDependencyUnavailable(this.#callerExtensionId, target.objectId);
        if (
            input.context?.allowedExtensions !== undefined &&
            !input.context.allowedExtensions.includes(entry.extensionId)
        ) {
            throw createRemoteError({
                code: controlErrorCodes.extensionAccessDenied,
                message: `Extension ${entry.extensionId} is not allowed in this invocation context.`,
                retryable: false,
            });
        }
        const decl = entry.declaration as CanonicalCapabilityObjectDescriptor;
        if (!Array.isArray(decl.methods) || !decl.methods.some((m) => m.name === input.method)) {
            throw createRemoteError({
                code: controlErrorCodes.invalidTarget,
                message: `Method "${input.method}" does not exist on capability object "${target.objectId}".`,
                retryable: false,
            });
        }
        const instance = input.context?.instance ?? target.instance;
        const isOwner = input.context?.localOwner === true;
        if (decl.scopeLevel === "instance" && instance === undefined && !isOwner) {
            throw createRemoteError({
                code: controlErrorCodes.invalidTarget,
                message: `Capability object "${target.objectId}" requires a bound instance.`,
                retryable: false,
            });
        }
        assertCapabilityAccess({
            audience: isOwner ? "native" : "model",
            decl,
            extensionId: entry.extensionId,
            instance,
            isExtensionEnabled: this.#isExtensionEnabled,
            localOwner: isOwner,
            methodName: input.method,
            surfaceLabel: "Namespace",
        });
        const acquired = await host.acquireRegistrationForCaller(
            this.#callerExtensionId,
            capabilityObjects.id,
            target.objectId,
            entry,
        );
        try {
            const binding = acquired.registration.binding as CodeObjectBinding;
            const ctx: CodeObjectInvocationContext = Object.freeze({
                ...(input.context?.allowedExtensions === undefined
                    ? {}
                    : { allowedExtensions: input.context.allowedExtensions }),
                audience: isOwner ? "native" : "model",
                ...(input.context?.ctxId === undefined ? {} : { ctxId: input.context.ctxId }),
                ...(input.context?.entryInstance === undefined
                    ? {}
                    : { entryInstance: input.context.entryInstance }),
                ...(instance === undefined ? {} : { instance }),
                localOwner: isOwner,
                parentCallId: `ext:${this.#callerExtensionId}:${target.objectId}:${input.method}`,
                requestId:
                    input.context?.requestId ??
                    `ext:${this.#callerExtensionId}:${target.objectId}:${input.method}`,
                signal: input.context?.signal ?? new AbortController().signal,
                ...(input.context?.workspace === undefined
                    ? {}
                    : { workspace: input.context.workspace }),
            });
            return await binding.invoke(input.method, input.input ?? {}, ctx);
        } catch (error) {
            const body = toRemoteErrorBody(error);
            if (body !== undefined) throw createRemoteError(body);
            throw error;
        } finally {
            acquired.lease.release();
        }
    }

    #resolveDeclaredEntry(
        objectId: string,
        expectedExtensionId?: string,
    ): ExtensionCatalogRegistration | undefined {
        const host = this.#host();
        if (host === undefined) return undefined;
        for (const entry of host.listDeclarations(capabilityObjects.id)) {
            if (
                entry.id !== objectId ||
                (expectedExtensionId !== undefined && entry.extensionId !== expectedExtensionId)
            )
                continue;
            const range = this.#declaredDependencies.get(entry.extensionId);
            const provider =
                range === undefined ? undefined : host.getCatalogExtension(entry.extensionId);
            if (
                provider !== undefined &&
                satisfiesExtensionVersionRange(provider.manifest.version, range!)
            )
                return entry;
        }
        return undefined;
    }

    #assertAllowed(): void {
        if (!this.#allowed) {
            throw createRemoteError({
                code: controlErrorCodes.extensionAccessDenied,
                message: `Extension ${this.#callerExtensionId} did not declare the "objects" capability.`,
                retryable: false,
            });
        }
    }
}
