import type {
    ExtensionConfig,
    ExtensionContext,
    ExtensionJsonValue,
} from "@portable-devshell/extension";
import type { ExtensionCoreConfigCapability } from "@portable-devshell/extension/config";

import { AccessBinaryManager } from "./binary/AccessBinaryManager.js";
import {
    endpointToJson,
    parseAccessConfig,
    parseAccessConfigLenient,
    type AccessEndpoint,
    type AccessProviderKind,
    type AccessTargetKind,
    type InvalidAccessEndpoint,
} from "./Config.js";
import { resolveAccessTarget } from "./Target.js";
import type { AccessProvider, AccessProviderSession } from "./provider/AccessProvider.js";
import { CloudflaredProvider } from "./provider/CloudflaredProvider.js";
import { FrpProvider } from "./provider/FrpProvider.js";
import { SshReverseProvider } from "./provider/SshReverseProvider.js";

export type AccessEndpointState = "disabled" | "error" | "running" | "starting" | "waiting";

export interface AccessEndpointRecord {
    readonly arguments?: readonly string[];
    readonly binary?: string;
    readonly enabled: boolean;
    readonly error?: string;
    readonly hasToken?: boolean;
    readonly host?: string;
    readonly id: string;
    readonly identityFile?: string;
    readonly options?: readonly string[];
    readonly origin?: string;
    readonly port?: number;
    readonly provider: AccessProviderKind;
    readonly publicUrl?: string;
    readonly remoteBindHost?: string;
    readonly remotePort?: number;
    readonly serverHost?: string;
    readonly serverPort?: number;
    readonly state: AccessEndpointState;
    readonly target: AccessTargetKind;
    readonly tokenSecret?: string;
    readonly user?: string;
}

interface ActiveEndpoint {
    fingerprint: string;
    publishedPublicUrl?: string;
    record: AccessEndpointRecord;
    restartAttempt: number;
    retryAt?: number;
    session?: AccessProviderSession;
    token: object;
    unsubscribePublicUrl?: () => void;
}

export interface AccessRuntimeOptions {
    providers?: readonly AccessProvider[];
    reconcileDelayMs?: number;
}

export class AccessRuntime {
    readonly #binaries: AccessBinaryManager;
    readonly #config: ExtensionConfig;
    readonly #coreConfig: ExtensionCoreConfigCapability;
    readonly #context: ExtensionContext;
    readonly #providers: ReadonlyMap<AccessProviderKind, AccessProvider>;
    readonly #records = new Map<string, ActiveEndpoint>();
    readonly #reconcileDelayMs: number;
    readonly #unsubscribeConfig: () => void;
    #disposed = false;
    #reconcileDeadline?: number;
    #reconcilePromise: Promise<void> = Promise.resolve();
    #reconcileTimer?: NodeJS.Timeout;

