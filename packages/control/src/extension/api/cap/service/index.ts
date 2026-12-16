import {
    satisfiesExtensionVersionRange,
    type ExtensionJsonValue,
    type ExtensionManifest,
} from "@portable-devshell/extension";
import {
    provides,
    type ExtensionServiceBinding,
    type ExtensionServiceCallInput,
    type ExtensionServiceCapability,
    type ExtensionServiceDeclaration,
    type ExtensionServiceDescriptor,
    type ExtensionServiceInvocationContext,
} from "@portable-devshell/extension/service";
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
import {
    parseServiceContractId,
    tryParseServiceContractId,
} from "../../point/service/Declaration.js";
import { validateServicePayload } from "../../point/service/Schema.js";

export interface ExtensionServiceHostPort {
    acquireRegistrationForCaller(
        callerExtensionId: string | undefined,
        pointId: string,
        id: string,
        expected?: Pick<
            ExtensionCatalogRegistration,
            "extensionId" | "declaration"
        >,
    ): Promise<ExtensionRegistrationLease>;
    getCatalogExtension(id: string): ExtensionCatalogGeneration | undefined;
    listDeclarations(pointId: string): readonly ExtensionCatalogRegistration[];
}

export interface ExtensionServiceCapabilityControlOptions {
    readonly allowed: boolean;
    readonly callerExtensionId: string;
    readonly host: () => ExtensionServiceHostPort | undefined;
    readonly manifest: ExtensionManifest;
}

