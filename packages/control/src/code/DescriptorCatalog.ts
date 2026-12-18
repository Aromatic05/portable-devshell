import type { CodeDescribeRequest, CodeDescribeResult } from "@portable-devshell/shared";

import type { CodeExecutionPrincipal, CodeObjectDescriptor, CodeObjectProvider } from "./Api.js";
import { emitMethodDts, emitObjectDts, emitOverviewDts } from "./schema/DtsEmitter.js";

const mergeByName = <T extends { readonly name: string }>(
    base: readonly T[] = [],
    next: readonly T[] = [],
): T[] => {
    const map = new Map(base.map((item) => [item.name, item]));
    for (const item of next) if (!map.has(item.name)) map.set(item.name, item);
    return [...map.values()].sort((a, b) => a.name.localeCompare(b.name));
};

const sortDescriptors = (map: Map<string, CodeObjectDescriptor>): CodeObjectDescriptor[] =>
    [...map.values()].sort((a, b) => a.id.localeCompare(b.id));

export class DescriptorCatalog {
    readonly #providers: Set<CodeObjectProvider>;

    constructor(providers: readonly CodeObjectProvider[] = []) {
        this.#providers = new Set(providers);
    }

    register(provider: CodeObjectProvider): () => void {
        this.#providers.add(provider);
        return () => {
            this.#providers.delete(provider);
        };
    }

    collect(principal: CodeExecutionPrincipal, instance?: string): CodeObjectDescriptor[] {
        const merged = new Map<string, CodeObjectDescriptor>();
        const allowed = principal.audience === "model" ? principal.allowedExtensions : undefined;
        const forAudience = <T extends { readonly audiences: readonly string[] }>(
            items: readonly T[],
        ) => items.filter((m) => m.audiences.includes(principal.audience));

        for (const provider of this.#providers) {
            for (const descriptor of provider.describe(principal, instance)) {
                if (
                    descriptor.extensionId !== undefined &&
                    allowed !== undefined &&
                    !allowed.includes(descriptor.extensionId)
                ) {
                    continue;
                }
                const methods = forAudience(descriptor.methods);
                if (
                    (methods.length === 0 && descriptor.callable !== true) ||
                    merged.has(descriptor.id)
                ) {
                    continue;
                }
                merged.set(descriptor.id, {
                    ...descriptor,
                    ...(descriptor.handleMethods === undefined
                        ? {}
                        : { handleMethods: forAudience(descriptor.handleMethods) }),
                    methods,
                });
            }
        }
        return sortDescriptors(merged);
    }

    /**
     * Global, instance-independent catalog across all providers. Used strictly as
     * static syntax input for Lark CFG generation (never filtered by caller scope).
     */
    collectGlobal(): CodeObjectDescriptor[] {
        const merged = new Map<string, CodeObjectDescriptor>();
        for (const provider of this.#providers) {
            for (const descriptor of provider.describeGlobal()) {
                if (descriptor.methods.length === 0 && descriptor.callable !== true) continue;
                const existing = merged.get(descriptor.id);
                const handleMethods = mergeByName(
                    existing?.handleMethods,
                    descriptor.handleMethods,
                );
                const base = existing ?? descriptor;
                const next: CodeObjectDescriptor = {
                    ...base,
                    ...(existing?.callable === true || descriptor.callable === true
                        ? { callable: true }
                        : {}),
                    methods: mergeByName(existing?.methods, descriptor.methods),
                };
                if (handleMethods.length > 0) {
                    merged.set(descriptor.id, { ...next, handleMethods });
                } else {
                    const { handleMethods: _omit, ...withoutHandles } = next;
                    merged.set(
                        descriptor.id,
                        existing === undefined && descriptor.handleMethods !== undefined
                            ? { ...withoutHandles, handleMethods: [] }
                            : withoutHandles,
                    );
                }
            }
        }
        return sortDescriptors(merged);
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

    describe(request: CodeDescribeRequest, principal: CodeExecutionPrincipal): CodeDescribeResult {
        const objects = this.collect(principal, request.instance ?? principal.instance);
        return {
            dts: this.renderDts(objects, request.target, request.filter),
            namespaces: objects.map((obj) => obj.id),
        };
    }

    renderDts(objects: readonly CodeObjectDescriptor[], target?: string, filter?: string): string {
        const trimmed = target?.trim();
        if (trimmed === undefined || trimmed.length === 0) return emitOverviewDts(objects, filter);
        const normalized = trimmed.replace(/^devshell\./u, "");
        const exact = objects.find((obj) => obj.id === normalized);
        if (exact !== undefined) return emitObjectDts(exact, filter);

        const dotIndex = normalized.indexOf(".");
        if (dotIndex > 0) {
            const parent = objects.find((obj) => obj.id === normalized.slice(0, dotIndex));
            if (parent !== undefined) {
                const methodName = normalized.slice(dotIndex + 1);
                const exactMethod =
                    parent.methods.find((m) => m.name === methodName) ??
                    parent.handleMethods?.find((m) => m.name === methodName);
                return exactMethod !== undefined && filter === undefined
                    ? emitMethodDts(parent, exactMethod)
                    : emitObjectDts(parent, filter ?? methodName);
            }
        }
        return [
            `// Unknown namespace "${target}".`,
            `// Available namespaces: ${objects.map((obj) => obj.id).join(", ")}`,
        ].join("\n");
    }
}
