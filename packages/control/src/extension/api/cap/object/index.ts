import {
    satisfiesExtensionVersionRange,
    type ExtensionJsonValue,
    type ExtensionManifest,
} from "@portable-devshell/extension";
import type {
    ExtensionObjectCallContext,
    ExtensionObjectCapability,
    ExtensionObjectInvokeInput,
} from "@portable-devshell/extension/object";
import {
    controlErrorCodes,
    createRemoteError,
    statelessMcpContextId,
    toRemoteErrorBody,
    type JsonValue,
} from "@portable-devshell/shared";
import {
    ObjectError,
    parseObjectPath,
    statelessContextIdForInstance,
} from "../../../../object/Public.js";
import type {
    Actor,
    ObjectDefinition,
    ObjectDispatcher,
    ObjectRegistry,
    Principal,
} from "../../../../object/Api.js";
import type { ExtensionCatalogGeneration } from "../../../discovery/Catalog.js";
import { extensionDependencyUnavailable, extensionInvalid } from "../../../Errors.js";

interface ExtensionObjectHostPort {
    getCatalogExtension(id: string): ExtensionCatalogGeneration | undefined;
}

export class ExtensionObjectCapabilityControl implements ExtensionObjectCapability {
    readonly #allowed: boolean;
    readonly #callerExtensionId: string;
    readonly #declaredDependencies: ReadonlyMap<string, string>;
    readonly #dispatcher: () => ObjectDispatcher | undefined;
    readonly #host: () => ExtensionObjectHostPort | undefined;
    readonly #registry: () => ObjectRegistry | undefined;

