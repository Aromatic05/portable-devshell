import { toRemoteErrorBody } from "../../transport/Error.js";
import type { JsonValue } from "../../types/Json.js";
import { contextErrorCodes } from "./Model.js";
import type { ContextTransport } from "./Transport.js";

export interface AutoSessionTargetExtraction {
    readonly isRemote: boolean;
    readonly payload: JsonValue;
    readonly targetInstance: string;
}

export interface AutoContextInvocationTarget {
    readonly ctxId?: string;
    readonly instance: string;
    readonly isRemote: boolean;
    readonly payload: JsonValue;
    readonly workspace: string;
}

export interface AutoContextSessionOptions {
    readonly ensureContext?: (signal?: AbortSignal) => Promise<string | undefined>;
    readonly initialCtxId?: string;
    readonly primaryInstance: string;
    readonly primaryWorkspace: string;
    readonly remoteEnabled: boolean;
    readonly resolveRemoteWorkspace?: (
        ctxId: string,
        entryInstance: string,
        targetInstance: string,
        signal?: AbortSignal,
    ) => Promise<string>;
}

export interface DefaultInstanceCandidate {
    readonly enabled?: boolean;
    readonly name: string;
    readonly snapshot: { readonly ready: boolean };
}

export interface ConfiguredInstanceSummary {
    readonly enabled?: boolean;
    readonly name: string;
    readonly provider: string;
}

/**
 * Shared auto-managed session state machine used by Standalone Pi, Embedded
 * Agent workers, and ExplicitMcpShim:
 * - coalesces concurrent Context initialization / renewal
 * - extracts & validates per-call remote `instance` targets
 * - resolves auto-attached remote workspaces
 * - recovers once from expired / invalid Contexts
 */
export class AutoContextSession {
    readonly primaryInstance: string;
    readonly primaryWorkspace: string;
    readonly remoteEnabled: boolean;
    readonly #ensureContextFn?: (
        signal?: AbortSignal,
    ) => Promise<string | undefined>;
    readonly #resolveRemoteWorkspace?: (
        ctxId: string,
        entryInstance: string,
        targetInstance: string,
        signal?: AbortSignal,
    ) => Promise<string>;
    #ctxId?: string;
    #contextPromise?: Promise<string | undefined>;

    constructor(options: AutoContextSessionOptions) {
        this.primaryInstance = options.primaryInstance;
        this.primaryWorkspace = options.primaryWorkspace;
        this.remoteEnabled = options.remoteEnabled;
        this.#ensureContextFn = options.ensureContext;
        this.#resolveRemoteWorkspace = options.resolveRemoteWorkspace;
        this.#ctxId = options.initialCtxId;
    }

    get ctxId(): string | undefined {
        return this.#ctxId;
    }

    async ensureContext(signal?: AbortSignal): Promise<string | undefined> {
        signal?.throwIfAborted();
        if (this.#ctxId !== undefined) return this.#ctxId;
        if (this.#ensureContextFn === undefined) return undefined;
        if (this.#contextPromise !== undefined) {
            return await this.#contextPromise;
        }
        const promise = this.#ensureContextFn(signal)
            .then((ctxId) => {
                if (ctxId !== undefined) {
                    this.#ctxId = ctxId;
                }
                return ctxId;
            })
            .finally(() => {
                if (this.#contextPromise === promise) {
                    this.#contextPromise = undefined;
                }
            });
        this.#contextPromise = promise;
        return await promise;
    }

    invalidate(failedCtxId?: string): void {
        if (failedCtxId === undefined || this.#ctxId === failedCtxId) {
            this.#ctxId = undefined;
        }
    }

    async execute<T>(
        toolName: string,
        input: JsonValue,
        invoke: (target: AutoContextInvocationTarget) => Promise<T>,
        signal?: AbortSignal,
    ): Promise<T> {
        signal?.throwIfAborted();
        const extracted = extractAutoSessionTarget(
            toolName,
            input,
            this.primaryInstance,
        );
        if (extracted.isRemote && !this.remoteEnabled) {
            throw new Error(
                `Remote instance routing is disabled for this session (requested "${extracted.targetInstance}").`,
            );
        }
        const run = async (allowRetry: boolean): Promise<T> => {
            signal?.throwIfAborted();
            const ctxId = await this.ensureContext(signal);
            let workspace = this.primaryWorkspace;
            try {
                if (extracted.isRemote) {
                    if (
                        ctxId === undefined ||
                        this.#resolveRemoteWorkspace === undefined
                    ) {
                        throw new Error(
                            `Remote instance routing to ${extracted.targetInstance} is unavailable in this session.`,
                        );
                    }
                    workspace = await this.#resolveRemoteWorkspace(
                        ctxId,
                        this.primaryInstance,
                        extracted.targetInstance,
                        signal,
                    );
                }
                return await invoke({
                    ...(ctxId === undefined ? {} : { ctxId }),
                    instance: extracted.targetInstance,
                    isRemote: extracted.isRemote,
                    payload: extracted.payload,
                    workspace,
                });
            } catch (error) {
                if (
                    allowRetry &&
                    this.#ensureContextFn !== undefined &&
                    !signal?.aborted &&
                    isRecoverableAutoContextError(error)
                ) {
                    this.invalidate(ctxId);
                    return await run(false);
                }
                throw error;
            }
        };
        return await run(true);
    }
}

