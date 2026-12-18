import type {
    ExtensionJsonValue,
    ExtensionPointDeclaration,
} from "../ExtensionCore.js";
import type { CapabilityMethodVisibility } from "./capability.js";
import type { CliCommandIo } from "./cli.js";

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
    readonly instanceReference?: (
        instance: string,
    ) => Promise<{ readonly current: boolean; readonly handle?: string } | undefined>;
    readonly io?: CliCommandIo;
    readonly localOwner: boolean;
    readonly parentCallId: string;
    readonly peer?: "cli" | "mcp" | "tui" | "web";
    readonly remoteAccess?: boolean;
    readonly requestId: string;
    readonly resolveInstanceTarget?: (
        target: string,
        options?: { autoAttach?: boolean; includeDisabled?: boolean },
    ) => Promise<CodeInstanceTargetResolution | undefined>;
    /** Host-owned Context secret store bridge, exposed only to the builtin Secret Extension. */
    readonly secretStore?: (
        request: ExtensionJsonValue,
    ) => Promise<ExtensionJsonValue>;
    readonly signal: AbortSignal;
    readonly workingDirectory?: string;
    readonly workspace?: string;
}

export interface CodeObjectStreamMessage {
    readonly name: string;
    readonly payload?: ExtensionJsonValue;
    readonly seq?: number;
}

export interface CodeObjectStream {
    close(payload?: ExtensionJsonValue): Promise<void>;
    send(message: CodeObjectStreamMessage): Promise<void>;
    write(bytes: Uint8Array): Promise<void>;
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
    subscribe?(
        stream: CodeObjectStream,
        input: ExtensionJsonValue,
        context: CodeObjectInvocationContext,
    ): Promise<void> | void;
}
