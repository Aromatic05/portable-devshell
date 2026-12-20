import { createElement } from "react";
import { act, render, screen, waitFor } from "@testing-library/react";
import { WebDomainProvider } from "../../src/app/domain/Context.js";
import { Messages } from "../../src/view/page/activity/messages/Page.js";
import { afterEach, expect, it, vi } from "vitest";
import {
    CONTROL_PROTOCOL_VERSION,
    Endpoint,
    Rpc,
    Stream,
    type Channel,
    type MessageStream,
    MessageViewModel,
    applyMessagePreferencesPatch,
    createEmptyMessagePreferences,
    parseMessagePreferencesPatch,
} from "@portable-devshell/shared";

import { WebDomainSession } from "../../src/app/domain/Session.js";
import { WebStore } from "../../src/state/Store.js";
import { WebTestDomains } from "../support/DomainHarness.js";

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((yes, no) => {
        resolve = yes;
        reject = no;
    });
    return { promise, resolve, reject };
}
const flush = async () => {
    for (let i = 0; i < 50; i++) await Promise.resolve();
};
afterEach(() => vi.useRealTimers());

for (const operation of ["start", "stop", "restart", "approval"] as const) {
    it(`${operation} cannot send its first mutation when a preflight resumes after timeout`, async () => {
        vi.useFakeTimers();
        const domains = new WebTestDomains();
        const preflight = deferred<void>();
        const runtime = domains.domains.runtime("alpha");
        const approval = domains.domains.approval("alpha");
        const load = vi.fn(async (_signal?: AbortSignal) => await preflight.promise);
        runtime.load = load;
        approval.load = load;
        const start = vi.spyOn(runtime, "start");
        const stop = vi.spyOn(runtime, "stop");
        const decide = vi.spyOn(approval, "decide");
        const store = new WebStore(domains.domains, { operationTimeoutMs: 10 });
        try {
            const pending =
                operation === "approval"
                    ? store.decideTool("alpha", "id", "approve")
                    : store[operation]("alpha");
            await vi.advanceTimersByTimeAsync(11);
            expect(await pending).toBe(false);
            const signal = load.mock.calls[0]?.[0];
            expect(signal).toBeInstanceOf(AbortSignal);
            expect(signal?.aborted).toBe(true);
            preflight.resolve();
            await flush();
            expect(start).not.toHaveBeenCalled();
            expect(stop).not.toHaveBeenCalled();
            expect(decide).not.toHaveBeenCalled();
        } finally {
            store.close();
        }
    });
}

for (const outcome of ["success", "failure"] as const) {
    it(`batch disable stops new writes after reconnect even if the in-flight write ends in ${outcome}`, async () => {
        const domains = new WebTestDomains();
        const response = deferred<never>();
        const disable = vi
            .spyOn(domains.domains.context, "disable")
            .mockImplementation(async () => await response.promise);
        const store = new WebStore(domains.domains);
        try {
            const pending = store.disableContexts(["ctx-1", "ctx-2"]);
            await store.reconnect();
            expect(await pending).toBe(false);
            if (outcome === "failure") response.reject(new Error("old connection closed"));
            else response.resolve({} as never);
            await flush();
            expect(disable).toHaveBeenCalledTimes(1);
            expect(disable).toHaveBeenCalledWith("ctx-1", expect.any(AbortSignal));
        } finally {
            store.close();
        }
    });
}

it("timed-out creation preserves the unknown result and cannot start a later reverse enrollment write", async () => {
    vi.useFakeTimers();
    const domains = new WebTestDomains();
    const response = deferred<never>();
    vi.spyOn(domains.domains.instances, "create").mockImplementation(
        async () => await response.promise,
    );
    const enroll = vi.spyOn(domains.domains.reverse, "createCode");
    const store = new WebStore(domains.domains, { operationTimeoutMs: 10 });
    try {
        const pending = store.createInstance({ name: "alpha", provider: "reverse" });
        await vi.advanceTimersByTimeAsync(11);
        expect((await pending).succeeded).toBe(false);
        const failure = store.state.error;
        expect(failure).toMatch(/unknown|uncertain/i);
        response.resolve({ name: "alpha" } as never);
        await flush();
        expect(enroll).not.toHaveBeenCalled();
        expect(store.state.error).toBe(failure);
    } finally {
        store.close();
    }
});

