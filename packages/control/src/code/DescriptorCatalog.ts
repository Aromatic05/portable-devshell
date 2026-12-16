import type {
    CodeDescribeRequest,
    CodeDescribeResult,
} from "@portable-devshell/shared";

import type {
    CodeExecutionPrincipal,
    CodeObjectDescriptor,
    CodeObjectProvider,
} from "./Api.js";
import {
    emitMethodDts,
    emitObjectDts,
    emitOverviewDts,
} from "./schema/DtsEmitter.js";

export class DescriptorCatalog {
    readonly #providers = new Set<CodeObjectProvider>();

    constructor(providers: readonly CodeObjectProvider[] = []) {
        for (const provider of providers) {
            this.#providers.add(provider);
        }
    }

    register(provider: CodeObjectProvider): () => void {
        this.#providers.add(provider);
        return () => {
            this.#providers.delete(provider);
        };
    }

    collect(
        principal: CodeExecutionPrincipal,
        instance?: string,
    ): CodeObjectDescriptor[] {
        const merged = new Map<string, CodeObjectDescriptor>();
        for (const provider of this.#providers) {
            for (const descriptor of provider.describe(principal, instance)) {
                if (
                    principal.audience === "model" &&
                    descriptor.extensionId !== undefined &&
                    principal.allowedExtensions !== undefined &&
                    !principal.allowedExtensions.includes(
                        descriptor.extensionId,
                    )
                ) {
                    continue;
                }
                const filteredMethods = descriptor.methods.filter((method) =>
                    method.audiences.includes(principal.audience),
                );
                const filteredHandleMethods =
                    descriptor.handleMethods === undefined
                        ? undefined
                        : descriptor.handleMethods.filter((method) =>
                              method.audiences.includes(principal.audience),
                          );
                if (
                    filteredMethods.length === 0 &&
                    descriptor.callable !== true
                ) {
                    continue;
                }
                if (!merged.has(descriptor.id)) {
                    merged.set(descriptor.id, {
                        ...descriptor,
                        ...(filteredHandleMethods === undefined
                            ? {}
                            : { handleMethods: filteredHandleMethods }),
                        methods: filteredMethods,
                    });
                }
            }
        }
        return [...merged.values()].sort((a, b) => a.id.localeCompare(b.id));
    }

    /**
     * Collects the global, instance-independent catalog of all object and method
     * definitions across all registered providers. Used strictly as the static
     * syntax input for Lark CFG generation (never filtered by instance mounts,
     * allowedExtensions, or caller permissions).
     */
    collectGlobal(): CodeObjectDescriptor[] {
        const merged = new Map<string, CodeObjectDescriptor>();
        for (const provider of this.#providers) {
            const descriptors = provider.describeGlobal();
            for (const descriptor of descriptors) {
                if (
                    descriptor.methods.length === 0 &&
                    descriptor.callable !== true
                ) {
                    continue;
                }
                const existing = merged.get(descriptor.id);
                if (existing === undefined) {
                    merged.set(descriptor.id, {
                        ...descriptor,
                        ...(descriptor.handleMethods === undefined
                            ? {}
                            : {
                                  handleMethods: [...descriptor.handleMethods].sort(
                                      (a, b) => a.name.localeCompare(b.name),
                                  ),
                              }),
                        methods: [...descriptor.methods].sort((a, b) =>
                            a.name.localeCompare(b.name),
                        ),
                    });
                    continue;
                }
                const methodMap = new Map(
                    existing.methods.map((method) => [method.name, method]),
                );
                for (const method of descriptor.methods) {
                    if (!methodMap.has(method.name)) {
                        methodMap.set(method.name, method);
                    }
                }
                const handleMethodMap = new Map(
                    (existing.handleMethods ?? []).map((method) => [
                        method.name,
                        method,
                    ]),
                );
                for (const method of descriptor.handleMethods ?? []) {
                    if (!handleMethodMap.has(method.name)) {
                        handleMethodMap.set(method.name, method);
                    }
                }
                merged.set(descriptor.id, {
                    ...existing,
                    ...(existing.callable === true || descriptor.callable === true
                        ? { callable: true }
                        : {}),
                    ...(handleMethodMap.size === 0
                        ? {}
                        : {
                              handleMethods: [...handleMethodMap.values()].sort(
                                  (a, b) => a.name.localeCompare(b.name),
                              ),
                          }),
                    methods: [...methodMap.values()].sort((a, b) =>
                        a.name.localeCompare(b.name),
                    ),
                });
            }
        }
        return [...merged.values()].sort((a, b) => a.id.localeCompare(b.id));
    }

    findProvider(
        objectId: string,
        principal: CodeExecutionPrincipal,
        instance?: string,
    ): CodeObjectProvider {
        for (const provider of this.#providers) {
            if (provider.owns(objectId, principal, instance)) return provider;
        }
        throw new TypeError(`Unknown namespace: devshell.${objectId}`);
    }

    describe(
        request: CodeDescribeRequest,
        principal: CodeExecutionPrincipal,
    ): CodeDescribeResult {
        const instance = request.instance ?? principal.instance;
        const objects = this.collect(principal, instance);
        const namespaces = objects.map((obj) => obj.id);
        const dts = this.renderDts(objects, request.target, request.filter);
        return { dts, namespaces };
    }

    renderDts(
        objects: readonly CodeObjectDescriptor[],
        target?: string,
        filter?: string,
    ): string {
        if (target === undefined || target.trim().length === 0) {
            return emitOverviewDts(objects, filter);
        }
        const normalized = target.trim().replace(/^devshell\./u, "");
        const exact = objects.find((obj) => obj.id === normalized);
        if (exact !== undefined) {
            return emitObjectDts(exact, filter);
        }
        const dotIndex = normalized.indexOf(".");
        if (dotIndex > 0) {
            const ns = normalized.slice(0, dotIndex);
            const methodName = normalized.slice(dotIndex + 1);
            const parent = objects.find((obj) => obj.id === ns);
            if (parent !== undefined) {
                const exactMethod =
                    parent.methods.find((method) => method.name === methodName) ??
                    parent.handleMethods?.find(
                        (method) => method.name === methodName,
                    );
                if (exactMethod !== undefined && filter === undefined) {
                    return emitMethodDts(parent, exactMethod);
                }
                return emitObjectDts(parent, filter ?? methodName);
            }
        }
        return [
            `// Unknown namespace "${target}".`,
            `// Available namespaces: ${objects.map((obj) => obj.id).join(", ")}`,
        ].join("\n");
    }
}
