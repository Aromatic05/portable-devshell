import { existsSync } from "node:fs";
import { join } from "node:path";

import type { ExtensionContext, ExtensionJsonValue } from "@portable-devshell/extension";
import type { ExtensionProcessCapability } from "@portable-devshell/extension/process";

import { readAgentId, readMessageInput, readStartInput } from "./AgentInput.js";
import { openAgentToolSession } from "./AgentToolAdapter.js";
import { AgentHost, type AgentHostRecord } from "./host/AgentHost.js";
import type { AgentProvider } from "./provider/AgentProvider.js";
import { AgentProviderRegistry } from "./provider/AgentProviderRegistry.js";
import { AgentProviderRuntimePaths } from "./provider/AgentProviderRuntimePaths.js";
import { parseAgentWorkerTarget } from "./worker/AgentWorkerTarget.js";
import {
    PI_BOOTSTRAP_VERSION,
    PiProviderInstaller,
} from "../provider/pi/install/ProviderInstaller.js";
import { PI_WEB_ARCHIVE_FILENAME, PiWebServer } from "../provider/pi/render/PiWebServer.js";
import { PI_PROVIDER_ID, PI_PROVIDER_VERSION } from "../provider/pi/runtime/Provider.js";

export const AGENT_WEB_RELATIVE_PATH = "extensions/agent/";

export interface AgentExtensionRuntimeOptions {
    piWebBasePath?: string;
    piWebRoot?: string;
    providers?: readonly AgentProvider[];
    registry?: AgentProviderRegistry;
    resolveProvider?: (requested?: string) => Promise<string>;
}

export class AgentExtensionRuntime {
    readonly #context: ExtensionContext;
    readonly #host: AgentHost;
    readonly #piWebBasePath?: string;
    readonly #piWebRoot?: string;
    readonly #processes: ExtensionProcessCapability;
    readonly #providers: AgentProviderRegistry;
    readonly #resolveProvider?: (requested?: string) => Promise<string>;
    #disposed = false;
    #piWebServer?: PiWebServer;
    #piWebStarting?: Promise<PiWebServer>;