it("a catalog with a new same-name incarnation releases every old domain owner and message cursor", async () => {
    vi.useFakeTimers();
    const { server, session } = peer();
    let replacement = false,
        closed = 0;
    const old = {
        id: "old",
        ctxId: "ctx",
        instance: "alpha",
        text: "old",
        status: "pending",
        kind: "comment",
        createdAt: "2026-01-01T00:00:00Z",
    };
    const transport = {
        listContextMessages: async () =>
            replacement ? { lastSeq: 0, messages: [] } : { lastSeq: 99, messages: [old] },
        listMessageEntries: async () =>
            replacement ? { lastSeq: 0, entries: [] } : { lastSeq: 99, entries: [old] },
        subscribe: async () => ({
            next: async () => await new Promise<never>(() => {}),
            close() {
                closed++;
            },
        }),
    };
    Object.assign(session, {
        messages: new MessageViewModel({ transport: transport as never }),
    });
    let catalogStream!: MessageStream;
    const catalog = bindObject(
        server,
        ({ method, path }) =>
            path === "/instances" && method === "snapshot"
                ? {
                      revision: replacement ? 2 : 0,
                      instances: [{ name: "alpha", incarnation: replacement ? "new" : "old" }],
                  }
                : {},
        (stream) => {
            catalogStream = stream;
        },
    );
    const runtime = session.runtime("alpha"),
        approval = session.approval("alpha");
    const runtimeClose = vi.spyOn(runtime, "close"),
        approvalClose = vi.spyOn(approval, "close");
    const goalRelease = vi.spyOn(session.goals, "release"),
        toolRelease = vi.spyOn(session.toolCalls, "release");
    try {
        await session.instances.list();
        await flush();
        await session.messages.load(["alpha"]);
        expect(session.messages.state.instances.alpha?.lastSeq).toBe(99);
        // Delete and recreate fit within the real catalog model's 100ms coalescing window.
        await catalogStream.send({ name: "event", payload: { revision: 1, kind: "registry" } });
        replacement = true;
        await catalogStream.send({ name: "event", payload: { revision: 2, kind: "registry" } });
        await vi.advanceTimersByTimeAsync(100);
        await flush();
        expect(runtimeClose).toHaveBeenCalledOnce();
        expect(approvalClose).toHaveBeenCalledOnce();
        expect(goalRelease).toHaveBeenCalledWith("alpha");
        expect(toolRelease).toHaveBeenCalledWith("alpha");
        expect(closed).toBe(1);
        expect(session.messages.state.instances.alpha).toBeUndefined();
        expect(session.runtime("alpha")).not.toBe(runtime);
        await session.messages.load(["alpha"]);
        expect(session.messages.state.instances.alpha?.messages).toEqual([]);
        expect(session.messages.state.instances.alpha?.entries).toEqual([]);
        expect(session.messages.state.instances.alpha?.lastSeq).toBe(0);
    } finally {
        session.close();
        catalog.close();
        server.close();
    }
});

function peer() {
    let connects = 0;
    const server = new Endpoint({ host: "control" });
    new Rpc(server.bind("server", "@control"), {
        hello: () => ({
            protocolVersion: CONTROL_PROTOCOL_VERSION,
            capabilities: ["request", "stream"],
        }),
        status: () => ({ instanceCount: 1, ok: true }),
    });
    const session = new WebDomainSession({
        connectChannel: async () => {
            connects++;
            const left = new MemoryChannel(),
                right = new MemoryChannel();
            left.connect(right);
            right.connect(left);
            void server.accept(right);
            return left;
        },
        mcpPollIntervalMs: 0,
        overviewRefreshIntervalMs: 0,
    });
    return { server, session, connects: () => connects };
}

