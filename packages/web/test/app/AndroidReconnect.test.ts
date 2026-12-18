import { PassThrough } from "node:stream";
import { setImmediate as tick } from "node:timers/promises";
import { renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CONTROL_PROTOCOL_VERSION, StreamChannel, routeModule } from "@portable-devshell/shared";
import { ControlTransportServer } from "../../../control/src/server/transport/endpoint/Server.js";
import type { ControlAcceptedChannel } from "../../../control/src/server/transport/channel/Listener.js";
import { useAndroidBridgeController } from "../../src/app/android/Bridge.js";
import { createWebDomainSession } from "../../src/app/transport/Client.js";

const saved = {
    terminalId: "saved",
    instance: "alpha",
    state: "running",
    generation: 3,
    version: 1,
    latestSeq: 0,
    cols: 80,
    rows: 24,
    createdAt: "2026-12-01T00:00:00Z",
};
const negotiated = {
    protocolVersion: CONTROL_PROTOCOL_VERSION,
    capabilities: ["request", "stream"],
};

afterEach(() => {
    delete window.__devshellAndroid;
});

async function fixture() {
    const hello = vi.fn(async () => negotiated);
    const list = vi.fn(async () => [saved]);
    const open = vi.fn(() => ({ ...saved, terminalId: "new" }));
    const attached: unknown[] = [];
    let accept!: (connection: ControlAcceptedChannel) => void;
    const control = new ControlTransportServer({
        listeners: [
            {
                async start(callback) {
                    accept = callback;
                },
                async close() {},
            },
        ],
        routes: {
            hosts: () => [
                {
                    host: "@control",
                    ports: [
                        routeModule("server", {
                            hello,
                        }),
                        routeModule("object", {
                            invoke: () => ({ ok: true, instanceCount: 1 }),
                        }),
                    ],
                },
                {
                    host: "alpha",
                    ports: [
                        routeModule(
                            "terminal",
                            { list, open },
                            {
                                async attach(stream, request) {
                                    attached.push(request.payload);
                                    const { terminalId } = request.payload as {
                                        terminalId: string;
                                    };
                                    await stream.send({
                                        name: "seed",
                                        payload: { session: { ...saved, terminalId } },
                                    });
                                },
                            },
                        ),
                    ],
                },
            ],
            onChange: () => () => {},
        },
    });
    await control.start();
    let client!: StreamChannel;
    let peer!: StreamChannel;
    const domains = createWebDomainSession(async () => {
        const up = new PassThrough(),
            down = new PassThrough();
        client = new StreamChannel(down, up);
        peer = new StreamChannel(up, down);
        accept({
            channel: peer,
            admission: { allowedPeers: ["web"], subject: { id: "phone", kind: "web" } },
        });
        return client;
    });
    const states = new Map<string, unknown>();
    window.__devshellAndroid = {
        onTerminalState: (id, json) => states.set(id, JSON.parse(json)),
    };
    const hook = renderHook(() =>
        useAndroidBridgeController({
            domains,
            serverStatus: domains.server.state.status,
            onLogout: vi.fn(),
            onReconnect: vi.fn(),
        }),
    );
    const connect = (tab: string, id?: string) =>
        window.__devshellWebBridge!.openTerminal(tab, "alpha", "/", 80, 24, id);
    const disconnect = () => {
        client.close();
        peer.close();
    };
    await domains.server.connect();
    disconnect();
    await tick();
    expect(domains.server.state.status).toBe("offline");
    return {
        hello,
        list,
        open,
        attached,
        states,
        connect,
        domains,
        async close() {
            hook.unmount();
            domains.close();
            disconnect();
            await control.close();
        },
    };
}

it("holds new and restored Android tabs behind one hello on a replacement link", async () => {
    const f = await fixture();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    f.hello.mockImplementationOnce(async () => {
        await gate;
        return negotiated;
    });
    try {
        f.connect("first");
        f.connect("second", saved.terminalId);
        const stream = f.domains
            .terminalTransport("alpha")
            .attach({ terminalId: "saved", generation: 3, fromSeq: 0 });
        await tick();
        expect(f.hello).toHaveBeenCalledTimes(2);
        expect(f.states.size).toBe(0);
        expect(f.open).not.toHaveBeenCalled();
        expect(f.list).not.toHaveBeenCalled();
        expect(f.attached).toEqual([]);
        release();
        const attachment = await stream;
        expect((await attachment.next()).kind).toBe("seed");
        attachment.close();
        await vi.waitFor(() => expect(f.states.size).toBe(2));
        expect(f.states.get("first")).toEqual({ status: "connected", terminalId: "new" });
        expect(f.states.get("second")).toEqual({ status: "connected", terminalId: "saved" });
        expect(f.list).toHaveBeenCalledOnce();
        expect(f.open).toHaveBeenCalledOnce();
        expect(f.attached).toContainEqual({
            terminalId: "saved",
            generation: 3,
            fromSeq: 0,
            takeover: true,
        });
        expect(f.hello).toHaveBeenCalledTimes(2);
        expect(f.domains.server.state.status).toBe("online");
    } finally {
        release();
        await f.close();
    }
});

it("rejects a bad handshake before opening a terminal and negotiates a fresh link on retry", async () => {
    const f = await fixture();
    try {
        f.hello.mockResolvedValueOnce({ ...negotiated, protocolVersion: "99.0.0" });
        f.connect("tab");
        await vi.waitFor(() =>
            expect(f.states.get("tab")).toMatchObject({
                status: "error",
                error: "Incompatible control protocol version: 99.0.0.",
            }),
        );
        expect(f.domains.server.state.status).toBe("offline");
        expect(f.open).not.toHaveBeenCalled();
        f.connect("retry");
        await vi.waitFor(() =>
            expect(f.states.get("retry")).toEqual({ status: "connected", terminalId: "new" }),
        );
        expect(f.hello).toHaveBeenCalledTimes(3);
    } finally {
        await f.close();
    }
});

it("never spawns a replacement PTY when listing fails or the saved session has exited", async () => {
    const f = await fixture();
    try {
        await f.domains.server.connect();
        f.list.mockRejectedValueOnce(new Error("catalog unavailable")).mockResolvedValueOnce([]);
        f.connect("failed", saved.terminalId);
        await vi.waitFor(() =>
            expect(f.states.get("failed")).toEqual({
                status: "error",
                terminalId: "saved",
                error: "catalog unavailable",
            }),
        );
        f.connect("gone", saved.terminalId);
        await vi.waitFor(() =>
            expect(f.states.get("gone")).toEqual({
                status: "error",
                terminalId: "saved",
                error: "Selected terminal session is no longer running.",
            }),
        );
        expect(f.open).not.toHaveBeenCalled();
        expect(f.attached).toEqual([]);
    } finally {
        await f.close();
    }
});
