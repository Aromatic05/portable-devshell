import type {
    ExtensionJsonValue,
    ExtensionPointDeclaration,
} from "@portable-devshell/extension";

export interface ExtensionPointValidationContext {
    readonly codeDirectory: string;
    readonly extensionId: string;
    readonly id: string;
}

/**
 * Host-authoritative privilege and space scope bound to an opaque
 * `invocationToken` inside `SandboxInvocationTracker`. Never trusted from the
 * sandbox isolate.
 */
export interface ExtensionPointSandboxInvocationScope {
    readonly allowedExtensions?: readonly string[];
    readonly ctxId?: string;
    readonly entryInstance?: string;
    readonly instance?: string;
    readonly localOwner: boolean;
    readonly requestId?: string;
    readonly workspace?: string;
}

export interface ExtensionPointSandboxInvokeOptions {
    /** Deliver a resource created during cancellation so the caller can release it. */
    readonly acceptLateResult?: boolean;
    readonly interfacePort?: ExtensionPointSandboxInterfacePort;
    readonly scope?: ExtensionPointSandboxInvocationScope;
    readonly signal?: AbortSignal;
    readonly timeoutLabel?: string;
}

export interface ExtensionPointSandboxInterfacePort {
    request(
        operation: string,
        input?: ExtensionJsonValue,
    ): Promise<ExtensionJsonValue | undefined>;
}

export interface ExtensionPointSandboxInvocationContext extends ExtensionPointValidationContext {
    requestInterface(
        operation: string,
        input?: ExtensionJsonValue,
    ): Promise<ExtensionJsonValue | undefined>;
}

export interface ExtensionPointSandboxBridge {
    invokeBinding(
        pointId: string,
        id: string,
        input?: ExtensionJsonValue,
        options?: ExtensionPointSandboxInvokeOptions,
    ): Promise<unknown>;
}

export interface ExtensionPointDefinition {
    createSandboxBinding?(
        descriptor: ExtensionJsonValue,
        context: ExtensionPointValidationContext,
        bridge: ExtensionPointSandboxBridge,
    ): unknown;
    readonly id: string;
    parseDeclaration(
        declaration: ExtensionPointDeclaration,
        extensionId: string,
    ): ExtensionPointDeclaration;
    validateBinding(
        binding: unknown,
        context: ExtensionPointValidationContext,
    ): void;
    validateBindingResources?(
        binding: unknown,
        context: ExtensionPointValidationContext,
    ): Promise<void> | void;
}

/** Internal registry of domain-owned Extension Point contracts. */
export class ExtensionPointRegistry {
    readonly #definitions = new Map<string, ExtensionPointDefinition>();

    constructor(definitions: readonly ExtensionPointDefinition[]) {
        for (const definition of definitions) {
            if (
                !/^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/u.test(definition.id)
            ) {
                throw new TypeError(
                    `Extension Point id must be a lowercase namespaced id: ${definition.id}.`,
                );
            }
            if (this.#definitions.has(definition.id)) {
                throw new TypeError(
                    `Extension Point ${definition.id} is registered more than once.`,
                );
            }
            this.#definitions.set(definition.id, definition);
        }
    }

    ids(): readonly string[] {
        return Object.freeze([...this.#definitions.keys()].sort());
    }

    parseDeclaration(
        pointId: string,
        declaration: ExtensionPointDeclaration,
        extensionId: string,
    ): ExtensionPointDeclaration {
        return this.#require(pointId, extensionId).parseDeclaration(
            declaration,
            extensionId,
        );
    }

    createSandboxBinding(
        pointId: string,
        descriptor: ExtensionJsonValue,
        context: ExtensionPointValidationContext,
        bridge: ExtensionPointSandboxBridge,
    ): unknown {
        const create = this.#require(
            pointId,
            context.extensionId,
        ).createSandboxBinding;
        if (create === undefined) {
            throw new TypeError(
                `Extension Point ${pointId} does not support sandbox bindings.`,
            );
        }
        return create(descriptor, context, bridge);
    }

    validateBinding(
        pointId: string,
        binding: unknown,
        context: ExtensionPointValidationContext,
    ): void {
        this.#require(pointId, context.extensionId).validateBinding(
            binding,
            context,
        );
    }

    async validateBindingResources(
        pointId: string,
        binding: unknown,
        context: ExtensionPointValidationContext,
    ): Promise<void> {
        await this.#require(
            pointId,
            context.extensionId,
        ).validateBindingResources?.(binding, context);
    }

    #require(pointId: string, extensionId: string): ExtensionPointDefinition {
        const definition = this.#definitions.get(pointId);
        if (definition !== undefined) return definition;
        throw new TypeError(
            `Extension ${extensionId} declares unsupported Extension Point ${pointId}.`,
        );
    }
}
