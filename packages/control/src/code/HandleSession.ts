import type { JsonValue } from "@portable-devshell/shared";

import type {
    CodeExecutionPrincipal,
    CodeMethodInvocationContext,
    CodeObjectProvider,
} from "./Api.js";

interface OpenedHandleEntry {
    readonly handleId: string;
    readonly instance?: string;
    readonly objectId: string;
    readonly provider: CodeObjectProvider;
    readonly workspace?: string;
}

export interface HandleSessionOptions {
    readonly activeInstance?: string;
    readonly activeWorkspace?: string;
    readonly deadlineMs?: number;
    readonly parentCallId: string;
    readonly principal: CodeExecutionPrincipal;
    readonly remoteAccess?: boolean;
    readonly resolveModelInstanceTarget?: (
        signal: AbortSignal,
    ) => NonNullable<CodeMethodInvocationContext["resolveInstanceTarget"]>;
    readonly workingDirectory?: string;
}

export class HandleSession {
    readonly #options: HandleSessionOptions;
    #closed = false;
    readonly #openedHandles: OpenedHandleEntry[] = [];

    constructor(options: HandleSessionOptions) {
        this.#options = options;
    }

    buildInvocationContext(options: {
        readonly instance?: string;
        readonly signal: AbortSignal;
        readonly workspace?: string;
    }): CodeMethodInvocationContext {
        const { principal } = this.#options;
        const resolveInstanceTarget =
            principal.audience === "model"
                ? this.#options.resolveModelInstanceTarget?.(options.signal)
                : undefined;

        return Object.freeze({
            ...(principal.allowedExtensions === undefined
                ? {}
                : { allowedExtensions: [...principal.allowedExtensions] }),
            audience: principal.audience,
            ...(principal.autoRemote === true ? { autoRemote: true } : {}),
            ...(principal.ctxId === undefined ? {} : { ctxId: principal.ctxId }),
            ...(this.#options.deadlineMs === undefined
                ? {}
                : { deadlineMs: this.#options.deadlineMs }),
            ...(options.instance === undefined
                ? {}
                : { instance: options.instance }),
            localOwner: principal.localOwner,
            parentCallId: this.#options.parentCallId,
            ...(this.#options.remoteAccess === undefined
                ? {}
                : { remoteAccess: this.#options.remoteAccess }),
            requestId: principal.requestId,
            ...(resolveInstanceTarget === undefined
                ? {}
                : { resolveInstanceTarget }),
            signal: options.signal,
            ...(principal.toolCtxId === undefined
                ? {}
                : { toolCtxId: principal.toolCtxId }),
            ...(this.#options.workingDirectory === undefined
                ? {}
                : { workingDirectory: this.#options.workingDirectory }),
            ...(options.workspace === undefined
                ? {}
                : { workspace: options.workspace }),
        });
    }

    async openHandle(options: {
        readonly instance?: string;
        readonly objectId: string;
        readonly provider: CodeObjectProvider;
        readonly signal: AbortSignal;
        readonly target: JsonValue;
        readonly workspace?: string;
    }): Promise<string> {
        if (options.provider.openHandle === undefined) {
            throw new TypeError(
                `devshell.${options.objectId} does not support opening handles.`,
            );
        }
        const invocationContext = this.buildInvocationContext({
            ...(options.instance === undefined
                ? {}
                : { instance: options.instance }),
            signal: options.signal,
            ...(options.workspace === undefined
                ? {}
                : { workspace: options.workspace }),
        });
        options.signal.throwIfAborted();
        const handleId = await options.provider.openHandle(
            options.objectId,
            options.target,
            invocationContext,
        );
        // An extension may finish opening after the evaluation has already drained.
        if (this.#closed) {
            await options.provider.closeHandle?.(options.objectId, handleId);
            throw new Error("Code handle session is closed.");
        }
        this.#openedHandles.push({
            handleId,
            ...(options.instance === undefined
                ? {}
                : { instance: options.instance }),
            objectId: options.objectId,
            provider: options.provider,
            ...(options.workspace === undefined
                ? {}
                : { workspace: options.workspace }),
        });
        return handleId;
    }

    getHandleTarget(
        objectId: string,
        handleId: string,
    ): { readonly instance?: string; readonly workspace?: string } | undefined {
        const entry = this.#openedHandles.find(
            (candidate) =>
                candidate.objectId === objectId &&
                candidate.handleId === handleId,
        );
        if (entry === undefined) return undefined;
        const instance = entry.instance ?? this.#options.activeInstance;
        const workspace = entry.workspace ?? this.#options.activeWorkspace;
        return {
            ...(instance === undefined ? {} : { instance }),
            ...(workspace === undefined ? {} : { workspace }),
        };
    }

    async invokeHandle(options: {
        readonly handleId: string;
        readonly input: JsonValue;
        readonly method: string;
        readonly objectId: string;
        readonly signal: AbortSignal;
    }): Promise<JsonValue | undefined> {
        const entry = this.#openedHandles.find(
            (candidate) =>
                candidate.objectId === options.objectId &&
                candidate.handleId === options.handleId,
        );
        if (entry === undefined || entry.provider.invokeHandle === undefined) {
            throw new Error(
                `Handle ${options.handleId} on devshell.${options.objectId} is not active.`,
            );
        }
        const instance = entry.instance ?? this.#options.activeInstance;
        const workspace = entry.workspace ?? this.#options.activeWorkspace;
        const invocationContext = this.buildInvocationContext({
            ...(instance === undefined ? {} : { instance }),
            signal: options.signal,
            ...(workspace === undefined ? {} : { workspace }),
        });
        return await entry.provider.invokeHandle(
            options.objectId,
            options.handleId,
            options.method,
            options.input,
            invocationContext,
        );
    }

    async closeAll(): Promise<void> {
        this.#closed = true;
        const handles = this.#openedHandles.splice(0);
        await Promise.allSettled(
            handles.map(async (entry) => {
                await entry.provider.closeHandle?.(
                    entry.objectId,
                    entry.handleId,
                );
            }),
        );
    }
}
