import type {
    ExtensionManagedProcess,
    ExtensionProcessCapability,
} from "@portable-devshell/extension/process";
import type { ExtensionSecretCapability } from "@portable-devshell/extension/secret";

import type { AccessEndpoint } from "../Config.js";
import type { AccessTarget } from "../Target.js";

export interface AccessProviderContext {
    readonly dataDirectory: string;
    readonly processes: ExtensionProcessCapability;
    readonly runtimeDirectory: string;
    readonly secrets?: ExtensionSecretCapability;
}

export interface AccessProviderOpenInput {
    readonly endpoint: AccessEndpoint;
    readonly target: AccessTarget;
}

export interface AccessProviderSession {
    readonly closed: Promise<void>;
    readonly process: ExtensionManagedProcess;
    onPublicUrlChange?(listener: (publicUrl: string) => void): () => void;
    publicUrl(): string | undefined;
    stop(): Promise<void>;
}

export interface AccessProvider {
    readonly kind: AccessEndpoint["provider"];
    open(input: AccessProviderOpenInput): Promise<AccessProviderSession>;
}

export function managedProviderSession(
    process: ExtensionManagedProcess,
    getPublicUrl: () => string | undefined,
): AccessProviderSession {
    return Object.freeze({
        closed: process.closed.then(() => undefined),
        process,
        publicUrl: getPublicUrl,
        stop: async () => {
            await process.terminate();
            await process.closed;
        },
    });
}

const DEFAULT_STARTUP_SETTLE_MS = 250;

export async function waitForStableStartup(
    proc: ExtensionManagedProcess,
    label: string,
    options?: { readyPattern?: RegExp; settleMs?: number },
): Promise<void> {
    const settleMs = options?.settleMs ?? DEFAULT_STARTUP_SETTLE_MS;
    let recentOutput = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    let removeStdout = () => {};
    let removeStderr = () => {};
    try {
        await new Promise<void>((resolve, reject) => {
            const onChunk = (chunk: string) => {
                recentOutput = `${recentOutput}${chunk}`.slice(-8 * 1024);
                if (options?.readyPattern?.test(recentOutput)) resolve();
            };
            removeStdout = proc.onStdout(onChunk);
            removeStderr = proc.onStderr(onChunk);
            timer = setTimeout(resolve, settleMs);
            timer.unref?.();
            proc.closed.then(
                (exit) => {
                    const status =
                        exit.code !== undefined
                            ? `code ${exit.code}`
                            : exit.signal !== undefined
                              ? `signal ${exit.signal}`
                              : "unknown exit";
                    const detail = recentOutput.trim();
                    reject(
                        new Error(
                            `${label} exited during startup (${status})${detail.length === 0 ? "" : `: ${detail}`}.`,
                        ),
                    );
                },
                (error) => reject(error instanceof Error ? error : new Error(String(error))),
            );
        });
    } finally {
        clearTimeout(timer);
        removeStdout();
        removeStderr();
        recentOutput = "";
    }
}
