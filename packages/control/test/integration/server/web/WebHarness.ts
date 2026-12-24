import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import type { AddressInfo } from "node:net";

import { HttpHost } from "@portable-devshell/mcp/testing";
import {
    CONTROL_PROTOCOL_RANGE,
    Endpoint,
    Rpc,
    type Channel,
    type ControlHostDefinition,
    type JsonValue,
} from "@portable-devshell/shared";
import { negotiateControlProtocol } from "../../../../src/server/Protocol.ts";
import { ControlTransportServer } from "../../../../src/server/transport/endpoint/Server.ts";
import { ControlWebSocketListener } from "../../../../src/server/web/Socket.ts";
import type { ControlWebSocketAccessService } from "../../../../src/server/web/auth/Access.ts";
import { ControlWebSessionService } from "../../../../src/server/web/auth/Session.ts";
import { cleanupInOrder } from "../../../../../../test/TestCleanup.ts";

export function createControlServerRouteHosts(): readonly ControlHostDefinition[] {
    return [
        {
            host: "@control",
            ports: [
                {
                    name: "server",
                    operations: [
                        {
                            name: "hello",
                            handle: (request, context) =>
                                negotiateControlProtocol(
                                    request.payload,
                                    context.peer,
                                ) as unknown as JsonValue,
                        },
                        { name: "ping", handle: () => ({ pong: true }) },
                    ],
                },
            ],
        },
    ];
}

export function createStubMcpWorker(): never {
    return {
        async appendMcpSessionClosed() {},
        async appendMcpSessionOpened() {},
        async appendMcpToolCalled() {},
        async callTool() {
            return { exitCode: 0, stderr: "", stdout: "" };
        },
        listTools: () => [],
        snapshot: () => ({ ready: true }),
    } as never;
}

export function httpOrigin(server: { address: AddressInfo | string | null | undefined }): string {
    const address = server.address;
    if (!address || typeof address === "string") {
        throw new Error("HTTP server did not expose a TCP address.");
    }
    return `http://127.0.0.1:${address.port}`;
}

export async function startWebSocketServer(
    t: TestContext,
    opts: {
        access?: (sessions: ControlWebSessionService) => ControlWebSocketAccessService;
        assetDirectory?: string;
        basePath?: string;
        http?: Partial<ConstructorParameters<typeof HttpHost>[0]>;
        onConnectionDetached?: (connectionId: string) => void;
        sessions?: ControlWebSessionService;
    } = {},
) {
    const http = new HttpHost({
        auth: { enabled: false, provider: "none" },
        listenHost: "127.0.0.1",
        listenPort: 0,
        ...opts.http,
    });
    const sessions = opts.sessions ?? new ControlWebSessionService();
    const channels = new ControlTransportServer({
        listeners: [
            new ControlWebSocketListener({
                ...(opts.access ? { access: opts.access(sessions) } : {}),
                ...(opts.assetDirectory ? { assetDirectory: opts.assetDirectory } : {}),
                ...(opts.basePath ? { basePath: opts.basePath } : {}),
                http,
                sessions,
            }),
        ],
        ...(opts.onConnectionDetached ? { onConnectionDetached: opts.onConnectionDetached } : {}),
        routes: { hosts: createControlServerRouteHosts, onChange: () => () => undefined },
    });
    await channels.start();
    await http.start();
    t.after(() =>
        cleanupInOrder(
            () => channels.close(),
            () => http.stop(),
        ),
    );
    const origin = httpOrigin(http);
    const wsOrigin = origin.replace("http", "ws");
    return { channels, http, origin, sessions, wsOrigin };
}

export async function loginSessionCookie(
    url: string,
    headers?: Record<string, string>,
): Promise<{ cookie: string; setCookie: string }> {
    const res = await fetch(url, { ...(headers ? { headers } : {}), method: "POST" });
    assert.equal(res.status, 200);
    const setCookie = res.headers.get("set-cookie");
    assert.notEqual(setCookie, null);
    return { cookie: setCookie!.split(";", 1)[0]!, setCookie: setCookie! };
}

export interface TestRpcClient {
    close(): void;
    request<T = JsonValue>(
        host: string,
        port: string,
        method: string,
        payload?: JsonValue,
    ): Promise<T>;
}

export function createTestRpcClient(
    connectChannel: (signal?: AbortSignal) => Promise<Channel>,
): TestRpcClient {
    const endpoint = new Endpoint({ connectChannel });
    const rpcs = new Map<string, Rpc>();
    return {
        close() {
            for (const rpc of rpcs.values()) rpc.close();
            endpoint.close();
        },
        async request<T = JsonValue>(
            host: string,
            port: string,
            method: string,
            payload?: JsonValue,
        ) {
            const key = `${host}\u0000${port}`;
            let rpc = rpcs.get(key);
            if (!rpc) {
                rpc = new Rpc(await endpoint.connect(host, port));
                rpcs.set(key, rpc);
            }
            return (await rpc.request(method, payload)) as T;
        },
    };
}

export async function negotiatePeer(
    connection: TestRpcClient,
    clientKind: "cli" | "tui" | "web",
): Promise<void> {
    await connection.request("@control", "server", "hello", {
        clientKind,
        protocolRange: CONTROL_PROTOCOL_RANGE,
    });
}