    constructor(context: ExtensionContext, options: AgentExtensionRuntimeOptions = {}) {
        this.#context = context;
        const processes = context.capabilities.processes;
        if (processes === undefined)
            throw new Error("Agent Extension requires the processes capability.");
        this.#processes = processes;
        this.#piWebBasePath = options.piWebBasePath;
        this.#piWebRoot = options.piWebRoot;
        this.#providers = options.registry ?? new AgentProviderRegistry(options.providers ?? []);
        this.#resolveProvider = options.resolveProvider;
        this.#host = new AgentHost({
            processes,
            registry: this.#providers,
            runtimeRootDirectory: context.paths.stateDirectory,
            webBasePath: "/",
        });
    }

    list(): AgentHostRecord[] {
        return this.#host.list();
    }

    get(agentId: string): AgentHostRecord | undefined {
        return this.#host.get(agentId);
    }

    isProviderInUse(providerId: string): boolean {
        return this.#host.isProviderInUse(providerId);
    }

    async start(
        value: ExtensionJsonValue | undefined,
        options?: { ctxId?: string },
    ): Promise<AgentHostRecord> {
        const input = readStartInput(value);
        const requested = parseAgentWorkerTarget(input.target);
        const provider = await this.#selectProvider(input.provider);
        const tools = await openAgentToolSession(this.#context, requested, options?.ctxId);
        return await this.#host.start({
            provider,
            target: tools.target,
            tools,
        });
    }

    async #selectProvider(requested?: string): Promise<string> {
        if (this.#resolveProvider !== undefined) return await this.#resolveProvider(requested);
        if (requested !== undefined) {
            this.#providers.require(requested);
            return requested;
        }
        const providers = this.#providers.list();
        if (providers.length === 1) return providers[0]!.id;
        if (providers.length === 0) throw new Error("No enabled Agent provider is available.");
        throw new Error("Multiple Agent providers are enabled; select one with --provider.");
    }

    async prompt(value: ExtensionJsonValue | undefined): Promise<void> {
        const input = readMessageInput(value);
        await this.#host.prompt(input.agentId, input.message);
    }

    async steer(value: ExtensionJsonValue | undefined): Promise<void> {
        const input = readMessageInput(value);
        await this.#host.steer(input.agentId, input.message);
    }

    async followUp(value: ExtensionJsonValue | undefined): Promise<void> {
        const input = readMessageInput(value);
        await this.#host.followUp(input.agentId, input.message);
    }

    async waitForIdle(value: ExtensionJsonValue | undefined): Promise<void> {
        await this.#host.waitForIdle(readAgentId(value));
    }

    async abort(value: ExtensionJsonValue | undefined): Promise<void> {
        await this.#host.abort(readAgentId(value));
    }

    async reload(value: ExtensionJsonValue | undefined): Promise<void> {
        await this.#host.reload(readAgentId(value));
    }

    async stop(value: ExtensionJsonValue | undefined): Promise<AgentHostRecord> {
        return await this.#host.stop(readAgentId(value));
    }

    async webUpstream(): Promise<URL | undefined> {
        if (this.#disposed) {
            throw new Error("Agent Extension runtime has been disposed.");
        }
        const provider = await this.#selectWebProvider();
        if (provider === PI_PROVIDER_ID) {
            const webRoot = this.#piWebRoot ?? PiWebServer.resolveDefaultWebRoot();
            const hasBuiltWeb =
                existsSync(join(webRoot, ".next", "standalone", "server.js")) ||
                existsSync(join(webRoot, PI_WEB_ARCHIVE_FILENAME)) ||
                existsSync(join(webRoot, ".next", "BUILD_ID"));
            if (hasBuiltWeb) {
                const server = await this.#ensurePiWebServer(webRoot);
                return new URL(server.upstream.toString());
            }
        }
        const endpoint = await this.#host.ensureWebEndpoint(provider);
        return endpoint === undefined ? undefined : new URL(endpoint.upstream);
    }

    async #selectWebProvider(): Promise<string> {
        try {
            return await this.#selectProvider();
        } catch (error) {
            const providers = this.#providers.list();
            if (
                providers.length > 1 &&
                this.#providers.get(PI_PROVIDER_ID) !== undefined &&
                error instanceof Error &&
                /multiple\b.*provider/iu.test(error.message)
            ) {
                return PI_PROVIDER_ID;
            }
            throw error;
        }
    }

    async #resolveManagedPiInstallation(): Promise<
        { entrypoint: string; moduleRoot: string } | undefined
    > {
        const provider = this.#providers.get(PI_PROVIDER_ID);
        const runtimePaths = new AgentProviderRuntimePaths({
            provider: PI_PROVIDER_ID,
            rootDirectory: this.#context.paths.stateDirectory,
            version: provider?.version ?? PI_PROVIDER_VERSION,
        });
        try {
            const installation = await new PiProviderInstaller({
                version: PI_BOOTSTRAP_VERSION,
            }).ensureInstalled(runtimePaths);
            return {
                entrypoint: installation.entrypoint,
                moduleRoot: installation.moduleRoot,
            };
        } catch {
            return undefined;
        }
    }

    async #ensurePiWebServer(webRoot: string): Promise<PiWebServer> {
        if (this.#disposed) {
            throw new Error("Agent Extension runtime has been disposed.");
        }
        if (this.#piWebServer?.isAlive()) {
            return this.#piWebServer;
        }
        if (this.#piWebStarting !== undefined) {
            return await this.#piWebStarting;
        }
        const basePath =
            this.#piWebBasePath?.trim() ||
            process.env.PI_WEB_BASE_PATH?.trim() ||
            "/web/extensions/agent";
        const starting = (async () => {
            const managedPi = await this.#resolveManagedPiInstallation();
            if (this.#disposed) {
                throw new Error("Agent Extension runtime has been disposed.");
            }
            return await PiWebServer.start({
                adaptExtensionPath: PiWebServer.resolveDefaultAdaptExtensionPath(),
                basePath,
                cacheDirectory: join(this.#context.paths.stateDirectory, "pi-web"),
                ...(managedPi === undefined
                    ? {}
                    : {
                          piSdkEntrypoint: managedPi.entrypoint,
                          providerModuleRoot: managedPi.moduleRoot,
                      }),
                processes: this.#processes,
                webRoot,
            });
        })();
        this.#piWebStarting = starting;
        try {
            const server = await starting;
            if (this.#disposed) {
                await server.stop().catch(() => undefined);
                throw new Error("Agent Extension runtime has been disposed.");
            }
            this.#piWebServer = server;
            return server;
        } finally {
            if (this.#piWebStarting === starting) {
                this.#piWebStarting = undefined;
            }
        }
    }

    async dispose(): Promise<void> {
        this.#disposed = true;
        const pendingPiWeb = this.#piWebStarting;
        const piWeb =
            this.#piWebServer ??
            (pendingPiWeb === undefined ? undefined : await pendingPiWeb.catch(() => undefined));
        this.#piWebServer = undefined;
        if (piWeb !== undefined) {
            await piWeb.stop().catch(() => undefined);
        }
        await this.#host.stopAll();
    }
}
