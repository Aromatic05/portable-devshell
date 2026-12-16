import {
    defineExtensionPoint,
    type ExtensionJsonValue,
    type ExtensionPointDeclaration,
} from "../ExtensionCore.js";
export {
    extractGnuOptions,
    parseGnuArgs,
    resolveCliInstance,
    type CliOptionMap,
    type CliOptionSpec,
    type CliOptionValue,
    type ExtractedGnuOptions,
    type ParsedCliOptionValues,
    type ParsedGnuArgs,
    type ResolveCliInstanceOptions,
} from "../CliArgs.js";

export interface CliCommandDeclaration extends ExtensionPointDeclaration {
    readonly id: string;
    readonly instanceScoped?: boolean;
    readonly summary?: string;
    readonly title: string;
    readonly usage?: string;
}

export type CliCommandResult =
    | { kind: "json"; text?: string; value: ExtensionJsonValue }
    | { kind: "text"; text: string };

export interface CliCommandInputOptions {
    readonly raw?: boolean;
}

/** Bidirectional I/O owned by one CLI command invocation. */
export interface CliCommandIo {
    readInput(): Promise<Uint8Array | undefined>;
    requestInput(options?: CliCommandInputOptions): Promise<void>;
    writeStderr(chunk: string): Promise<void>;
    writeStdout(chunk: string): Promise<void>;
}

export interface CliModelInstanceReference {
    readonly current: boolean;
    readonly handle?: string;
}

export interface CliModelInstanceTargetResolution {
    readonly instance: string;
    readonly workspace?: string;
}

/** Read-only Context projection available only to a model CLI invocation. */
export interface CliModelCommandContext {
    instanceReference(
        instance: string,
    ): Promise<CliModelInstanceReference | undefined>;
    resolveInstanceTarget?(
        target: string,
        options?: { autoAttach?: boolean; includeDisabled?: boolean },
    ): Promise<CliModelInstanceTargetResolution | undefined>;
}

/** Invocation state for a human/native CLI command. */
export interface CliNativeCommandInvocationContext {
    /** Enabled instance names on Control, for actionable disambiguation messages. */
    readonly availableInstances?: readonly string[];
    /** Default target instance resolved by Control (from DEVSHELL_INSTANCE, control.defaultInstance, live local createdAt ordering, or a single enabled non-local instance). */
    readonly defaultInstance?: string;
    /** Set when `control.defaultInstance` is configured to a missing or disabled instance. */
    readonly invalidDefaultInstance?: string;
    readonly io?: CliCommandIo;
    /** True only for a request authenticated as the local Control owner. */
    readonly localOwner: boolean;
    readonly requestId: string;
    /** Host-owned Context secret store bridge, exposed only to the builtin Secret Extension. */
    readonly secretStore?: (
        request: ExtensionJsonValue,
    ) => Promise<ExtensionJsonValue>;
    readonly signal: AbortSignal;
    /** Native CLI working directory on the Control host, when supplied. */
    readonly workingDirectory?: string;
}

/** Invocation state for a model-facing command. Builtin CLI authority is intentionally absent. */
export interface CliModelCommandInvocationContext {
    /** Model-authorized extension IDs configured for the current instance. */
    readonly allowedExtensions?: readonly string[];
    /** Authenticated Context id resolved by the host ModelCommandBroker. Never supplied by model arguments. */
    readonly ctxId?: string;
    /** Operations scoped to the authoritative MCP Context without exposing its internal id. */
    readonly context: CliModelCommandContext;
    /** Authoritative entry instance of the originating Context (immutable across remote hops). */
    readonly entryInstance?: string;
    /** Authoritative managed instance resolved by the model command broker. */
    readonly instance: string;
    readonly io?: CliCommandIo;
    /** Whether the entry instance's remote ACL permits cross-instance access. */
    readonly remoteAccess?: boolean;
    readonly requestId: string;
    /** Host-owned Context secret store bridge, exposed only to the builtin Secret Extension. */
    readonly secretStore?: (
        request: ExtensionJsonValue,
    ) => Promise<ExtensionJsonValue>;
    readonly signal: AbortSignal;
    /** Authoritative Workspace bound to the originating MCP Context. */
    readonly workspace: string;
}

export type CliNativeCommandBinding = (
    argv: readonly string[],
    context: CliNativeCommandInvocationContext,
) => CliCommandResult | Promise<CliCommandResult>;

export type CliModelCommandBinding = (
    argv: readonly string[],
    context: CliModelCommandInvocationContext,
) => CliCommandResult | Promise<CliCommandResult>;

/** Commands that may overlay the native builtin CLI command tree. */
export const nativeCommands = defineExtensionPoint<
    CliCommandDeclaration,
    CliNativeCommandBinding
>("cli.native-commands");

/** Commands visible to the restricted model-facing devshell command state. */
export const modelCommands = defineExtensionPoint<
    CliCommandDeclaration,
    CliModelCommandBinding
>("cli.model-commands");
