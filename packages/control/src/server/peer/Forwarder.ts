import {
    createRemoteError,
    Rpc,
    type Endpoint,
    type Host,
    type JsonValue,
    type PortName,
} from "@portable-devshell/shared";

import type { PeerCoordinator } from "./Coordinator.js";

export interface ControlGatewayEndpointBinding {
    readonly host: Host;
    readonly endpoint: Endpoint;
}

/**
 * Controlled Gateway Forwarder for Control plane.
 *
 * Bridges RPC calls between registered endpoints when a direct Peer Route is
 * unavailable or torn down, enforcing the exact same PeerCoordinator policy
 * and audit boundary as direct peer links.
 */
export class ControlGatewayForwarder {
    readonly #coordinator: PeerCoordinator;
    readonly #endpoints = new Map<Host, Endpoint>();

    constructor(coordinator: PeerCoordinator) {
        this.#coordinator = coordinator;
    }

    attachEndpoint(host: Host, endpoint: Endpoint): () => void {
        this.#endpoints.set(host, endpoint);
        return () => {
            if (this.#endpoints.get(host) === endpoint) {
                this.#endpoints.delete(host);
            }
        };
    }

    hasEndpoint(host: Host): boolean {
        return this.#endpoints.has(host);
    }

    async forwardRpc(input: {
        readonly sourceHost: Host;
        readonly destHost: Host;
        readonly destPort: PortName;
        readonly method: string;
        readonly payload?: JsonValue;
        readonly signal?: AbortSignal;
    }): Promise<JsonValue> {
        const decision = await this.#coordinator.authorizeGatewayForward(
            input.sourceHost,
            input.destHost,
            input.destPort,
        );
        if (!decision.allowed) {
            throw createRemoteError({
                code: "permission_denied",
                message:
                    decision.reason ??
                    `Control Gateway denied forwarding from ${input.sourceHost} to ${input.destHost}:${input.destPort}.`,
                retryable: false,
            });
        }
        const target = this.#endpoints.get(input.destHost);
        if (target === undefined) {
            throw createRemoteError({
                code: "route_not_found",
                message: `No Control Gateway route to ${input.destHost}.`,
                retryable: false,
            });
        }
        const connection = await target.connect(
            input.destHost,
            input.destPort,
            input.signal,
        );
        const rpc = new Rpc(connection);
        try {
            return (await rpc.request(
                input.method,
                input.payload,
                input.signal,
            )) as JsonValue;
        } finally {
            rpc.close();
        }
    }
}
