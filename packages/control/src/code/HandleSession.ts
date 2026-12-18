import { Input } from "@portable-devshell/shared";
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
    readonly handleId: string;
    readonly instance?: string;
    readonly objectId: string;
    readonly pending: Set<Promise<JsonValue | undefined>>;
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

const hasStringWorkspace = (v: unknown): boolean =>
    Input.isRecord(v) && typeof v.workspace === "string";

export class HandleSession {
    readonly #options: HandleSessionOptions;
    readonly #openedHandles: OpenedHandleEntry[] = [];
    #closed = false;

    constructor(options: HandleSessionOptions) {
        this.#options = options;
    }

    buildInvocationContext(options: {
        readonly instance?: string;
        readonly signal: AbortSignal;
        readonly workspace?: string;
    }): CodeMethodInvocationContext {
        const {
            deadlineMs,
            parentCallId,
            principal,
            remoteAccess,
            resolveModelInstanceTarget,
            workingDirectory,
        } = this.#options;
        return Object.freeze(
            Input.compact({
                allowedExtensions:
                    principal.allowedExtensions === undefined
                        ? undefined
                        : [...principal.allowedExtensions],
                audience: principal.audience,
                autoRemote: principal.autoRemote === true ? true : undefined,
                ctxId: principal.ctxId,
                deadlineMs,
                entryInstance: principal.instance,
                instance: options.instance,
                localOwner: principal.localOwner,
                parentCallId,
                remoteAccess,
                requestId: principal.requestId,
                resolveInstanceTarget:
                    principal.audience === "model"
                        ? resolveModelInstanceTarget?.(options.signal)
                        : undefined,
                signal: options.signal,
                toolCtxId: principal.toolCtxId,
                workingDirectory,
                workspace: options.workspace,
            }),
        ) as unknown as CodeMethodInvocationContext;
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
            throw new TypeError(`devshell.${options.objectId} does not support opening handles.`);
        }
        const ctx = this.buildInvocationContext(options);
        options.signal.throwIfAborted();
        const handleId = await options.provider.openHandle(options.objectId, options.target, ctx);
        // An extension may finish opening after the evaluation has already drained.
        if (this.#closed) {
            await options.provider.closeHandle?.(options.objectId, handleId);
            throw new Error("Code handle session is closed.");
        }
        this.#openedHandles.push({
            descriptor: options.descriptor,
            handleId,
            ...Input.compact({ instance: options.instance, workspace: options.workspace }),
            objectId: options.objectId,
            pending: new Set(),
            provider: options.provider,
        } as OpenedHandleEntry);
        return handleId;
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
        const live =
            this.#options.revalidateHandle === undefined
                ? entry.descriptor
                : await this.#options.revalidateHandle({
                      ...Input.compact({ instance: entry.instance }),
                      objectId: entry.objectId,
                  });
        if (entry.provider.invokeHandle === undefined) {
            throw new TypeError(`devshell.${options.objectId} does not support handle methods.`);
        }
        const handleMethods = live.handleMethods ?? entry.descriptor.handleMethods;
        if (handleMethods !== undefined) {
            const method = handleMethods.find((c) => c.name === options.method);
            if (method === undefined) {
                throw new TypeError(
                    `Unknown handle method devshell.${options.objectId}(...).${options.method}.`,
                );
            }
            const validated = validateMethodInput(options.objectId, method, options.input);
            if (
                (method.requiresWorkspace ?? live.requiresWorkspace) === true &&
                entry.workspace === undefined &&
                !hasStringWorkspace(validated)
            ) {
                throw new TypeError(
                    `Handle method devshell.${options.objectId}(...).${options.method} requires an active workspace.`,
                );
            }
        }
        const ctx = this.buildInvocationContext({
            ...Input.compact({ instance: entry.instance, workspace: entry.workspace }),
            signal: options.signal,
        });
        options.signal.throwIfAborted();
        const pending = entry.provider.invokeHandle(
            options.objectId,
            options.handleId,
            options.method,
            options.input,
            ctx,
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
        await Promise.allSettled(
            this.#openedHandles.splice(0).map(async (entry) => {
                // Cancellation stops the caller waiting, but the binding is still in use.
                await Promise.allSettled(entry.pending);
                await entry.provider.closeHandle?.(entry.objectId, entry.handleId);
            }),
        );
    }

    #requireHandle(objectId: string, handleId: string): OpenedHandleEntry {
        const entry = this.#openedHandles.find(
            (c) => c.objectId === objectId && c.handleId === handleId,
        );
        if (entry === undefined)
            throw new Error(`Handle ${handleId} on devshell.${objectId} is not active.`);
        return entry;
    }
}