    constructor(context: ExtensionContext, options: AccessRuntimeOptions = {}) {
        const config = context.config;
        if (config === undefined)
            throw new Error("Access Extension requires declared Config access.");
        const coreConfig = context.capabilities.configCore;
        if (coreConfig === undefined)
            throw new Error("Access Extension requires the config.core capability.");
        const processes = context.capabilities.processes;
        if (processes === undefined)
            throw new Error("Access Extension requires the processes capability.");
        this.#config = config;
        this.#coreConfig = coreConfig;
        this.#context = context;
        this.#reconcileDelayMs = options.reconcileDelayMs ?? 100;
        const binaries = new AccessBinaryManager(context.paths.dataDirectory, {
            processes,
        });
        this.#binaries = binaries;
        const providerContext = {
            dataDirectory: context.paths.dataDirectory,
            processes,
            runtimeDirectory: context.paths.runtimeDirectory,
            ...(context.capabilities.secrets === undefined
                ? {}
                : { secrets: context.capabilities.secrets }),
        };
        const providers = options.providers ?? [
            new CloudflaredProvider(providerContext, binaries),
            new FrpProvider(providerContext, binaries),
            new SshReverseProvider(providerContext, binaries),
        ];
        const mapped = new Map<AccessProviderKind, AccessProvider>();
        for (const provider of providers) {
            if (mapped.has(provider.kind))
                throw new TypeError(`Duplicate Access provider: ${provider.kind}.`);
            mapped.set(provider.kind, provider);
        }
        this.#providers = mapped;
        const unsubscribeOwned = config.onChange((change) => {
            if (change.paths.some((path) => path.startsWith("access."))) this.#scheduleReconcile(0);
        });
        const unsubscribeCore = coreConfig.onChange((change) => {
            if (change.paths.some((path) => path.startsWith("mcp.") || path.startsWith("web.")))
                this.#scheduleReconcile(0);
        });
        this.#unsubscribeConfig = () => {
            unsubscribeOwned();
            unsubscribeCore();
        };
        this.#scheduleReconcile(this.#reconcileDelayMs);
    }

    list(): AccessEndpointRecord[] {
        return [...this.#records.values()]
            .map((active) => this.#record(active))
            .sort((left, right) => left.id.localeCompare(right.id));
    }

    get(id: string): AccessEndpointRecord | undefined {
        const active = this.#records.get(id);
        return active === undefined ? undefined : this.#record(active);
    }

    async reload(): Promise<void> {
        this.#assertOpen();
        for (const active of this.#records.values()) {
            active.fingerprint = "";
            active.restartAttempt = 0;
            active.retryAt = undefined;
        }
        await this.reconcile();
    }

    async upsert(value: ExtensionJsonValue): Promise<AccessEndpointRecord> {
        this.#assertOpen();
        const rawEntries = await this.#readRawEndpoints();
        const candidate = mergePreservedSecretFields(value, rawEntries);
        const endpoint = parseAccessConfig({ endpoints: [candidate] }).endpoints[0]!;
        const next = [...rawEntries];
        const index = next.findIndex((entry) => readRawEndpointId(entry) === endpoint.id);
        const serialized = endpointToJson(endpoint);
        if (index === -1) next.push(serialized);
        else next[index] = serialized;
        await this.#writeRawEndpoints(next);
        await this.reconcile();
        return this.get(endpoint.id) ?? this.#initialRecord(endpoint);
    }

    async remove(id: string): Promise<{ id: string; removed: true }> {
        this.#assertOpen();
        const rawEntries = await this.#readRawEndpoints();
        const next = rawEntries.filter((entry) => readRawEndpointId(entry) !== id);
        if (next.length === rawEntries.length) throw new Error(`Access endpoint not found: ${id}.`);
        await this.#writeRawEndpoints(next);
        await this.reconcile();
        return { id, removed: true };
    }

    async setEnabled(id: string, enabled: boolean): Promise<AccessEndpointRecord> {
        this.#assertOpen();
        const rawEntries = await this.#readRawEndpoints();
        const index = rawEntries.findIndex((entry) => readRawEndpointId(entry) === id);
        if (index === -1) throw new Error(`Access endpoint not found: ${id}.`);
        const current = parseAccessConfig({ endpoints: [rawEntries[index]!] }).endpoints[0]!;
        const updated = Object.freeze({ ...current, enabled }) as AccessEndpoint;
        const next = [...rawEntries];
        next[index] = endpointToJson(updated);
        await this.#writeRawEndpoints(next);
        await this.reconcile();
        return this.get(id) ?? this.#initialRecord(updated);
    }

    async setPublicUrl(id: string, publicUrl: string): Promise<AccessEndpointRecord> {
        this.#assertOpen();
        const rawEntries = await this.#readRawEndpoints();
        const index = rawEntries.findIndex((entry) => readRawEndpointId(entry) === id);
        if (index === -1) throw new Error(`Access endpoint not found: ${id}.`);
        const current = parseAccessConfig({ endpoints: [rawEntries[index]!] }).endpoints[0]!;
        const endpoint = parseAccessConfig({
            endpoints: [endpointToJson({ ...current, publicUrl } as AccessEndpoint)],
        }).endpoints[0]!;
        const next = [...rawEntries];
        next[index] = endpointToJson(endpoint);
        await this.#writeRawEndpoints(next);
        await this.reconcile();
        return this.get(id) ?? this.#initialRecord(endpoint);
    }

    async reconcile(): Promise<void> {
        this.#assertOpen();
        if (this.#reconcileTimer !== undefined) {
            clearTimeout(this.#reconcileTimer);
            this.#reconcileTimer = undefined;
            this.#reconcileDeadline = undefined;
        }
        await this.#queueReconcile(true);
    }

    async #queueReconcile(forceRetries: boolean): Promise<void> {
        const operation = this.#reconcilePromise.then(
            async () => await this.#reconcileOnce(forceRetries),
            async () => await this.#reconcileOnce(forceRetries),
        );
        this.#reconcilePromise = operation.catch((error: unknown) => {
            this.#context.logger.error("Access reconcile failed.", {
                error: toError(error).message,
            });
        });
        await operation;
    }

    async dispose(): Promise<void> {
        if (this.#disposed) return;
        this.#disposed = true;
        this.#unsubscribeConfig();
        if (this.#reconcileTimer !== undefined) clearTimeout(this.#reconcileTimer);
        this.#reconcileTimer = undefined;
        this.#reconcileDeadline = undefined;
        const failures: unknown[] = [];
        await this.#binaries.dispose().catch((error) => failures.push(error));
        await this.#reconcilePromise.catch(() => undefined);
        await Promise.all(
            [...this.#records.values()].map(async (active) => {
                active.token = {};
                active.unsubscribePublicUrl?.();
                active.unsubscribePublicUrl = undefined;
                await active.session?.stop().catch((error) => failures.push(error));
                active.session = undefined;
            }),
        );
        if (failures.length === 1) throw failures[0];
        if (failures.length > 1)
            throw new AggregateError(failures, "Access Extension cleanup was incomplete.");
    }

    async #reconcileOnce(forceRetries: boolean): Promise<void> {
        if (this.#disposed) return;
        const config = await this.#readConfigLenient();
        const desired = new Map(config.endpoints.map((endpoint) => [endpoint.id, endpoint]));
        const invalidById = new Map(config.invalid.map((entry) => [entry.id, entry]));
        for (const [id, active] of [...this.#records]) {
            if (desired.has(id) || invalidById.has(id)) continue;
            if (this.#deferRetry(active, forceRetries)) continue;
            const stopFailure = await this.#stopActive(active);
            if (stopFailure !== undefined) {
                active.fingerprint = "";
                active.record = {
                    ...active.record,
                    enabled: false,
                    error: `Failed to stop removed tunnel: ${stopFailure.message}`,
                    state: "error",
                };
                this.#scheduleRetry(active);
                continue;
            }
            this.#records.delete(id);
        }
        for (const entry of config.invalid) await this.#reconcileInvalidEndpoint(entry);
        for (const endpoint of config.endpoints)
            await this.#reconcileEndpoint(endpoint, forceRetries);
    }

    async #reconcileInvalidEndpoint(entry: InvalidAccessEndpoint): Promise<void> {
        let active = this.#records.get(entry.id);
        if (active !== undefined) {
            const stopFailure = await this.#stopActive(active);
            if (stopFailure !== undefined) {
                active.fingerprint = "";
                active.record = {
                    enabled: entry.enabled,
                    error: `Invalid config (${entry.error}); failed to stop previous tunnel: ${stopFailure.message}`,
                    id: entry.id,
                    provider: entry.provider,
                    state: "error",
                    target: entry.target,
                };
                this.#scheduleRetry(active);
                return;
            }
        } else {
            active = {
                fingerprint: "",
                record: {
                    enabled: entry.enabled,
                    error: entry.error,
                    id: entry.id,
                    provider: entry.provider,
                    state: "error",
                    target: entry.target,
                },
                restartAttempt: 0,
                token: {},
            };
            this.#records.set(entry.id, active);
        }
        active.fingerprint = "";
        active.restartAttempt = 0;
        active.retryAt = undefined;
        active.record = Object.freeze({
            enabled: entry.enabled,
            error: entry.error,
            id: entry.id,
            provider: entry.provider,
            state: "error",
            target: entry.target,
        });
    }

    async #reconcileEndpoint(endpoint: AccessEndpoint, forceRetries: boolean): Promise<void> {
        let active = this.#records.get(endpoint.id);
        if (active === undefined) {
            active = {
                fingerprint: "",
                record: this.#initialRecord(endpoint),
                restartAttempt: 0,
                token: {},
            };
            this.#records.set(endpoint.id, active);
        }
        if (!endpoint.enabled) {
            if (!active.record.enabled && this.#deferRetry(active, forceRetries)) return;
            const stopFailure = await this.#stopActive(active);
            if (stopFailure !== undefined) {
                this.#recordStopFailure(active, endpoint, stopFailure);
                return;
            }
            active.fingerprint = fingerprint(endpoint, "disabled");
            active.restartAttempt = 0;
            active.retryAt = undefined;
            active.record = this.#initialRecord(endpoint);
            return;
        }

        let resolved;
        try {
            resolved = await resolveAccessTarget(this.#coreConfig, endpoint.target);
        } catch (error) {
            const stopFailure = await this.#stopActive(active);
            if (stopFailure !== undefined) {
                this.#recordStopFailure(active, endpoint, stopFailure);
                return;
            }
            active.fingerprint = "";
            active.record = {
                ...this.#initialRecord(endpoint),
                error: toError(error).message,
                state: "error",
            };
            this.#scheduleRetry(active);
            return;
        }
        if (!resolved.available) {
            const stopFailure = await this.#stopActive(active);
            if (stopFailure !== undefined) {
                this.#recordStopFailure(active, endpoint, stopFailure);
                return;
            }
            active.fingerprint = fingerprint(endpoint, resolved.reason);
            active.restartAttempt = 0;
            active.retryAt = undefined;
            active.record = {
                ...this.#initialRecord(endpoint),
                error: resolved.reason,
                state: "waiting",
            };
            return;
        }
        const nextFingerprint = fingerprint(endpoint, resolved.target.origin.href);
        if (active.session !== undefined && active.fingerprint === nextFingerprint) {
            active.record = {
                ...active.record,
                origin: resolved.target.origin.href,
                ...(active.session.publicUrl() === undefined
                    ? {}
                    : { publicUrl: active.session.publicUrl() }),
                state: "running",
            };
            return;
        }
        if (
            active.session === undefined &&
            active.fingerprint === nextFingerprint &&
            this.#deferRetry(active, forceRetries)
        )
            return;
        if (active.fingerprint !== nextFingerprint) {
            active.restartAttempt = 0;
            active.retryAt = undefined;
        }
        const stopFailure = await this.#stopActive(active);
        if (stopFailure !== undefined) {
            this.#recordStopFailure(active, endpoint, stopFailure);
            return;
        }
        active.fingerprint = nextFingerprint;
        active.record = {
            ...this.#initialRecord(endpoint),
            origin: resolved.target.origin.href,
            state: "starting",
        };
        const token = {};
        active.token = token;
        active.retryAt = undefined;
        try {
            const provider = this.#providers.get(endpoint.provider);
            if (provider === undefined)
                throw new Error(`Access provider is unavailable: ${endpoint.provider}.`);
            const session = await provider.open({
                endpoint,
                target: resolved.target,
            });
            if (this.#disposed || active.token !== token) {
                await session.stop();
                return;
            }
            active.session = session;
            active.unsubscribePublicUrl = session.onPublicUrlChange?.((publicUrl) => {
                void this.#publishPublicUrl(endpoint, active!, token, publicUrl).catch(
                    (error: unknown) =>
                        this.#context.logger.warn("Failed to publish Access public URL.", {
                            endpoint: endpoint.id,
                            error: toError(error).message,
                        }),
                );
            });
            active.restartAttempt = 0;
            active.retryAt = undefined;
            active.record = {
                ...this.#initialRecord(endpoint),
                origin: resolved.target.origin.href,
                ...(session.publicUrl() === undefined ? {} : { publicUrl: session.publicUrl() }),
                state: "running",
            };
            const initialPublicUrl = session.publicUrl();
            if (initialPublicUrl !== undefined)
                await this.#publishPublicUrl(endpoint, active, token, initialPublicUrl);
            void session.closed.then(() => this.#sessionClosed(endpoint.id, token));
        } catch (error) {
            if (active.token !== token || this.#disposed) return;
            active.session = undefined;
            active.record = {
                ...this.#initialRecord(endpoint),
                error: toError(error).message,
                origin: resolved.target.origin.href,
                state: "error",
            };
            this.#scheduleRetry(active);
        }
    }

    #sessionClosed(id: string, token: object): void {
        if (this.#disposed) return;
        const active = this.#records.get(id);
        if (active === undefined || active.token !== token) return;
        active.unsubscribePublicUrl?.();
        active.unsubscribePublicUrl = undefined;
        active.session = undefined;
        active.record = {
            ...active.record,
            error: "Tunnel process exited.",
            state: "error",
        };
        this.#scheduleRetry(active);
    }

    #scheduleRetry(active: ActiveEndpoint): void {
        active.restartAttempt += 1;
        const delay = Math.min(30_000, 1_000 * 2 ** Math.min(5, active.restartAttempt - 1));
        active.retryAt = Date.now() + delay;
        this.#scheduleReconcile(delay);
    }

    #deferRetry(active: ActiveEndpoint, forceRetries: boolean): boolean {
        if (forceRetries || active.retryAt === undefined) return false;
        const delay = active.retryAt - Date.now();
        if (delay <= 0) return false;
        this.#scheduleReconcile(delay);
        return true;
    }

    #scheduleReconcile(delay: number): void {
        if (this.#disposed) return;
        const deadline = Date.now() + Math.max(0, delay);
        if (this.#reconcileTimer !== undefined) {
            if (this.#reconcileDeadline !== undefined && this.#reconcileDeadline <= deadline)
                return;
            clearTimeout(this.#reconcileTimer);
        }
        this.#reconcileDeadline = deadline;
        this.#reconcileTimer = setTimeout(
            () => {
                this.#reconcileTimer = undefined;
                this.#reconcileDeadline = undefined;
                void this.#queueReconcile(false).catch((error: unknown) =>
                    this.#context.logger.error("Access reconcile failed.", {
                        error: toError(error).message,
                    }),
                );
            },
            Math.max(0, deadline - Date.now()),
        );
        this.#reconcileTimer.unref?.();
    }

    async #stopActive(active: ActiveEndpoint): Promise<Error | undefined> {
        active.token = {};
        active.unsubscribePublicUrl?.();
        active.unsubscribePublicUrl = undefined;
        const session = active.session;
        if (session === undefined) return undefined;
        try {
            await session.stop();
            active.session = undefined;
            return undefined;
        } catch (error) {
            const failure = toError(error);
            this.#context.logger.warn("Access tunnel stop failed.", {
                endpoint: active.record.id,
                error: failure.message,
            });
            return failure;
        }
    }

    #recordStopFailure(active: ActiveEndpoint, endpoint: AccessEndpoint, failure: Error): void {
        active.fingerprint = "";
        active.record = {
            ...this.#initialRecord(endpoint),
            error: `Failed to stop previous tunnel: ${failure.message}`,
            state: "error",
        };
        this.#scheduleRetry(active);
    }

    async #readConfigLenient() {
        const endpoints = await this.#config.get("access.endpoints");
        return parseAccessConfigLenient({ endpoints: endpoints ?? [] });
    }

    async #readRawEndpoints(): Promise<ExtensionJsonValue[]> {
        const endpoints = await this.#config.get("access.endpoints");
        if (endpoints === undefined) return [];
        if (!Array.isArray(endpoints))
            throw new TypeError("Access Config endpoints must be an array.");
        return endpoints;
    }

    async #writeRawEndpoints(endpoints: readonly ExtensionJsonValue[]): Promise<void> {
        await this.#config.update({
            "access.endpoints": [...endpoints],
        });
    }

    async #publishPublicUrl(
        endpoint: AccessEndpoint,
        active: ActiveEndpoint,
        token: object,
        publicUrl: string,
    ): Promise<void> {
        if (this.#disposed || active.token !== token) return;
        const path = `${endpoint.target}.publicBaseUrl`;
        const current = await this.#coreConfig.get(path);
        if (
            current !== undefined &&
            current !== active.publishedPublicUrl &&
            current !== publicUrl &&
            !isEquivalentLocalBaseUrl(current, active.record.origin)
        )
            return;
        if (current === publicUrl) {
            active.publishedPublicUrl = publicUrl;
            return;
        }
        await this.#coreConfig.update({ [path]: publicUrl });
        active.publishedPublicUrl = publicUrl;
    }

    #record(active: ActiveEndpoint): AccessEndpointRecord {
        const publicUrl = active.session?.publicUrl() ?? active.record.publicUrl;
        return Object.freeze({
            ...active.record,
            ...(publicUrl === undefined ? {} : { publicUrl }),
        });
    }

    #initialRecord(endpoint: AccessEndpoint): AccessEndpointRecord {
        const base = {
            ...(endpoint.binary === undefined ? {} : { binary: endpoint.binary }),
            enabled: endpoint.enabled,
            id: endpoint.id,
            provider: endpoint.provider,
            ...(endpoint.publicUrl === undefined ? {} : { publicUrl: endpoint.publicUrl }),
            state: endpoint.enabled ? ("waiting" as const) : ("disabled" as const),
            target: endpoint.target,
        };
        if (endpoint.provider === "cloudflared") {
            return Object.freeze({
                ...base,
                ...(endpoint.arguments === undefined ? {} : { arguments: endpoint.arguments }),
                hasToken: Boolean(
                    (endpoint.token !== undefined && endpoint.token.length > 0) ||
                    endpoint.tokenSecret !== undefined,
                ),
                ...(endpoint.tokenSecret === undefined
                    ? {}
                    : { tokenSecret: endpoint.tokenSecret }),
            });
        }
        if (endpoint.provider === "frp") {
            return Object.freeze({
                ...base,
                ...(endpoint.arguments === undefined ? {} : { arguments: endpoint.arguments }),
                hasToken: Boolean(
                    (endpoint.token !== undefined && endpoint.token.length > 0) ||
                    endpoint.tokenSecret !== undefined,
                ),
                remotePort: endpoint.remotePort,
                serverHost: endpoint.serverHost,
                serverPort: endpoint.serverPort,
                ...(endpoint.tokenSecret === undefined
                    ? {}
                    : { tokenSecret: endpoint.tokenSecret }),
            });
        }
        return Object.freeze({
            ...base,
            host: endpoint.host,
            ...(endpoint.identityFile === undefined ? {} : { identityFile: endpoint.identityFile }),
            ...(endpoint.options === undefined ? {} : { options: endpoint.options }),
            port: endpoint.port,
            remoteBindHost: endpoint.remoteBindHost,
            remotePort: endpoint.remotePort,
            ...(endpoint.user === undefined ? {} : { user: endpoint.user }),
        });
    }

    #assertOpen(): void {
        if (this.#disposed) throw new Error("Access Extension is disposed.");
    }
}