export function extractAutoSessionTarget(
    toolName: string,
    input: JsonValue,
    primaryInstance: string,
): AutoSessionTargetExtraction {
    if (
        toolName === "code_eval" ||
        typeof input !== "object" ||
        input === null ||
        Array.isArray(input)
    ) {
        return {
            isRemote: false,
            payload: input,
            targetInstance: primaryInstance,
        };
    }
    const raw = (input as Record<string, JsonValue>).instance;
    if (raw === undefined) {
        return {
            isRemote: false,
            payload: input,
            targetInstance: primaryInstance,
        };
    }
    if (typeof raw !== "string" || raw.trim().length === 0) {
        throw new Error("instance must be a non-empty string.");
    }
    const targetInstance = raw.trim();
    const { instance: _ignored, ...rest } = input as Record<string, JsonValue>;
    return {
        isRemote: targetInstance !== primaryInstance,
        payload: rest,
        targetInstance,
    };
}

export function isRecoverableAutoContextError(error: unknown): boolean {
    const body = toRemoteErrorBody(error);
    if (
        body?.code === contextErrorCodes.expired ||
        body?.code === contextErrorCodes.invalid
    ) {
        return true;
    }
    if (
        typeof error === "object" &&
        error !== null &&
        "remoteCode" in error &&
        typeof (error as { remoteCode?: unknown }).remoteCode === "string"
    ) {
        const remoteCode = (error as { remoteCode: string }).remoteCode;
        return (
            remoteCode === contextErrorCodes.expired ||
            remoteCode === contextErrorCodes.invalid
        );
    }
    return false;
}

export function selectDefaultInstanceName(
    instances: readonly DefaultInstanceCandidate[],
    configuredInstances?: readonly ConfiguredInstanceSummary[],
    requested?: string,
): string {
    if (requested !== undefined) {
        if (!instances.some((entry) => entry.name === requested)) {
            throw new Error(`Unknown devshell instance: ${requested}`);
        }
        return requested;
    }
    const local = instances.find((entry) => entry.name === "local");
    if (local !== undefined) return local.name;
    if (configuredInstances !== undefined) {
        const localProviderNames = new Set(
            configuredInstances
                .filter((entry) => entry.provider === "local")
                .map((entry) => entry.name),
        );
        const localCandidates = instances.filter((entry) =>
            localProviderNames.has(entry.name),
        );
        const enabledLocal = localCandidates.filter(
            (entry) => entry.enabled !== false,
        );
        if (enabledLocal.length === 1) return enabledLocal[0]!.name;
        const readyLocal = enabledLocal.filter((entry) => entry.snapshot.ready);
        if (readyLocal.length === 1) return readyLocal[0]!.name;
        if (localCandidates.length === 1) return localCandidates[0]!.name;
    }
    const ready = instances.filter((entry) => entry.snapshot.ready);
    if (ready.length === 1) return ready[0]!.name;
    if (instances.length === 1) return instances[0]!.name;
    throw new Error(
        instances.length === 0
            ? "No devshell instance is configured."
            : "Multiple devshell instances are available; specify an explicit instance (e.g. --instance <name> or --target <instance>:<workspace>).",
    );
}

export async function resolveAutoRemoteWorkspace(
    contextTransport: Pick<ContextTransport, "resolve">,
    ctxId: string,
    entryInstance: string,
    targetInstance: string,
    signal?: AbortSignal,
    principal = "local",
): Promise<string> {
    const resolved = await contextTransport.resolve(
        {
            autoAttachRemote: true,
            ctxId,
            entryInstance,
            instance: targetInstance,
            principal,
            touch: true,
        },
        signal,
    );
    const remoteWorkspace = resolved.environments.find(
        (environment) => environment.instance === targetInstance,
    )?.workspace;
    if (remoteWorkspace === undefined) {
        throw new Error(
            `Remote instance "${targetInstance}" does not have an attached workspace in Context ${ctxId}.`,
        );
    }
    return remoteWorkspace;
}
