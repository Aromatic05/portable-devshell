import {
    satisfiesExtensionVersionRange,
    type ExtensionJsonValue,
    type ExtensionManifest,
} from "@portable-devshell/extension";
import { objects as capabilityObjects, type CanonicalCapabilityObjectDescriptor } from "@portable-devshell/extension/capability";
import type { CodeObjectBinding, CodeObjectInvocationContext } from "@portable-devshell/extension/code";
import type {
    ExtensionObjectCapability,
    ExtensionObjectInvokeInput,
} from "@portable-devshell/extension/object";
import {
    controlErrorCodes,
    createRemoteError,
    toRemoteErrorBody,
} from "@portable-devshell/shared";

import type { ExtensionRegistrationLease } from "../../../Api.js";
import type {
    ExtensionCatalogGeneration,
    ExtensionCatalogRegistration,
} from "../../../discovery/Catalog.js";
import {
    extensionDependencyUnavailable,
    extensionInvalid,
} from "../../../Errors.js";

export interface ExtensionObjectHostPort {
    acquireRegistrationForCaller(
        callerExtensionId: string | undefined,
        pointId: string,
        id: string,
        expected?: Pick<ExtensionCatalogRegistration, "extensionId" | "declaration">,
    ): Promise<ExtensionRegistrationLease>;
    getCatalogExtension(id: string): ExtensionCatalogGeneration | undefined;
    listDeclarations(pointId: string): readonly ExtensionCatalogRegistration[];
}

export interface ExtensionObjectCapabilityControlOptions {
    readonly allowed: boolean;
    readonly callerExtensionId: string;
    readonly host: () => ExtensionObjectHostPort | undefined;
    readonly manifest: ExtensionManifest;
}

function parseCapabilityTarget(path: string): { readonly instance?: string; readonly objectId: string } | undefined {
    const trimmed = path.trim();
    if (trimmed.length === 0) return undefined;
    const instMatch = /^\/instances\/([^/]+)\/([^/]+)$/u.exec(trimmed);
    if (instMatch !== null) return { instance: instMatch[1]!, objectId: instMatch[2]! };
    const bareMatch = /^\/?([a-z][a-z0-9._-]*)$/u.exec(trimmed);
    if (bareMatch !== null) return { objectId: bareMatch[1]! };
    return undefined;
}

export class ExtensionObjectCapabilityControl implements ExtensionObjectCapability {
    readonly #allowed: boolean;
    readonly #callerExtensionId: string;
    readonly #declaredDependencies: ReadonlyMap<string, string>;
    readonly #host: () => ExtensionObjectHostPort | undefined;

    constructor(options: ExtensionObjectCapabilityControlOptions) {
        this.#allowed = options.allowed;
        this.#callerExtensionId = options.callerExtensionId;
        this.#host = options.host;
        const deps = new Map<string, string>();
        for (const [depId, range] of Object.entries(options.manifest.extensionDependencies ?? {})) deps.set(depId, range);
        for (const [depId, range] of Object.entries(options.manifest.optionalExtensionDependencies ?? {})) deps.set(depId, range);
        this.#declaredDependencies = deps;
    }

    async has(path: string, method?: string): Promise<boolean> {
        this.#assertAllowed();
        const target = parseCapabilityTarget(path);
        if (target === undefined) return false;
        const entry = this.#resolveDeclaredEntry(target.objectId);
        if (entry === undefined) return false;
        if (method === undefined) return true;
        const decl = entry.declaration as CanonicalCapabilityObjectDescriptor;
        return Array.isArray(decl.methods) && decl.methods.some((m) => m.name === method);
    }

    async invoke(input: ExtensionObjectInvokeInput): Promise<ExtensionJsonValue | undefined> {
        this.#assertAllowed();
        const target = parseCapabilityTarget(input.path);
        if (target === undefined) {
            throw extensionInvalid(this.#callerExtensionId, `Invalid object target path "${input.path}".`);
        }
        const host = this.#host();
        if (host === undefined) throw extensionDependencyUnavailable(this.#callerExtensionId, target.objectId);
        const entry = this.#resolveDeclaredEntry(target.objectId);
        if (entry === undefined) {
            throw extensionDependencyUnavailable(this.#callerExtensionId, target.objectId);
        }
        if (input.context?.allowedExtensions !== undefined && !input.context.allowedExtensions.includes(entry.extensionId)) {
            throw createRemoteError({
                code: controlErrorCodes.extensionAccessDenied,
                message: `Extension ${entry.extensionId} is not allowed in this invocation context.`,
                retryable: false,
            });
        }
        const acquired = await host.acquireRegistrationForCaller(
            this.#callerExtensionId,
            capabilityObjects.id,
            target.objectId,
            entry,
        );
        try {
            const binding = acquired.registration.binding as CodeObjectBinding;
            const instance = input.context?.instance ?? target.instance;
            const ctx: CodeObjectInvocationContext = Object.freeze({
                audience: input.context?.localOwner ? "native" : "model",
                ...(input.context?.ctxId === undefined ? {} : { ctxId: input.context.ctxId }),
                ...(instance === undefined ? {} : { instance }),
                localOwner: input.context?.localOwner === true,
                parentCallId: `ext:${this.#callerExtensionId}:${target.objectId}:${input.method}`,
                requestId: input.context?.requestId ?? `ext:${this.#callerExtensionId}:${target.objectId}:${input.method}`,
                signal: input.context?.signal ?? new AbortController().signal,
                ...(input.context?.workspace === undefined ? {} : { workspace: input.context.workspace }),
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

    #resolveDeclaredEntry(objectId: string): ExtensionCatalogRegistration | undefined {
        const host = this.#host();
        if (host === undefined) return undefined;
        for (const entry of host.listDeclarations(capabilityObjects.id)) {
            if (entry.id !== objectId) continue;
            const range = this.#declaredDependencies.get(entry.extensionId);
            if (range === undefined) continue;
            const provider = host.getCatalogExtension(entry.extensionId);
            if (provider === undefined || !satisfiesExtensionVersionRange(provider.manifest.version, range)) continue;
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