function bindObject(
    server: Endpoint,
    invoke: (payload: { method: string; path: string; input?: unknown }) => unknown,
    onStream?: (stream: MessageStream, payload?: { path?: string }) => void,
) {
    const rpc = new Rpc(server.bind("object", "@control"), {
        invoke: (p) => invoke(p as { method: string; path: string }),
    });
    const streams = new Stream(server.bind("object", "@control"));
    streams.onOpen((stream, _name, message) =>
        onStream?.(stream, message as { path?: string } | undefined),
    );
    return {
        close() {
            streams.close();
            rpc.close();
        },
    };
}

it("offline bootstrap then repeated reconnect establishes one Context and Artifact stream and consumes later events", async () => {
    vi.useFakeTimers();
    const { server, session } = peer();
    let revision = 7,
        seq = 8;
    const contextStreams: MessageStream[] = [],
        artifactStreams: MessageStream[] = [];
    const object = bindObject(
        server,
        ({ method, path }) =>
            path === "/contexts" && method === "snapshot"
                ? { revision, contexts: [] }
                : path === "/extensions/artifact" && method === "snapshot"
                  ? { lastSeq: seq, shares: [], transfers: [] }
                  : {},
        (stream, payload) => {
            if (payload?.path === "/extensions/artifact/events") artifactStreams.push(stream);
            else if (payload?.path === "/contexts") contextStreams.push(stream);
        },
    );
    Object.assign(session.server, {
        connect: async () => {
            throw new Error("offline");
        },
        reconnect: async () => {},
    });
    Object.assign(session.config, { refresh: async () => {} });
    Object.assign(session.instances, { refresh: async () => {} });
    Object.assign(session.extension, { refreshCatalogs: async () => {} });
    Object.assign(session.overview, { refresh: async () => {} });
    Object.assign(session.mcp, { refresh: async () => {} });
    Object.assign(session.messagePreferences, { refresh: async () => {} });
    try {
        await expect(session.load()).rejects.toThrow("offline");
        await session.reconnect();
        await session.reconnect();
        await flush();
        expect(contextStreams).toHaveLength(1);
        expect(artifactStreams).toHaveLength(1);
        revision = 8;
        seq = 9;
        await contextStreams[0]!.send({ name: "event", payload: { revision, ctxIds: ["ctx"] } });
        await artifactStreams[0]!.send({
            name: "event",
            payload: { seq, instance: "alpha", at: "2026-01-01", type: "artifact.shareRevoked" },
        });
        await vi.advanceTimersByTimeAsync(100);
        await flush();
        expect(session.context.state.revision).toBe(8);
        expect(session.artifact.state.lastSeq).toBe(9);
    } finally {
        session.close();
        object.close();
        server.close();
    }
});

it("Artifact mutation completing across Session.close never reopens the real Endpoint", async () => {
    const { server, session, connects } = peer();
    let reads = 0;
    const objectService = new Rpc(server.bind("object", "@control"), {
        invoke: (raw: unknown) => {
            const payload = raw as { method?: string; path?: string } | undefined;
            if (payload?.path === "/extensions/artifact" && payload?.method === "snapshot") {
                reads++;
                return { lastSeq: 7, shares: [], transfers: [] };
            }
            if (payload?.path === "/extensions/artifact" && payload?.method === "revoke") {
                return { revoked: true, shareId: "share" };
            }
            return { instanceCount: 1, ok: true };
        },
    });
    try {
        await session.artifact.refresh();
        const revoke = session.artifactTransport.revokeShare;
        vi.spyOn(session.artifactTransport, "revokeShare").mockImplementation(async (id) => {
            const result = await revoke(id);
            session.close();
            return result;
        });
        await session.artifact.revokeShare("share");
        expect(connects()).toBe(1);
        expect(reads).toBe(1);
        expect(session.artifact.state.lastSeq).toBe(0);
    } finally {
        session.close();
        objectService.close();
        server.close();
    }
});

