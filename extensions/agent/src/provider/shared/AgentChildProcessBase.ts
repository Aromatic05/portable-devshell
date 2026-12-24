import { fileURLToPath } from "node:url";

import type { ExtensionJsonValue } from "@portable-devshell/extension";
import type {
    ExtensionManagedProcess,
    ExtensionProcessCapability,
} from "@portable-devshell/extension/process";

import type { AgentToolSession } from "../../builtin/provider/AgentToolSession.js";
import type { AgentWorkerTarget } from "../../builtin/worker/AgentWorkerTarget.js";
import {
    AGENT_PROVIDER_HOST_MODULE_ROOT_ENV,
    AGENT_PROVIDER_MODULE_ROOT_ENV,
    resolveAgentHostModuleRoot,
} from "../AgentProviderModuleResolver.js";

export const OWNER_HEARTBEAT_INTERVAL_MS = 2_000;
export const OWNER_HEARTBEAT_TIMEOUT_MS = 10_000;

export function assertProviderToolTarget(
    providerLabel: string,
    target: AgentWorkerTarget,
    session: AgentToolSession,
): void {
    if (
        session.target.instance !== target.instance ||
        session.target.workspace !== target.workspace
    ) {
        throw new Error(
            `${providerLabel} Agent tool session target does not match the Agent target.`,
        );
    }
}

export function resolveSiblingModulePath(
    callerUrl: string,
    tsRelative: string,
    jsRelative: string,
): string {
    const source = fileURLToPath(callerUrl);
    return fileURLToPath(new URL(source.endsWith(".ts") ? tsRelative : jsRelative, callerUrl));
}

function resolveProviderModuleResolverPath(): string {
    return resolveSiblingModulePath(
        import.meta.url,
        "../AgentProviderModuleResolver.ts",
        "../AgentProviderModuleResolver.js",
    );
}

function resolveExecModule(specifier: string): string {
    if (specifier.startsWith("file:") || specifier.startsWith("/") || specifier.startsWith(".")) {
        return specifier;
    }
    try {
        return import.meta.resolve(specifier);
    } catch {
        return specifier;
    }
}

export function childExecArgv(childModulePath: string): string[] {
    const sourceMode = childModulePath.endsWith(".ts");
    const result: string[] = [];
    for (let index = 0; index < process.execArgv.length; index += 1) {
        const argument = process.execArgv[index]!;
        if (argument === "--enable-source-maps") {
            result.push(argument);
            continue;
        }
        if (
            ["--import", "--loader", "--experimental-loader", "--require", "-r"].includes(argument)
        ) {
            const specifier = process.execArgv[++index];
            if (specifier === undefined || !sourceMode) continue;
            result.push(argument, resolveExecModule(specifier));
            continue;
        }
        if (
            argument.startsWith("--import=") ||
            argument.startsWith("--loader=") ||
            argument.startsWith("--experimental-loader=") ||
            argument.startsWith("--require=")
        ) {
            if (!sourceMode) continue;
            const delimiter = argument.indexOf("=");
            result.push(
                `${argument.slice(0, delimiter + 1)}${resolveExecModule(argument.slice(delimiter + 1))}`,
            );
        }
    }
    return result;
}

export async function startProviderChildProcess(options: {
    readonly childModulePath: string;
    readonly cwd: string;
    readonly heartbeatTimeoutMs?: number;
    readonly moduleRoot: string;
    readonly processes: ExtensionProcessCapability;
}): Promise<ExtensionManagedProcess> {
    const hostModuleRoot = resolveAgentHostModuleRoot();
    return await options.processes.start({
        args: [
            ...childExecArgv(options.childModulePath),
            "--import",
            resolveProviderModuleResolverPath(),
            options.childModulePath,
            String(options.heartbeatTimeoutMs ?? OWNER_HEARTBEAT_TIMEOUT_MS),
        ],
        command: process.execPath,
        cwd: options.cwd,
        environment: {
            [AGENT_PROVIDER_MODULE_ROOT_ENV]: options.moduleRoot,
            ...(hostModuleRoot === undefined
                ? {}
                : { [AGENT_PROVIDER_HOST_MODULE_ROOT_ENV]: hostModuleRoot }),
        },
        messages: true,
    });
}

export interface AgentManagedChildProcessOptions {
    readonly child: ExtensionManagedProcess;
    readonly closeOnExit?: boolean;
    readonly closeOnTerminate: "immediate" | "after-signal";
    readonly onCleanup?: (error: Error) => void;
    readonly onMessage: (value: unknown) => Promise<void>;
    readonly providerLabel: string;
}

function toError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
}

