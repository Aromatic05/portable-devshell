import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { join } from "node:path";

import {
    createRemoteError,
    controlErrorCodes,
    resolveEffectiveInstanceId,
    type ArtifactTargetDescriptor,
    type ArtifactTransferRecord,
} from "@portable-devshell/shared";

import { ArtifactHttpRoute, artifactShareRoute } from "./route/Http.js";
import { ArtifactHostBridge } from "./host/index.js";
import { ArtifactService } from "./Service.js";
import type { InstanceRegistry } from "../instance/Api.js";
import type { ControlPathHome } from "@portable-devshell/shared";
import type {
    ArtifactRuntime,
    ArtifactRuntimeOptions,
} from "./Api.js";

class ArtifactRuntimeState implements ArtifactRuntime {
    readonly #controlPaths: ControlPathHome;
    readonly #homeDirectory: string;
    readonly #instances: InstanceRegistry;
    readonly #hostTransferAuthorities = new Set<string>();
    readonly #bridge: ArtifactHostBridge;
    readonly #service: ArtifactService;
    #shareHttpBaseUrl?: URL;

    constructor(options: ArtifactRuntimeOptions) {
        this.#controlPaths = options.controlPaths;
        this.#homeDirectory = options.homeDirectory ?? homedir();
        this.#instances = options.instances;
        this.#bridge = new ArtifactHostBridge({
            homeDirectory: this.#homeDirectory,
            storageDir: join(this.#controlPaths.artifactsDir, "host"),
        });
        this.#service = new ArtifactService({
            directTransfer: options.config().control.artifactDirectTransfer,
            resolveEndpoint: (name, authorityInstance) =>
                this.#resolveEndpoint(name, authorityInstance),
            resolveInstanceId: (name) => {
                if (name === "host") return undefined;
                const runtime = this.#instances.get(name);
                if (runtime?.config?.id !== undefined) return runtime.config.id;
                const configured = options
                    .config()
                    ?.instances?.find((item) => item.name === name);
                return configured === undefined
                    ? undefined
                    : resolveEffectiveInstanceId(configured);
            },
            resolveInstanceName: (instanceId) => {
                const normalized = instanceId.trim().toLowerCase();
                for (const runtime of this.#instances.list()) {
                    if (
                        runtime.config?.id?.trim().toLowerCase() === normalized
                    ) {
                        return runtime.config.name;
                    }
                }
                const configured = options
                    .config()
                    ?.instances?.find(
                        (item) =>
                            resolveEffectiveInstanceId(item)
                                .trim()
                                .toLowerCase() === normalized,
                    );
                return configured?.name;
            },
            ...(options.objectRegistry === undefined ? {} : { objectRegistry: options.objectRegistry }),
            shareUrl: (token) => artifactShareUrl(this.#shareHttpBaseUrl, token),
            storageDir: this.#controlPaths.artifactsDir,
        });
    }

    get service(): ArtifactService {
        return this.#service;
    }

    async start(): Promise<void> {
        await this.#bridge.initialize();
        await this.#service.initialize();
    }

    installHttpRoute(
        server: Parameters<ArtifactRuntime["installHttpRoute"]>[0],
        publicBaseUrl?: string,
    ): () => void {
        const address = server.address;
        if (address === null || typeof address === "string")
            throw new Error("Artifact share route requires a running TCP listener.");
        const base = new URL(
            publicBaseUrl ??
                `http://${normalizeArtifactHttpHost(address.address)}:${address.port}`,
        );
        if (base.port === "0") base.port = String(address.port);
        const uninstall = new ArtifactHttpRoute(this.service, {
            publicBaseUrl: base.toString(),
        }).install(server);
        this.#shareHttpBaseUrl = base;
        return () => {
            if (this.#shareHttpBaseUrl === base) this.#shareHttpBaseUrl = undefined;
            uninstall();
        };
    }

    async stop(): Promise<void> {
        await this.#service.stop();
    }

    async transferHostPath(
        sourcePath: string,
        target: ArtifactTargetDescriptor,
        overwrite?: boolean,
        signal?: AbortSignal,
    ): Promise<ArtifactTransferRecord> {
        signal?.throwIfAborted();
        if (target.workspace === undefined)
            throw new TypeError("Host Artifact transfer target requires a workspace.");
        const authority = `@host-artifact:${randomUUID()}`;
        this.#hostTransferAuthorities.add(authority);
        try {
            const started = await this.service.startTransfer(
                {
                    instance: "host",
                    operation: "start",
                    ...(overwrite === undefined
                        ? {}
                        : { overwrite }),
                    sourcePath,
                    sourceWorkspace: sourcePath,
                    targetInstance: target.instance,
                    targetPath: target.path,
                    targetWorkspace: target.workspace,
                },
                authority,
            );
            const transferId = started.transfer.transferId;
            const abort = () => {
                void this.service
                    .cancelTransfer(transferId)
                    .catch(() => undefined);
            };
            signal?.addEventListener("abort", abort, { once: true });
            try {
                const completed =
                    await this.service.waitForTransfer(transferId);
                signal?.throwIfAborted();
                if (completed.status !== "completed") {
                    throw new Error(
                        completed.failure?.message ??
                            `Host Artifact transfer ${transferId} ended with status ${completed.status}.`,
                    );
                }
                return completed;
            } finally {
                signal?.removeEventListener("abort", abort);
            }
        } finally {
            this.#hostTransferAuthorities.delete(authority);
        }
    }

    #resolveEndpoint(name: string, authorityInstance?: string) {
        if (name !== "host") return this.#instances.get(name)?.artifact;
        if (authorityInstance === undefined || this.#bridge === undefined)
            return undefined;
        if (!this.#hostTransferAuthorities.has(authorityInstance))
            return undefined;
        return this.#bridge.endpointFor({
            authorityInstance,
            provider: "local",
            securityMode: "disabled",
        });
    }
}

export function createArtifactRuntime(
    options: ArtifactRuntimeOptions,
): ArtifactRuntime {
    return new ArtifactRuntimeState(options);
}

function artifactShareUrl(activeBase: URL | undefined, token: string): string {
    if (activeBase === undefined) {
        throw createRemoteError({
            code: controlErrorCodes.configValidationFailed,
            message:
                "Artifact sharing requires a running HTTP listener.",
            retryable: false,
        });
    }
    const base = new URL(activeBase);
    base.pathname = `${artifactShareRoute(base.toString())}/${encodeURIComponent(token)}`;
    base.search = "";
    base.hash = "";
    return base.toString();
}

function normalizeArtifactHttpHost(host: string): string {
    if (host === "0.0.0.0" || host === "::") return "127.0.0.1";
    return host.includes(":") && !host.startsWith("[") ? `[${host}]` : host;
}
