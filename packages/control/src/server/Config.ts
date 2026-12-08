import type { ControlConfig } from "@portable-devshell/shared";

import type { ConfigRuntimeChangeSet } from "../config/Api.js";
import type { McpControlModule } from "./mcp/Module.js";
import type {
    ControlWebRuntime,
    ControlWebTransportPort,
} from "./web/Runtime.js";

export interface ControlServerConfigOptions {
    applyNetworkCandidates?(config: ControlConfig): void;
    mcp: McpControlModule;
    replaceHttpRoutes(config: ControlConfig): Promise<void>;
    transport: ControlWebTransportPort;
    web: ControlWebRuntime;
}

export class ControlServerConfig {
    readonly #applyNetworkCandidates?: (config: ControlConfig) => void;
    readonly #mcp: McpControlModule;
    readonly #replaceHttpRoutes: (config: ControlConfig) => Promise<void>;
    readonly #transport: ControlWebTransportPort;
    readonly #web: ControlWebRuntime;

    constructor(options: ControlServerConfigOptions) {
        this.#applyNetworkCandidates = options.applyNetworkCandidates;
        this.#mcp = options.mcp;
        this.#replaceHttpRoutes = options.replaceHttpRoutes;
        this.#transport = options.transport;
        this.#web = options.web;
    }

    async apply(
        previous: ControlConfig,
        next: ControlConfig,
        changes: ConfigRuntimeChangeSet,
    ): Promise<boolean> {
        if (changes.network === true) {
            if (
                !changes.mcp &&
                !changes.web &&
                isCandidateOnlyNetworkChange(previous, next) &&
                this.#applyNetworkCandidates !== undefined
            ) {
                this.#applyNetworkCandidates(next);
                return true;
            }
            return false;
        }
        if (
            changes.instanceAuth &&
            !changes.mcp &&
            !changes.web &&
            !changes.network
        ) {
            return true;
        }

        if (
            changes.web &&
            !changes.mcp &&
            previous.web.enabled &&
            next.web.enabled &&
            endpointIsIndependent(
                previous.web,
                previous.mcp,
                previous.mcp.enabled,
            ) &&
            endpointIsIndependent(next.web, next.mcp, next.mcp.enabled)
        ) {
            await this.#web.replace(previous, next, this.#transport);
            return true;
        }
        if (
            changes.mcp &&
            !changes.web &&
            endpointIsIndependent(
                previous.mcp,
                previous.web,
                previous.web.enabled,
            ) &&
            endpointIsIndependent(next.mcp, next.web, next.web.enabled)
        ) {
            await this.#replaceMcp(previous, next);
            return true;
        }
        return false;
    }

    async #replaceMcp(previous: ControlConfig, next: ControlConfig): Promise<void> {
        const retired = await this.#mcp.replaceMcpHost(previous, next);
        try {
            await this.#replaceHttpRoutes(next);
        } catch (error) {
            const rollbackFailures: unknown[] = [];
            await this.#mcp
                .restoreMcpHost(retired, previous)
                .catch((rollbackError) => rollbackFailures.push(rollbackError));
            await this.#replaceHttpRoutes(previous)
                .catch((rollbackError) => rollbackFailures.push(rollbackError));
            if (rollbackFailures.length > 0) {
                throw new AggregateError(
                    [error, ...rollbackFailures],
                    "MCP hot replacement failed and runtime rollback was incomplete.",
                );
            }
            throw error;
        }
        // Runtime already points at the new generation. Retiring the old Host
        // is cleanup, not a reason to undo the committed configuration.
        if (retired !== undefined)
            await this.#mcp.stopHost(retired).catch((error) =>
                console.warn("Retired MCP Host stop failed:", error));
        if (retired !== undefined && retired !== this.#mcp.host && "dispose" in retired &&
            typeof retired.dispose === "function")
            await retired.dispose().catch((error: unknown) => {
                // Replacement is committed: a retired-owner cleanup failure must
                // not make ConfigEngine restore a config the runtime no longer uses.
                console.warn("Retired MCP Host cleanup failed:", error);
            });
    }
}

function endpointIsIndependent(
    endpoint: { listenHost: string; listenPort: number },
    other: { listenHost: string; listenPort: number },
    otherEnabled: boolean,
): boolean {
    return !otherEnabled || !sameEndpoint(endpoint, other);
}

function sameEndpoint(
    left: { listenHost: string; listenPort: number },
    right: { listenHost: string; listenPort: number },
): boolean {
    return (
        left.listenHost === right.listenHost &&
        left.listenPort === right.listenPort
    );
}

function isCandidateOnlyNetworkChange(
    previous: ControlConfig,
    next: ControlConfig,
): boolean {
    const prevNet = previous.network;
    const nextNet = next.network;
    if (nextNet === undefined) return false;
    return (
        prevNet?.mode === nextNet.mode &&
        prevNet?.listenHost === nextNet.listenHost &&
        prevNet?.listenPort === nextNet.listenPort &&
        prevNet?.publicBaseUrl === nextNet.publicBaseUrl &&
        prevNet?.direct === nextNet.direct &&
        JSON.stringify(prevNet?.stunServers ?? []) ===
            JSON.stringify(nextNet.stunServers ?? [])
    );
}