class MemoryChannel implements Channel {
    closed = false;
    readonly #data = new Set<(data: Uint8Array) => void>();
    readonly #close = new Set<(error?: Error) => void>();
    #peer?: MemoryChannel;
    connect(peer: MemoryChannel) {
        this.#peer = peer;
    }
    async write(data: Uint8Array) {
        if (this.closed || !this.#peer || this.#peer.closed) throw new Error("closed");
        const peer = this.#peer,
            copy = Uint8Array.from(data);
        queueMicrotask(() => {
            for (const listener of peer.#data) listener(copy);
        });
    }
    onData(listener: (data: Uint8Array) => void) {
        this.#data.add(listener);
        return () => this.#data.delete(listener);
    }
    onClose(listener: (error?: Error) => void) {
        this.#close.add(listener);
        return () => this.#close.delete(listener);
    }
    close(error?: Error) {
        if (this.closed) return;
        this.closed = true;
        for (const listener of this.#close) listener(error);
        this.#peer?.close(error);
    }
}

for (const operation of ["start", "stop", "restart", "approval"] as const) {
    it(`${operation} rejects a preflight belonging to a replaced incarnation over real RPC`, async () => {
        const { server, session } = peer();
        let replacement = false;
        const entered = deferred<void>(),
            response = deferred<unknown>();
        const writes: string[] = [];
        const catalog = bindObject(server, ({ method, path }) =>
            path === "/instances" && method === "snapshot"
                ? {
                      revision: replacement ? 2 : 1,
                      instances: [{ name: "alpha", incarnation: replacement ? "new" : "old" }],
                  }
                : {},
        );
        const process = new Rpc(server.bind("process", "alpha"), {
            refresh: async () => {
                entered.resolve();
                return await response.promise;
            },
            stop: () => {
                writes.push("stop");
                return processSnapshot;
            },
        });
        const processStreams = new Stream(server.bind("process", "alpha"));
        processStreams.onOpen((stream, request) => {
            writes.push(request);
            void stream.close(processSnapshot);
        });
        const approvals = new Rpc(server.bind("approval", "alpha"), {
            snapshot: async () => {
                entered.resolve();
                return await response.promise;
            },
            decide: () => {
                writes.push("decide");
                return {};
            },
        });
        const store = new WebStore(session);
        try {
            await session.instances.list();
            const pending =
                operation === "approval"
                    ? store.decideTool("alpha", "id", "approve")
                    : store[operation]("alpha");
            await entered.promise;
            replacement = true;
            await session.instances.refresh();
            response.resolve(
                operation === "approval"
                    ? { lastSeq: 0, approvals: [] }
                    : { lastSeq: 0, snapshot: processSnapshot },
            );
            expect(await pending).toBe(false);
            expect(writes).toEqual([]);
            expect(store.state.error).toMatch(/replaced/);
        } finally {
            store.close();
            processStreams.close();
            process.close();
            approvals.close();
            catalog.close();
            server.close();
        }
    });
}

const processSnapshot = {
    name: "alpha",
    lastSeq: 0,
    status: "stopped",
    ready: false,
    daemonState: "stopped",
    connectionState: "disconnected",
};

it("restart does not send start after an already sent stop crosses replacement", async () => {
    const { server, session } = peer();
    let replacement = false,
        stops = 0,
        starts = 0;
    const entered = deferred<void>(),
        stopped = deferred<unknown>();
    const catalog = bindObject(server, ({ method, path }) =>
        path === "/instances" && method === "snapshot"
            ? {
                  revision: replacement ? 2 : 1,
                  instances: [{ name: "alpha", incarnation: replacement ? "new" : "old" }],
              }
            : {},
    );
    const process = new Rpc(server.bind("process", "alpha"), {
        refresh: () => ({ lastSeq: 0, snapshot: processSnapshot }),
        stop: async () => {
            stops++;
            entered.resolve();
            return await stopped.promise;
        },
    });
    const streams = new Stream(server.bind("process", "alpha"));
    streams.onOpen((stream, request) => {
        if (request === "start") {
            starts++;
            void stream.close(processSnapshot);
        }
    });
    const store = new WebStore(session);
    try {
        await session.instances.list();
        const pending = store.restart("alpha");
        await entered.promise;
        replacement = true;
        await session.instances.refresh();
        stopped.resolve(processSnapshot);
        expect(await pending).toBe(false);
        expect(stops).toBe(1);
        expect(starts).toBe(0);
    } finally {
        store.close();
        streams.close();
        process.close();
        catalog.close();
        server.close();
    }
});

it("mounted Messages restores both views with one new stream after replacement", async () => {
    const { server, session } = peer();
    let replacement = false;
    const opened: boolean[] = [],
        closed: boolean[] = [];
    let preferences = createEmptyMessagePreferences();
    const catalog = bindObject(
        server,
        ({ method, path, input }) => {
            if (path === "/instances" && method === "snapshot")
                return {
                    revision: replacement ? 2 : 1,
                    instances: [{ name: "alpha", incarnation: replacement ? "new" : "old" }],
                };
            if (path === "/contexts") return { revision: 0, contexts: [] };
            if (path !== "/extensions/comment/message") return {};
            if (method === "preferences") return preferences;
            if (method === "updatePreferences") {
                preferences = applyMessagePreferencesPatch(
                    preferences,
                    parseMessagePreferencesPatch(input),
                );
                return preferences;
            }
            if (method === "listContextMessages") return { lastSeq: 1, messages: [] };
            return {
                lastSeq: 1,
                entries: [
                    {
                        id: replacement ? "new" : "old",
                        ctxId: "ctx",
                        kind: "report",
                        text: replacement ? "NEW REPORT" : "OLD REPORT",
                        createdAt: "2026-11-02T00:00:00Z",
                    },
                ],
            };
        },
        (stream, payload) => {
            if (payload?.path !== "/extensions/comment/message") return;
            const incarnation = replacement;
            opened.push(incarnation);
            stream.onClose(() => closed.push(incarnation));
        },
    );
    vi.spyOn(session.server, "state", "get").mockReturnValue({
        ...session.server.state,
        status: "online",
    });
    const store = new WebStore(session);
    await session.instances.list();
    const view = render(
        createElement(WebDomainProvider, {
            domains: session,
            children: createElement(Messages, {
                store,
                navigate: vi.fn(),
                route: { page: "messages", view: "thread", instance: "alpha", ctxId: "ctx" },
            }),
        }),
    );
    try {
        await screen.findByText("OLD REPORT");
        await waitFor(() => expect(opened).toEqual([false]));
        await act(async () => {
            replacement = true;
            await session.instances.refresh();
        });
        await screen.findByText("NEW REPORT");
        await waitFor(() => expect(opened).toEqual([false, true]));
        await waitFor(() => expect(closed).toEqual([false]));
        expect(session.messages.state.context?.entries[0]?.text).toBe("NEW REPORT");
        expect(session.messages.state.instances.alpha?.entries[0]?.text).toBe("NEW REPORT");
        expect(session.messages.state.instances.alpha).toBeDefined();
        expect(screen.queryByText("OLD REPORT")).toBeNull();
        await act(async () => {
            await session.instances.refresh();
        });
        expect(opened).toEqual([false, true]);
    } finally {
        view.unmount();
        store.close();
        vi.restoreAllMocks();
        catalog.close();
        server.close();
    }
});

it("replacing another instance does not invalidate alpha's pending operation", async () => {
    const { server, session } = peer();
    let replacement = false,
        stops = 0;
    const entered = deferred<void>(),
        response = deferred<unknown>();
    const catalog = bindObject(server, ({ method, path }) =>
        path === "/instances" && method === "snapshot"
            ? {
                  revision: replacement ? 2 : 1,
                  instances: [
                      { name: "alpha", incarnation: "same" },
                      { name: "beta", incarnation: replacement ? "new" : "old" },
                  ],
              }
            : { instanceCount: 2, ok: true },
    );
    const process = new Rpc(server.bind("process", "alpha"), {
        refresh: async () => {
            entered.resolve();
            return await response.promise;
        },
        stop: () => {
            stops++;
            return processSnapshot;
        },
    });
    const streams = new Stream(server.bind("process", "alpha"));
    streams.onOpen(() => {});
    const store = new WebStore(session);
    try {
        await session.instances.list();
        const pending = store.stop("alpha");
        await entered.promise;
        replacement = true;
        await session.instances.refresh();
        response.resolve({ lastSeq: 0, snapshot: processSnapshot });
        expect(await pending).toBe(true);
        expect(stops).toBe(1);
    } finally {
        store.close();
        streams.close();
        process.close();
        catalog.close();
        server.close();
    }
});
