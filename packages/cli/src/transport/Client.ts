import {
    CONTROL_PROTOCOL_VERSION,
    Endpoint,
    PEER_CONTROL_PORT,
    connectControlChannel,
    createPortClient,
    createApprovalTransport,
    createCliCommandTransport,
    createCodeTransport,
    createConfigTransport,
    createInstanceTransport,
    createContextTransport,
    createDebugTransport,
    createExtensionRuntimeTransport,
    createAuthTransport,
    createMessageTransport,
    createOverviewTransport,
    createConnectionTransport,
    createProcessTransport,
    createServerTransport,
    createTerminalTransport,
    createToolTransport,
    type ApprovalTransport,
    type CodeTransport,
    type ConfigTransport,
    type InstanceTransport,
    type ContextTransport,
    type ControlChannelOptions,
    type DebugTransport,
    type ExtensionRuntimeTransport,
    type AuthTransport,
    type MessageTransport,
    type OverviewTransport,
    type ConnectionTransport,
    type ProcessTransport,
    type ServerTransport,
    type TerminalTransport,
    type ToolTransport,
} from "@portable-devshell/shared";

import { CliRenderError } from "../app/Failure.js";
import { createCliRuntimeAdapter, type CliClientRuntime } from "./Runtime.js";
import { createCliCommandAdapter, type CliClientCommand } from "./Command.js";
import { CliClientEventStream } from "./Stream.js";

export { CliClientEventStream };

export interface CliClientOptions extends ControlChannelOptions {}

/**
 * CLI-local dependency surface. It carries the explicitly named domain
 * transports the stateless CLI composes over one shared Endpoint; it holds no
 * aggregate snapshot or subscription policy.
 */
export interface CliClients {
    approval(instance: string): ApprovalTransport;
    cli: CliClientCommand;
    code?: CodeTransport;
    config: ConfigTransport;
    context: ContextTransport;
    contextMessage: MessageTransport;
    debug: DebugTransport;
    extension: ExtensionRuntimeTransport;
    instance: InstanceTransport;
    mcp: AuthTransport;
    overview: OverviewTransport;
    peer?: {
        discover(targetHost: string): Promise<unknown>;
        list(): Promise<unknown>;
        connect(input: {
            readonly initiatorHost: string;
            readonly targetHost: string;
            readonly allowedPorts: readonly string[];
            readonly stunServers?: readonly string[];
        }): Promise<unknown>;
        revoke(input: { readonly grantId?: string; readonly host?: string; readonly reason?: string }): Promise<unknown>;
        grants(host?: string): Promise<unknown>;
    };
    reverse: ConnectionTransport;
    runtime(instance: string): CliClientRuntime;
    server: ServerTransport;
    terminal?(instance: string): TerminalTransport;
    tool(instance: string): ToolTransport;
    close(): void;
    reconnect(): Promise<void>;
}

export function createCliClients(options: CliClientOptions = {}): CliClients {
    const endpoint = new Endpoint({
        connectChannel: (signal) => connectControlChannel(options, signal),
    });
    const peerPort = createPortClient(endpoint, "@control", PEER_CONTROL_PORT);
    return {
        approval: (instance) => createApprovalTransport(endpoint, instance),
        cli: createCliCommandAdapter(
            endpoint,
            createCliCommandTransport(endpoint),
        ),
        code: createCodeTransport(endpoint),
        config: createConfigTransport(endpoint),
        context: createContextTransport(endpoint),
        contextMessage: createMessageTransport(endpoint),
        debug: createDebugTransport(endpoint),
        extension: createExtensionRuntimeTransport(endpoint),
        instance: createInstanceTransport(endpoint),
        mcp: createAuthTransport(endpoint),
        overview: createOverviewTransport(endpoint),
        peer: {
            discover: (targetHost) => peerPort.request("discover", { targetHost }),
            list: () => peerPort.request("list", {}),
            connect: (input) => peerPort.request("connect", input),
            revoke: (input) => peerPort.request("revoke", input),
            grants: (host) =>
                peerPort.request("grants", host === undefined ? {} : { host }),
        },
        reverse: createConnectionTransport(endpoint),
        runtime: (instance) => {
            const runtime: ProcessTransport = createProcessTransport(
                endpoint,
                instance,
            );
            return createCliRuntimeAdapter(endpoint, instance, runtime);
        },
        server: createServerTransport(endpoint, { clientKind: "cli" }),
        terminal: (instance) => createTerminalTransport(endpoint, instance),
        tool: (instance) => createToolTransport(endpoint, instance),
        close: () => endpoint.close(),
        reconnect: async () => await endpoint.reconnect(),
    };
}

export async function negotiateCliControl(clients: CliClients): Promise<void> {
    const hello = await clients.server.hello();
    if (hello.protocolVersion !== CONTROL_PROTOCOL_VERSION) {
        throw new CliRenderError(
            "control.protocolVersionMismatch",
            `Incompatible control protocol version: ${hello.protocolVersion}.`,
        );
    }
}
