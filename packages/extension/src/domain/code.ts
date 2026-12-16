import {
    defineExtensionPoint,
    type ExtensionJsonValue,
    type ExtensionPointDeclaration,
} from "../ExtensionCore.js";
import {
    capabilityDescriptorFromCodeObject,
    projectCapabilityObjectToCli,
    type CapabilityMethodVisibility,
} from "./capability.js";
import type {
    CliCommandIo,
    CliModelCommandBinding,
    CliNativeCommandBinding,
} from "./cli.js";

export type CodeObjectScopeLevel = "control" | "instance";
export type CodeObjectAudience = "model" | "native";

export type CodeMethodDeclarationBase = {
    audiences: CodeObjectAudience[];
    inputSchema: ExtensionJsonValue;
    maintenanceWhenDisabled?: boolean;
    mutating?: boolean;
    name: string;
    requiresWorkspace?: boolean;
    summary: string;
    visibility?: CapabilityMethodVisibility;
};

export type CodeMethodDeclaration =
    | (CodeMethodDeclarationBase & {
          example: string;
          outputSchema: ExtensionJsonValue;
      })
    | (CodeMethodDeclarationBase & {
          example: string;
      })
    | (CodeMethodDeclarationBase & {
          outputSchema: ExtensionJsonValue;
      })
    | CodeMethodDeclarationBase;

export interface CodeObjectDeclaration extends ExtensionPointDeclaration {
    readonly callable?: boolean;
    readonly callableExample?: string;
    readonly callableInterface?: string;
    readonly callableSignature?: string;
    readonly handleMethods?: CodeMethodDeclaration[];
    readonly id: string;
    readonly methods: CodeMethodDeclaration[];
    readonly requiresWorkspace?: boolean;
    readonly scopeLevel: CodeObjectScopeLevel;
    readonly summary: string;
}

export interface CodeInstanceTargetResolution {
    readonly instance: string;
    readonly workspace?: string;
}

export interface CodeObjectInvocationContext {
    readonly allowedExtensions?: readonly string[];
    readonly audience: CodeObjectAudience;
    readonly autoRemote?: boolean;
    readonly ctxId?: string;
    /** Immutable entry instance of the originating Context (never overwritten by remote handle targets). */
    readonly entryInstance?: string;
    readonly instance?: string;
    /** Authoritative stable UUID of the target instance (when resolved by Control). */
    readonly instanceId?: string;
    readonly io?: CliCommandIo;
    readonly localOwner: boolean;
    readonly parentCallId: string;
    readonly remoteAccess?: boolean;
    readonly requestId: string;
    readonly resolveInstanceTarget?: (
        target: string,
        options?: { autoAttach?: boolean },
    ) => Promise<CodeInstanceTargetResolution | undefined>;
    /** Host-owned Context secret store bridge, exposed only to the builtin Secret Extension. */
    readonly secretStore?: (
        request: ExtensionJsonValue,
    ) => Promise<ExtensionJsonValue>;
    readonly signal: AbortSignal;
    readonly workingDirectory?: string;
    readonly workspace?: string;
}

export interface CodeObjectBinding {
    closeHandle?(handleId: string): Promise<void> | void;
    invoke(
        method: string,
        input: ExtensionJsonValue,
        context: CodeObjectInvocationContext,
    ): Promise<ExtensionJsonValue | undefined> | ExtensionJsonValue | undefined;
    invokeHandle?(
        handleId: string,
        method: string,
        input: ExtensionJsonValue,
        context: CodeObjectInvocationContext,
    ): Promise<ExtensionJsonValue | undefined> | ExtensionJsonValue | undefined;
    openHandle?(
        target: ExtensionJsonValue,
        context: CodeObjectInvocationContext,
    ): Promise<string> | string;
}

/** Structured programmatic object contributed by one Extension generation. */
export const objects = defineExtensionPoint<
    CodeObjectDeclaration,
    CodeObjectBinding
>("code.objects");

/**
 * Projects a structured `code.objects` declaration and binding into a native
 * or model CLI command binding (`devshell <id> <method> [--key value | <json>]`).
 */
export function projectCodeObjectToCli(
    declaration: CodeObjectDeclaration,
    binding: CodeObjectBinding,
    audience: "native",
): CliNativeCommandBinding;
export function projectCodeObjectToCli(
    declaration: CodeObjectDeclaration,
    binding: CodeObjectBinding,
    audience: "model",
): CliModelCommandBinding;
export function projectCodeObjectToCli(
    declaration: CodeObjectDeclaration,
    binding: CodeObjectBinding,
    audience: CodeObjectAudience,
): CliNativeCommandBinding | CliModelCommandBinding {
    const descriptor = capabilityDescriptorFromCodeObject(declaration);
    return audience === "native"
        ? projectCapabilityObjectToCli(descriptor, binding, "native")
        : projectCapabilityObjectToCli(descriptor, binding, "model");
}
