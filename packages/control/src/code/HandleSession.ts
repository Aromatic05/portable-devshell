import type { JsonValue } from "@portable-devshell/shared";

import type {
    CodeExecutionPrincipal,
    CodeMethodInvocationContext,
    CodeObjectDescriptor,
    CodeObjectProvider,
} from "./Api.js";
import { validateMethodInput } from "./schema/Validate.js";

interface OpenedHandleEntry {
    readonly descriptor: CodeObjectDescriptor;
    readonly pending: Set<Promise<JsonValue | undefined>>;
    readonly handleId: string;
    readonly instance?: string;
    readonly objectId: string;
    readonly provider: CodeObjectProvider;
    readonly workspace?: string;
}

export interface HandleSessionOptions {
    readonly deadlineMs?: number;
    readonly parentCallId: string;
    readonly principal: CodeExecutionPrincipal;
    readonly remoteAccess?: boolean;
    readonly revalidateHandle?: (entry: {
        readonly instance?: string;
        readonly objectId: string;
    }) => Promise<CodeObjectDescriptor> | CodeObjectDescriptor;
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
            ...(principal.instance === undefined
                ? {}
                : { entryInstance: principal.instance }),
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
        readonly descriptor: CodeObjectDescriptor;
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
            descriptor: options.descriptor,
            pending: new Set(),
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

    #requireHandle(objectId: string, handleId: string): OpenedHandleEntry {
        const entry = this.#openedHandles.find(
            (candidate) => candidate.objectId === objectId && candidate.handleId === handleId,
        );
        if (entry === undefined) {
            throw new Error(`Handle ${handleId} on devshell.${objectId} is not active.`);
        }
        return entry;
    }

    handleDescriptor(objectId: string, handleId: string): CodeObjectDescriptor {
        return this.#requireHandle(objectId, handleId).descriptor;
    }

    async invokeHandle(options: {
        readonly handleId: string;
        readonly input: JsonValue;
        readonly method: string;
        readonly objectId: string;
        readonly signal: AbortSignal;
    }): Promise<JsonValue | undefined> {
        const entry = this.#requireHandle(options.objectId, options.handleId);
        const liveDescriptor =
            this.#options.revalidateHandle === undefined
                ? entry.descriptor
                : await this.#options.revalidateHandle({
                      ...(entry.instance === undefined
                          ? {}
                          : { instance: entry.instance }),
                      objectId: entry.objectId,
                  });
        if (entry.provider.invokeHandle === undefined) {
            throw new TypeError(`devshell.${options.objectId} does not support handle methods.`);
        }
        const { instance, workspace } = entry;
        if (
            liveDescriptor.handleMethods !== undefined &&
            !liveDescriptor.handleMethods.some(
                (candidate) => candidate.name === options.method,
            )
        ) {
            throw new TypeError(`Unknown handle method devshell.${options.objectId}(...).${options.method}.`);
        }
        if (entry.descriptor.handleMethods !== undefined) {
            const method = entry.descriptor.handleMethods.find(
                (candidate) => candidate.name === options.method,
            );
            if (method === undefined) {
                throw new TypeError(`Unknown handle method devshell.${options.objectId}(...).${options.method}.`);
            }
            const validatedInput = validateMethodInput(
                options.objectId,
                method,
                options.input,
            );
            const requiresWorkspace =
                method.requiresWorkspace ?? liveDescriptor.requiresWorkspace;
            if (
                requiresWorkspace === true &&
                workspace === undefined &&
                !(
                    typeof validatedInput === "object" &&
                    validatedInput !== null &&
                    !Array.isArray(validatedInput) &&
                    typeof (validatedInput as Record<string, unknown>)
                        .workspace === "string"
                )
            ) {
                throw new TypeError(
                    `Handle method devshell.${options.objectId}(...).${options.method} requires an active workspace.`,
                );
            }
        }
        const invocationContext = this.buildInvocationContext({
            ...(instance === undefined ? {} : { instance }),
            signal: options.signal,
            ...(workspace === undefined ? {} : { workspace }),
        });
        options.signal.throwIfAborted();
        const pending = entry.provider.invokeHandle(
            options.objectId,
            options.handleId,
            options.method,
            options.input,
            invocationContext,
        );
        entry.pending.add(pending);
        try {
            return await pending;
        } finally {
            entry.pending.delete(pending);
        }
    }

    async closeAll(): Promise<void> {
        this.#closed = true;
        const handles = this.#openedHandles.splice(0);
        await Promise.allSettled(
            handles.map(async (entry) => {
                // Cancellation stops the caller waiting, but the binding is still in use.
                await Promise.allSettled(entry.pending);
                await entry.provider.closeHandle?.(
                    entry.objectId,
                    entry.handleId,
                );
            }),
        );
    }
}
