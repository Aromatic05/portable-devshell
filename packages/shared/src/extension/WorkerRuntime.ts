import { readFile } from "node:fs/promises";
import { join } from "node:path";

export interface ExtensionAssetBundleRef {
    readonly directory: string;
    readonly generation: string;
}

export interface ExtensionAssetsCapabilityLike {
    listBundles(): Promise<readonly { readonly generation: string }[]>;
    projectBundle(input: {
        generation: string;
        overwrite: boolean;
        signal: AbortSignal;
        target: { collection: string; instance: string; key: string };
    }): Promise<{ readonly transferredBytes: number }>;
    resolveBundle(generation: string): Promise<ExtensionAssetBundleRef | undefined>;
}

export interface ExtensionRuntimeBinding {
    readonly executable: string;
    readonly generation: string;
}

export function requireExtensionCapability<T>(
    capability: T | undefined,
    extensionLabel: string,
    name: string,
): T {
    if (capability === undefined) {
        throw new Error(`${extensionLabel} extension requires the "${name}" capability.`);
    }
    return capability;
}

export async function runKeyedTransition<T>(
    queues: Map<string, Promise<unknown>>,
    key: string,
    operation: () => Promise<T>,
): Promise<T> {
    const previous = queues.get(key) ?? Promise.resolve();
    const pending = previous.catch(() => undefined).then(operation);
    queues.set(key, pending);
    try {
        return await pending;
    } finally {
        if (queues.get(key) === pending) queues.delete(key);
    }
}

export async function ensureCachedSession<TSession extends { readonly closed: boolean }>(
    sessions: Map<string, Promise<TSession>>,
    key: string,
    start: () => Promise<TSession>,
    signal?: AbortSignal,
): Promise<TSession> {
    signal?.throwIfAborted();
    let pending = sessions.get(key);
    if (pending !== undefined) {
        const existing = await pending;
        if (!existing.closed) return existing;
        if (sessions.get(key) === pending) sessions.delete(key);
        return await ensureCachedSession(sessions, key, start, signal);
    }
    pending = start();
    sessions.set(key, pending);
    try {
        return await pending;
    } catch (error) {
        if (sessions.get(key) === pending) sessions.delete(key);
        throw error;
    }
}

export async function closeCachedSession<TSession extends { close(): Promise<void> }>(
    sessions: Map<string, Promise<TSession>>,
    key: string,
    swallowStartError = false,
): Promise<void> {
    const pending = sessions.get(key);
    if (pending === undefined) return;
    try {
        const session = swallowStartError ? await pending.catch(() => undefined) : await pending;
        await session?.close();
    } finally {
        if (sessions.get(key) === pending) sessions.delete(key);
    }
}

export async function projectExtensionRuntime(options: {
    readonly allowedExecutables: readonly string[];
    readonly assets: ExtensionAssetsCapabilityLike | undefined;
    readonly beforeProject?: () => Promise<void>;
    readonly generation: string;
    readonly instance: string;
    readonly label: string;
    readonly probe: (
        instance: string,
        generation: string,
        executable: string,
        signal: AbortSignal,
    ) => Promise<void>;
    readonly setRuntime: (binding: {
        executable: string;
        generation: string;
        instance: string;
    }) => Promise<void>;
    readonly signal: AbortSignal;
}): Promise<{ generation: string; transferredBytes: number }> {
    const assets = requireExtensionCapability(options.assets, options.label, "assets");
    const bundle = await assets.resolveBundle(options.generation);
    if (!bundle) throw new Error(`${options.label} runtime bundle is not installed.`);
    const manifest = JSON.parse(await readFile(join(bundle.directory, "runtime.json"), "utf8")) as {
        executable: string;
    };
    if (!options.allowedExecutables.includes(manifest.executable)) {
        throw new Error(`Invalid ${options.label} runtime executable.`);
    }
    let transferredBytes = 0;
    try {
        // The Worker projection commits independently of the final launch check.
        // Reuse a committed bundle after an interrupted install.
        await options.probe(
            options.instance,
            options.generation,
            manifest.executable,
            options.signal,
        );
    } catch {
        options.signal.throwIfAborted();
        await options.beforeProject?.();
        const projected = await assets.projectBundle({
            generation: bundle.generation,
            overwrite: true,
            signal: options.signal,
            target: { collection: "runtime", instance: options.instance, key: bundle.generation },
        });
        transferredBytes = projected.transferredBytes;
        await options.probe(
            options.instance,
            options.generation,
            manifest.executable,
            options.signal,
        );
    }
    await options.setRuntime({
        executable: manifest.executable,
        generation: bundle.generation,
        instance: options.instance,
    });
    return { generation: bundle.generation, transferredBytes };
}

export async function ensureExtensionRuntime(options: {
    readonly assets: Pick<ExtensionAssetsCapabilityLike, "listBundles"> | undefined;
    readonly getRuntime: (instance: string) => Promise<ExtensionRuntimeBinding | undefined>;
    readonly instance: string;
    readonly missingMessage: string;
    readonly projectRuntime: (
        instance: string,
        generation: string,
        signal: AbortSignal,
    ) => Promise<unknown>;
    readonly signal?: AbortSignal;
}): Promise<ExtensionRuntimeBinding> {
    const bound = await options.getRuntime(options.instance);
    if (bound !== undefined) return bound;

    if (options.assets !== undefined) {
        const bundles = await options.assets.listBundles().catch(() => []);
        const effectiveSignal = options.signal ?? new AbortController().signal;
        for (let i = bundles.length - 1; i >= 0; i -= 1) {
            effectiveSignal.throwIfAborted();
            const candidate = bundles[i]!;
            try {
                await options.projectRuntime(
                    options.instance,
                    candidate.generation,
                    effectiveSignal,
                );
                const projected = await options.getRuntime(options.instance);
                if (projected !== undefined) return projected;
            } catch {
                // Try any other cached bundle (e.g., different OS/architecture).
            }
        }
    }

    throw new Error(options.missingMessage);
}