export class ExtensionServiceCapabilityControl
    implements ExtensionServiceCapability
{
    readonly #allowed: boolean;
    readonly #callerExtensionId: string;
    readonly #declaredDependencies: ReadonlyMap<string, string>;
    readonly #host: () => ExtensionServiceHostPort | undefined;

    constructor(options: ExtensionServiceCapabilityControlOptions) {
        this.#allowed = options.allowed;
        this.#callerExtensionId = options.callerExtensionId;
        this.#host = options.host;
        const deps = new Map<string, string>();
        for (const [depId, range] of Object.entries(
            options.manifest.extensionDependencies ?? {},
        )) {
            deps.set(depId, range);
        }
        for (const [depId, range] of Object.entries(
            options.manifest.optionalExtensionDependencies ?? {},
        )) {
            deps.set(depId, range);
        }
        this.#declaredDependencies = deps;
    }

    async has(serviceId: string): Promise<boolean> {
        this.#assertAllowed();
        if (typeof serviceId !== "string" || serviceId.length === 0) {
            return false;
        }
        const parsed = tryParseServiceContractId(serviceId);
        if (parsed === undefined) return false;
        const declaredRange = this.#declaredDependencies.get(
            parsed.providerExtensionId,
        );
        if (declaredRange === undefined) return false;
        const host = this.#host();
        if (host === undefined) return false;
        const provider = host.getCatalogExtension(parsed.providerExtensionId);
        if (
            provider === undefined ||
            !satisfiesExtensionVersionRange(
                provider.manifest.version,
                declaredRange,
            )
        ) {
            return false;
        }
        return host
            .listDeclarations(provides.id)
            .some(
                (entry) =>
                    entry.id === serviceId &&
                    entry.extensionId === parsed.providerExtensionId,
            );
    }

    async list(
        extensionId?: string,
    ): Promise<readonly ExtensionServiceDescriptor[]> {
        this.#assertAllowed();
        if (
            extensionId !== undefined &&
            !this.#declaredDependencies.has(extensionId)
        ) {
            return [];
        }
        const host = this.#host();
        if (host === undefined) return [];
        const descriptors: ExtensionServiceDescriptor[] = [];
        for (const entry of host.listDeclarations(provides.id)) {
            if (extensionId !== undefined && entry.extensionId !== extensionId)
                continue;
            const declaredRange = this.#declaredDependencies.get(
                entry.extensionId,
            );
            if (declaredRange === undefined) continue;
            const provider = host.getCatalogExtension(entry.extensionId);
            if (
                provider === undefined ||
                !satisfiesExtensionVersionRange(
                    provider.manifest.version,
                    declaredRange,
                )
            ) {
                continue;
            }
            const declaration = entry.declaration as ExtensionServiceDeclaration;
            descriptors.push(
                Object.freeze({
                    extensionId: entry.extensionId,
                    id: declaration.id,
                    operations: declaration.operations,
                    summary: declaration.summary,
                    version: declaration.version,
                }),
            );
        }
        return Object.freeze(descriptors);
    }

    async call(
        input: ExtensionServiceCallInput,
    ): Promise<ExtensionJsonValue | undefined> {
        this.#assertAllowed();
        if (
            typeof input.serviceId !== "string" ||
            input.serviceId.length === 0
        ) {
            throw new TypeError("Service call requires a non-empty serviceId.");
        }
        if (
            typeof input.operation !== "string" ||
            input.operation.length === 0
        ) {
            throw new TypeError("Service call requires a non-empty operation.");
        }
        const parsed = parseServiceContractId(input.serviceId);
        const providerId = parsed.providerExtensionId;

        const declaredRange = this.#declaredDependencies.get(providerId);
        if (declaredRange === undefined) {
            throw createRemoteError({
                code: controlErrorCodes.extensionAccessDenied,
                details: {
                    callerExtensionId: this.#callerExtensionId,
                    providerExtensionId: providerId,
                    serviceId: input.serviceId,
                },
                message: `Extension ${this.#callerExtensionId} cannot invoke undeclared dependency ${providerId}.`,
                retryable: false,
            });
        }

        if (
            input.context?.allowedExtensions !== undefined &&
            !input.context.allowedExtensions.includes(providerId)
        ) {
            throw createRemoteError({
                code: controlErrorCodes.extensionAccessDenied,
                details: {
                    callerExtensionId: this.#callerExtensionId,
                    providerExtensionId: providerId,
                    serviceId: input.serviceId,
                },
                message: `Extension ${providerId} is not permitted by caller allowedExtensions ACL.`,
                retryable: false,
            });
        }

        const host = this.#host();
        if (host === undefined) {
            throw extensionDependencyUnavailable(
                providerId,
                "Extension host is unavailable",
                { retryable: true, serviceId: input.serviceId },
            );
        }
        const provider = host.getCatalogExtension(providerId);
        if (provider === undefined) {
            throw extensionDependencyUnavailable(
                providerId,
                "dependency is not installed or enabled",
                { retryable: false, serviceId: input.serviceId },
            );
        }
        if (
            !satisfiesExtensionVersionRange(
                provider.manifest.version,
                declaredRange,
            )
        ) {
            throw extensionDependencyUnavailable(
                providerId,
                `dependency version ${provider.manifest.version} does not satisfy ${declaredRange}`,
                { retryable: false, serviceId: input.serviceId },
            );
        }

        const catalogEntry = host
            .listDeclarations(provides.id)
            .find(
                (entry) =>
                    entry.id === input.serviceId &&
                    entry.extensionId === providerId,
            );
        if (catalogEntry === undefined) {
            throw extensionDependencyUnavailable(
                providerId,
                `service ${input.serviceId} is not declared by ${providerId}`,
                { retryable: false, serviceId: input.serviceId },
            );
        }

        const declaration =
            catalogEntry.declaration as ExtensionServiceDeclaration;
        const operationDecl = declaration.operations.find(
            (candidate) => candidate.name === input.operation,
        );
        if (operationDecl === undefined) {
            throw extensionInvalid(
                providerId,
                `service ${input.serviceId} does not declare operation ${input.operation}`,
            );
        }

        const payload = input.input ?? {};
        validateServicePayload(
            operationDecl.inputSchema,
            payload,
            `${input.serviceId}.${input.operation} input`,
        );

        let acquired: ExtensionRegistrationLease;
        try {
            acquired = await host.acquireRegistrationForCaller(
                this.#callerExtensionId,
                provides.id,
                input.serviceId,
                catalogEntry,
            );
        } catch (error) {
            throw extensionDependencyUnavailable(
                providerId,
                error instanceof Error ? error.message : String(error),
                {
                    cause: error,
                    retryable: true,
                    serviceId: input.serviceId,
                },
            );
        }

        try {
            const binding = acquired.registration
                .binding as ExtensionServiceBinding;
            const invocation: ExtensionServiceInvocationContext = Object.freeze(
                {
                    ...(input.context?.allowedExtensions === undefined
                        ? {}
                        : {
                              allowedExtensions: [
                                  ...input.context.allowedExtensions,
                              ],
                          }),
                    callerExtensionId: this.#callerExtensionId,
                    ...(input.context?.ctxId === undefined
                        ? {}
                        : { ctxId: input.context.ctxId }),
                    ...(input.context?.entryInstance === undefined
                        ? {}
                        : { entryInstance: input.context.entryInstance }),
                    ...(input.context?.instance === undefined
                        ? {}
                        : { instance: input.context.instance }),
                    ...(input.context?.localOwner === undefined
                        ? {}
                        : { localOwner: input.context.localOwner }),
                    ...(input.context?.requestId === undefined
                        ? {}
                        : { requestId: input.context.requestId }),
                    signal:
                        input.context?.signal ?? new AbortController().signal,
                    ...(input.context?.workspace === undefined
                        ? {}
                        : { workspace: input.context.workspace }),
                },
            );
            let result: ExtensionJsonValue | undefined;
            try {
                result = await binding.invoke(
                    input.operation,
                    payload,
                    invocation,
                );
            } catch (error) {
                if (isProviderFaultError(error)) {
                    throw extensionDependencyUnavailable(
                        providerId,
                        error instanceof Error ? error.message : String(error),
                        {
                            cause: error,
                            retryable: true,
                            serviceId: input.serviceId,
                        },
                    );
                }
                throw error;
            }
            if (
                "outputSchema" in operationDecl &&
                operationDecl.outputSchema !== undefined
            ) {
                validateServicePayload(
                    operationDecl.outputSchema,
                    result ?? null,
                    `${input.serviceId}.${input.operation} output`,
                );
            }
            return result;
        } finally {
            acquired.lease.release();
        }
    }

    #assertAllowed(): void {
        if (this.#allowed) return;
        throw createRemoteError({
            code: controlErrorCodes.extensionAccessDenied,
            details: {
                capability: "services",
                extensionId: this.#callerExtensionId,
            },
            message: `Extension ${this.#callerExtensionId} does not declare the services capability.`,
            retryable: false,
        });
    }
}

function isProviderFaultError(error: unknown): boolean {
    const body = toRemoteErrorBody(error);
    if (
        body?.code === controlErrorCodes.extensionFailed ||
        body?.code === controlErrorCodes.extensionNotActive ||
        body?.code === controlErrorCodes.extensionNotFound
    ) {
        return true;
    }
    if (error instanceof Error) {
        const message = error.message;
        if (
            message.includes("sandbox faulted") ||
            message.includes("sandbox closed") ||
            message.includes("sandbox terminated") ||
            message.includes("Extension sandbox") ||
            message.includes("Extension host is stopping")
        ) {
            return true;
        }
    }
    return false;
}