function fingerprint(endpoint: AccessEndpoint, target: string): string {
    return JSON.stringify([endpoint, target]);
}

function isEquivalentLocalBaseUrl(
    current: ExtensionJsonValue,
    origin: string | undefined,
): boolean {
    if (typeof current !== "string" || origin === undefined) return false;
    let left: URL;
    let right: URL;
    try {
        left = new URL(current);
        right = new URL(origin);
    } catch {
        return false;
    }
    if (left.protocol !== right.protocol || effectivePort(left) !== effectivePort(right))
        return false;
    return equivalentLocalHost(left.hostname, right.hostname);
}

function effectivePort(url: URL): string {
    if (url.port.length > 0) return url.port;
    return url.protocol === "https:" ? "443" : url.protocol === "http:" ? "80" : "";
}

function stripIpv6Brackets(host: string): string {
    return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function equivalentLocalHost(left: string, right: string): boolean {
    const normalizedLeft = stripIpv6Brackets(left).toLowerCase();
    const normalizedRight = stripIpv6Brackets(right).toLowerCase();
    if (normalizedLeft === normalizedRight) return true;
    const local = new Set(["0.0.0.0", "127.0.0.1", "::", "::1", "localhost"]);
    return local.has(normalizedLeft) && local.has(normalizedRight);
}

function isPlainRecord(value: unknown): value is Record<string, ExtensionJsonValue> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readRawEndpointId(value: ExtensionJsonValue): string | undefined {
    return isPlainRecord(value) && typeof value.id === "string" ? value.id : undefined;
}

function mergePreservedSecretFields(
    value: ExtensionJsonValue,
    existing: readonly ExtensionJsonValue[],
): ExtensionJsonValue {
    if (!isPlainRecord(value)) return value;
    const id = typeof value.id === "string" ? value.id : undefined;
    const provider = value.provider;
    if (id === undefined || (provider !== "cloudflared" && provider !== "frp")) return value;
    if (value.token !== undefined || value.tokenSecret !== undefined) return value;
    const prior = existing.find(
        (entry) => isPlainRecord(entry) && entry.id === id && entry.provider === provider,
    );
    if (!isPlainRecord(prior)) return value;
    return {
        ...value,
        ...(prior.token !== undefined ? { token: prior.token } : {}),
        ...(prior.tokenSecret !== undefined ? { tokenSecret: prior.tokenSecret } : {}),
    };
}

function toError(error: unknown): Error {
    return error instanceof Error ? error : new Error(String(error));
}