    constructor(options: {
        readonly allowed: boolean;
        readonly callerExtensionId: string;
        readonly dispatcher: () => ObjectDispatcher | undefined;
        readonly host: () => ExtensionObjectHostPort | undefined;
        readonly manifest: ExtensionManifest;
        readonly registry: () => ObjectRegistry | undefined;
    }) {
        this.#allowed = options.allowed;
        this.#callerExtensionId = options.callerExtensionId;
        this.#dispatcher = options.dispatcher;
        this.#host = options.host;
        this.#registry = options.registry;
        this.#declaredDependencies = new Map([
            ...Object.entries(options.manifest.extensionDependencies ?? {}),
            ...Object.entries(options.manifest.optionalExtensionDependencies ?? {}),
        ]);
    }

    async has(path: string, method?: string): Promise<boolean> {
        this.#assertAllowed();
        const dispatcher = this.#dispatcher();
        const target = this.#resolveAuthorizedTarget(path);
        if (dispatcher === undefined || target === undefined || !target.ok) return false;
        const probePrincipal: Principal = Object.freeze({
            actor: Object.freeze({
                extensionId: this.#callerExtensionId,
                kind: "extension" as const,
                parentActor: Object.freeze({
                    kind: "system" as const,
                    subjectId: "extension-object-probe",
                }),
            }),
            audience: "human" as const,
            effectiveSpace: Object.freeze({ kind: "root" as const }),
        });
        if (method !== undefined) {
            return dispatcher.explain(probePrincipal, target.canonicalPath, method).allowed;
        }
        try {
            return !dispatcher.resolve(probePrincipal, target.canonicalPath)
                .disabledMaintenanceFacet;
        } catch {
            return false;
        }
    }

    async invoke(input: ExtensionObjectInvokeInput): Promise<ExtensionJsonValue | undefined> {
        this.#assertAllowed();
        const dispatcher = this.#dispatcher();
        const registry = this.#registry();
        const target = this.#resolveAuthorizedTarget(input.path);
        if (target === undefined) {
            throw extensionInvalid(
                this.#callerExtensionId,
                `Invalid object target path "${input.path}".`,
            );
        }
        if (!target.ok) {
            throw extensionDependencyUnavailable(this.#callerExtensionId, target.targetId);
        }
        if (dispatcher === undefined || registry === undefined) {
            throw extensionDependencyUnavailable(this.#callerExtensionId, target.def.id);
        }
        if (
            input.context?.allowedExtensions !== undefined &&
            !input.context.allowedExtensions.includes(target.extensionId)
        ) {
            throw createRemoteError({
                code: controlErrorCodes.extensionAccessDenied,
                message: `Extension ${target.extensionId} is not allowed in this invocation context.`,
                retryable: false,
            });
        }
        const principal = this.#buildPrincipal(registry, input.context);
        try {
            return (await dispatcher.invoke(
                principal,
                target.canonicalPath,
                input.method,
                (input.input ?? {}) as JsonValue,
                {
                    ...(input.context?.allowedExtensions === undefined
                        ? {}
                        : { invocation: { allowedExtensions: input.context.allowedExtensions } }),
                    ...(input.context?.workspace === undefined
                        ? {}
                        : { resolvedWorkspace: input.context.workspace }),
                    ...(input.context?.signal === undefined
                        ? {}
                        : { signal: input.context.signal }),
                },
            )) as ExtensionJsonValue | undefined;
        } catch (error) {
            if (error instanceof ObjectError) {
                throw createRemoteError({
                    code:
                        error.code === "object.permissionDenied"
                            ? controlErrorCodes.ownerAccessDenied
                            : controlErrorCodes.invalidTarget,
                    ...(error.details === undefined
                        ? {}
                        : { details: error.details as Record<string, JsonValue> }),
                    message: error.message,
                    retryable: false,
                });
            }
            const body = toRemoteErrorBody(error);
            if (body !== undefined) throw createRemoteError(body);
            throw error;
        }
    }

    #resolveAuthorizedTarget(rawPath: string):
        | {
              readonly canonicalPath: string;
              readonly def: ObjectDefinition;
              readonly extensionId: string;
              readonly ok: true;
          }
        | { readonly ok: false; readonly targetId: string }
        | undefined {
        const trimmed = rawPath.trim();
        const parsed = parseObjectPath(trimmed);
        if (parsed === undefined) return undefined;
        const host = this.#host();
        const registry = this.#registry();
        if (host === undefined || registry === undefined) {
            return { ok: false, targetId: trimmed };
        }
        let canonicalPath = trimmed;
        let def: ObjectDefinition | undefined;
        if (parsed.kind === "instance" && parsed.capabilityId !== undefined) {
            const inst = registry.getInstanceByName(parsed.instanceKey);
            const cap =
                inst === undefined
                    ? undefined
                    : registry.getCapability(inst.id, parsed.capabilityId);
            def = cap === undefined ? undefined : registry.getDefinition(cap.definitionId);
        } else if (parsed.kind === "control") {
            canonicalPath = parsed.objectId;
            let ctrl = registry.getControlObject(canonicalPath);
            if (ctrl === undefined) {
                const match = /^\/extensions\/([^/]+)\/([^/]+)$/u.exec(canonicalPath);
                if (match !== null && match[1] === match[2]) {
                    canonicalPath = `/extensions/${match[1]}`;
                    ctrl = registry.getControlObject(canonicalPath);
                }
            }
            def = ctrl === undefined ? undefined : registry.getDefinition(ctrl.definitionId);
        }
        const extensionId = def?.extensionId;
        if (def === undefined || extensionId === undefined) {
            return {
                ok: false,
                targetId:
                    parsed.kind === "instance" && parsed.capabilityId !== undefined
                        ? parsed.capabilityId
                        : trimmed,
            };
        }
        const range = this.#declaredDependencies.get(extensionId);
        const provider = range === undefined ? undefined : host.getCatalogExtension(extensionId);
        if (
            range === undefined ||
            provider === undefined ||
            !satisfiesExtensionVersionRange(provider.manifest.version, range)
        ) {
            return { ok: false, targetId: def.id };
        }
        return {
            canonicalPath,
            def,
            extensionId,
            ok: true,
        };
    }

    #buildPrincipal(
        registry: ObjectRegistry,
        context: ExtensionObjectCallContext | undefined,
    ): Principal {
        const requestId = context?.requestId;
        if (context?.localOwner === true) {
            const parentActor: Actor = Object.freeze({
                channel: "local-socket" as const,
                kind: "owner" as const,
                subjectId: `extension:${this.#callerExtensionId}`,
            });
            return Object.freeze({
                actor: Object.freeze({
                    extensionId: this.#callerExtensionId,
                    kind: "extension" as const,
                    parentActor,
                }),
                audience: "human" as const,
                effectiveSpace: Object.freeze({ kind: "root" as const }),
                ...(requestId === undefined ? {} : { requestId }),
            });
        }
        const rawCtxId = context?.ctxId;
        const isStateless =
            rawCtxId === undefined ||
            rawCtxId === statelessMcpContextId ||
            rawCtxId.startsWith("stateless-");
        let entryName: string | undefined;
        let entryRecord: ReturnType<ObjectRegistry["getInstanceByName"]>;
        if (!isStateless) {
            if (context?.entryInstance !== undefined) {
                entryName = context.entryInstance;
                entryRecord = registry.getInstanceByName(entryName);
            } else {
                const ctxRecord = registry.getContext(rawCtxId);
                if (ctxRecord !== undefined) {
                    entryRecord = registry.getInstanceById(ctxRecord.entryInstanceId);
                    entryName = entryRecord?.name;
                }
            }
        } else {
            entryName = context?.entryInstance ?? context?.instance;
            entryRecord =
                entryName === undefined ? undefined : registry.getInstanceByName(entryName);
        }
        const entryInstanceId = entryRecord?.id ?? "";
        const entryInstanceName = entryRecord?.name ?? entryName ?? "";
        const ctxId = isStateless
            ? entryRecord === undefined
                ? `stateless-${entryInstanceId}`
                : statelessContextIdForInstance(entryRecord.id)
            : rawCtxId;
        const parentActor: Actor = Object.freeze({
            entryInstanceId,
            entryInstanceName,
            kind: "mcp-client" as const,
            subjectId: isStateless ? `extension:${this.#callerExtensionId}` : ctxId,
        });
        return Object.freeze({
            actor: Object.freeze({
                extensionId: this.#callerExtensionId,
                kind: "extension" as const,
                parentActor,
            }),
            audience: "model" as const,
            effectiveSpace: Object.freeze({
                ctxId,
                entryInstanceId,
                entryInstanceName,
                kind: "context" as const,
                ...(isStateless ? { stateless: true as const } : {}),
            }),
            ...(requestId === undefined ? {} : { requestId }),
        });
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