/** Shared IPC readiness, command correlation, heartbeat, and teardown base for provider child processes. */
export class AgentManagedChildProcess<TParentMessage> {
    readonly #child: ExtensionManagedProcess;
    readonly #close: () => void;
    readonly #closeOnTerminate: "immediate" | "after-signal";
    readonly #commands = new Map<string, { reject(error: Error): void; resolve(): void }>();
    readonly #onCleanup?: (error: Error) => void;
    readonly #ownerHeartbeat: NodeJS.Timeout;
    readonly #providerLabel: string;
    #readyReject?: (error: Error) => void;
    #readyResolve?: () => void;
    #stderr = "";
    #stopped = false;
    #terminated = false;
    readonly closed: Promise<void>;

    constructor(options: AgentManagedChildProcessOptions) {
        this.#child = options.child;
        this.#closeOnTerminate = options.closeOnTerminate;
        this.#onCleanup = options.onCleanup;
        this.#providerLabel = options.providerLabel;
        let close!: () => void;
        this.closed = new Promise<void>((resolve) => {
            close = resolve;
        });
        this.#close = close;
        this.#child.onStderr((chunk) => {
            this.#stderr = `${this.#stderr}${chunk}`.slice(-16_384);
        });
        this.#child.onMessage((message) => {
            void options.onMessage(message).catch((error) => this.fail(toError(error)));
        });
        void this.#child.closed
            .then((exit) => {
                if (!this.#stopped) {
                    const detail = this.#stderr.trim();
                    this.fail(
                        new Error(
                            `${this.#providerLabel} provider child exited unexpectedly (${exit.code ?? exit.signal ?? "unknown"}).${detail.length === 0 ? "" : `\n${detail}`}`,
                        ),
                    );
                }
                if (options.closeOnExit) this.#close();
            })
            .catch((error) => {
                if (options.closeOnExit) this.fail(toError(error));
            });
        this.#ownerHeartbeat = setInterval(() => {
            if (this.#stopped) return;
            void this.send({ type: "owner.heartbeat" } as unknown as TParentMessage).catch(
                (error) => this.fail(toError(error)),
            );
        }, OWNER_HEARTBEAT_INTERVAL_MS);
        this.#ownerHeartbeat.unref();
    }

    get stopped(): boolean {
        return this.#stopped;
    }

    async initialize(initMessage: TParentMessage): Promise<void> {
        const ready = new Promise<void>((resolve, reject) => {
            this.#readyResolve = resolve;
            this.#readyReject = reject;
        });
        await this.send(initMessage);
        await ready;
    }

    resolveReady(): void {
        this.#readyResolve?.();
        this.#readyResolve = undefined;
        this.#readyReject = undefined;
    }

    rejectReady(error: Error): void {
        this.#readyReject?.(error);
        this.#readyResolve = undefined;
        this.#readyReject = undefined;
    }

    settleResult(message: {
        readonly error?: string;
        readonly id: string;
        readonly ok: boolean;
    }): void {
        const pending = this.#commands.get(message.id);
        if (pending === undefined) return;
        this.#commands.delete(message.id);
        if (message.ok) pending.resolve();
        else {
            pending.reject(
                new Error(message.error ?? `${this.#providerLabel} provider command failed.`),
            );
        }
    }

    async request(
        message: TParentMessage & { readonly id: string },
        allowStopped = false,
    ): Promise<void> {
        if (this.#stopped && !allowStopped) {
            throw new Error(`${this.#providerLabel} provider child is already stopped.`);
        }
        const response = new Promise<void>((resolve, reject) => {
            this.#commands.set(message.id, { resolve, reject });
        });
        try {
            await this.send(message);
            await response;
        } catch (error) {
            this.#commands.delete(message.id);
            throw error;
        }
    }

    async send(message: TParentMessage): Promise<void> {
        await this.#child.send(message as unknown as ExtensionJsonValue);
    }

    beginShutdown(): boolean {
        if (this.#stopped) return false;
        this.#stopped = true;
        clearInterval(this.#ownerHeartbeat);
        return true;
    }

    terminate(): void {
        if (this.#terminated) return;
        this.#terminated = true;
        this.#stopped = true;
        this.#dispose(new Error(`${this.#providerLabel} provider child was terminated.`));
    }

    fail(error: Error): void {
        if (this.#stopped) return;
        this.#terminated = true;
        this.#stopped = true;
        this.#dispose(error);
    }

    #dispose(error: Error): void {
        clearInterval(this.#ownerHeartbeat);
        this.#onCleanup?.(error);
        this.#readyReject?.(error);
        this.#readyReject = undefined;
        this.#readyResolve = undefined;
        for (const pending of this.#commands.values()) pending.reject(error);
        this.#commands.clear();
        if (this.#closeOnTerminate === "immediate") {
            this.#close();
            void this.#child.terminate("SIGTERM").catch(() => undefined);
        } else {
            void this.#child
                .terminate("SIGTERM")
                .catch(() => undefined)
                .finally(this.#close);
        }
    }
}
