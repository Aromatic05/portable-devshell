import {
    defineExtensionPoint,
    type ExtensionJsonValue,
    type ExtensionPointDeclaration,
} from "../ExtensionCore.js";

export type ExtensionServiceOperationDeclaration =
    | {
          readonly inputSchema: ExtensionJsonValue;
          readonly name: string;
          readonly outputSchema: ExtensionJsonValue;
          readonly summary: string;
      }
    | {
          readonly inputSchema: ExtensionJsonValue;
          readonly name: string;
          readonly outputSchema: ExtensionJsonValue;
      }
    | {
          readonly inputSchema: ExtensionJsonValue;
          readonly name: string;
          readonly summary: string;
      }
    | {
          readonly inputSchema: ExtensionJsonValue;
          readonly name: string;
      };

export interface ExtensionServiceDeclaration extends ExtensionPointDeclaration {
    operations: ExtensionServiceOperationDeclaration[];
    summary: string;
    version: string;
}

export interface ExtensionServiceInvocationContext {
    readonly allowedExtensions?: readonly string[];
    readonly callerExtensionId: string;
    readonly ctxId?: string;
    /** Immutable entry instance of the originating Context across multi-hop service calls. */
    readonly entryInstance?: string;
    readonly instance?: string;
    readonly localOwner?: boolean;
    readonly requestId?: string;
    readonly signal: AbortSignal;
    readonly workspace?: string;
}

export interface ExtensionServiceBinding {
    invoke(
        operation: string,
        input: ExtensionJsonValue,
        context: ExtensionServiceInvocationContext,
    ): Promise<ExtensionJsonValue | undefined>;
}

export interface ExtensionServiceCallContext {
    readonly allowedExtensions?: readonly string[];
    readonly ctxId?: string;
    /** Immutable entry instance propagated by Host across multi-hop service calls. */
    readonly entryInstance?: string;
    readonly instance?: string;
    readonly localOwner?: boolean;
    readonly requestId?: string;
    readonly signal?: AbortSignal;
    readonly workspace?: string;
}

export interface ExtensionServiceCallInput {
    readonly context?: ExtensionServiceCallContext;
    readonly input?: ExtensionJsonValue;
    readonly operation: string;
    readonly serviceId: string;
}

export interface ExtensionServiceDescriptor {
    readonly extensionId: string;
    readonly id: string;
    readonly operations: readonly ExtensionServiceOperationDeclaration[];
    readonly summary: string;
    readonly version: string;
}

export interface ExtensionServiceCapability {
    call(input: ExtensionServiceCallInput): Promise<ExtensionJsonValue | undefined>;
    has(serviceId: string): Promise<boolean>;
    list(extensionId?: string): Promise<readonly ExtensionServiceDescriptor[]>;
}

/** Extension Point for publishing typed, versioned services consumable by dependent Extensions. */
export const provides = defineExtensionPoint<
    ExtensionServiceDeclaration,
    ExtensionServiceBinding
>("services.provides");
