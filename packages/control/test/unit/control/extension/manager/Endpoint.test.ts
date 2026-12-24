import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";

import type {
    ControlPortContext,
    ExtensionRuntimeRecord,
    MessageStream,
} from "@portable-devshell/shared";

import { InstanceRegistry } from "../../../../../src/instance/Registry.ts";
import { ObjectRegistry } from "../../../../../src/object/Public.ts";
import { createExtensionControlObject } from "../../../../../src/extension/manager/Endpoint.ts";

import type { ExtensionControlPort } from "../../../../../src/extension/Api.ts";

function createPort(): ExtensionControlPort {
    return {
        async disable() {},
        async enable() {},
        async install() {
            return {
                activeGeneration: "g1",
                enabled: true,
                id: "x",
                retired: [],
                selectedGeneration: "g1",
                state: "active",
                version: "1.0.0",
            };
        },
        async list() {
            return [];
        },
        async reload() {},
        async remove(id, purge) {
            return { id, purged: purge, removed: true };
        },
    };
}

function streamRecorder() {
    const sent: unknown[] = [];
    let close!: () => void;
    let cancel!: () => void;
    const stream = {
        async send(message: unknown) {
            sent.push(message);
        },
        onClose(listener: () => void) {
            close = listener;
        },
        onCancel(listener: () => void) {
            cancel = listener;
        },
        async close() {
            close?.();
        },
    } as unknown as MessageStream;
    return { cancel: () => cancel(), close: () => close(), sent, stream };
}

function subscribe(
    spec: ReturnType<typeof createExtensionControlObject>,
    stream: MessageStream,
    fromRevision: number,
): void {
    const handler = spec.subscribe;
    assert.ok(handler);
    handler(stream, { id: "req", name: "subscribe", payload: { fromRevision } }, {} as never);
}

test("extension route snapshot delegates to its contextual atomic snapshot provider", async () => {
    const objectRegistry = new ObjectRegistry();
    const expected = {
        extensions: [],
        revision: 4,
        tuiPages: [],
        tuiSupported: true,
        webApplications: [],
        webPages: [],
        webSupported: true,
    };
    const context = { requestId: "snapshot-request" };
    let received: unknown;
    const spec = createExtensionControlObject(createPort(), {
        objectRegistry,
        async snapshot(value) {
            received = value;
            return expected;
        },
    });
    assert.deepEqual(
        await spec.handler(
            { definitionId: spec.definition.id, objectId: spec.objectId, path: "/extensions" },
            "snapshot",
            null,
            { portContext: context as never, signal: new AbortController().signal },
        ),
        expected,
    );
    assert.equal(received, context);
});

test("extension subscription serializes replay and live sends until the prior send resolves", async () => {
    const objectRegistry = new ObjectRegistry();
    objectRegistry.notify("extension", { extensionIds: ["first"] }, "/extensions");
    const sent: unknown[] = [];
    let releaseFirst!: () => void;
    let markFirstEntered!: () => void;
    let markSecondEntered!: () => void;
    const firstGate = new Promise<void>((resolve) => {
        releaseFirst = resolve;
    });
    const firstEntered = new Promise<void>((resolve) => {
        markFirstEntered = resolve;
    });
    const secondEntered = new Promise<void>((resolve) => {
        markSecondEntered = resolve;
    });
    let sendCount = 0;
    let close!: () => void;
    let cancel!: () => void;
    const stream = {
        async send(message: unknown) {
            sendCount += 1;
            sent.push(message);
            if (sendCount === 1) {
                markFirstEntered();
                await firstGate;
            }
            if (sendCount === 2) markSecondEntered();
        },
        onClose(listener: () => void) {
            close = listener;
        },
        onCancel(listener: () => void) {
            cancel = listener;
        },
        async close() {
            close?.();
        },
    } as unknown as MessageStream;
    subscribe(
        createExtensionControlObject(createPort(), {
            objectRegistry,
            async snapshot() {
                throw new Error("unused");
            },
        }),
        stream,
        1,
    );
    await firstEntered;
    objectRegistry.notify("extension", { extensionIds: ["second"] }, "/extensions");
    await Promise.resolve();
    assert.equal(sendCount, 1);
    releaseFirst();
    await secondEntered;
    assert.deepEqual(sent, [
        { name: "event", payload: { extensionIds: ["first"], revision: 1 }, seq: 1 },
        { name: "event", payload: { extensionIds: ["second"], revision: 2 }, seq: 2 },
    ]);
    close();
    objectRegistry.notify("extension", { extensionIds: ["third"] }, "/extensions");
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(sent.length, 2);
    assert.equal(typeof cancel, "function");
});

test("extension subscription reports replay gaps and cancel stops later events", async () => {
    const objectRegistry = new ObjectRegistry(":memory:", { historyLimit: 1 });
    objectRegistry.notify("extension", { extensionIds: ["old"] }, "/extensions");
    objectRegistry.notify("extension", { extensionIds: ["current"] }, "/extensions");
    const recorder = streamRecorder();
    subscribe(
        createExtensionControlObject(createPort(), {
            objectRegistry,
            async snapshot() {
                throw new Error("unused");
            },
        }),
        recorder.stream,
        1,
    );
    await new Promise<void>((resolve) => setImmediate(resolve));
    recorder.cancel();
    objectRegistry.notify("extension", { extensionIds: ["later"] }, "/extensions");
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(recorder.sent, [
        { name: "gap", payload: { latestSeq: 2, oldestAvailableSeq: 2, requestedFromSeq: 1 } },
    ]);
});

test("extension subscription detaches after send rejection", async () => {
    const objectRegistry = new ObjectRegistry();
    let sendCount = 0;
    let close!: () => void;
    let cancel!: () => void;
    const stream = {
        async send() {
            sendCount += 1;
            throw new Error("stream send failed");
        },
        onClose(listener: () => void) {
            close = listener;
        },
        onCancel(listener: () => void) {
            cancel = listener;
        },
        async close() {
            close?.();
        },
    } as unknown as MessageStream;
    subscribe(
        createExtensionControlObject(createPort(), {
            objectRegistry,
            async snapshot() {
                throw new Error("unused");
            },
        }),
        stream,
        1,
    );
    objectRegistry.notify("extension", { extensionIds: ["first"] }, "/extensions");
    await new Promise<void>((resolve) => setImmediate(resolve));
    objectRegistry.notify("extension", { extensionIds: ["second"] }, "/extensions");
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(sendCount, 1);
    assert.equal(typeof close, "function");
    assert.equal(typeof cancel, "function");
});

test("extension subscription rejects a negative fromRevision", () => {
    const objectRegistry = new ObjectRegistry();
    const recorder = streamRecorder();
    const module = createExtensionControlObject(createPort(), {
        objectRegistry,
        async snapshot() {
            throw new Error("unused");
        },
    });
    assert.throws(
        () => subscribe(module, recorder.stream, -1),
        /non-negative integer fromRevision/u,
    );
    assert.deepEqual(recorder.sent, []);
});

function context(peer: "cli" | "tui" | "web", subjectKind: string): ControlPortContext {
    return {
        connectionId: "conn-1",
        sourceHost: "conn-1",
        host: "@control",
        peer,
        requestId: "req-1",
        signal: new AbortController().signal,
        afterReply() {},
        subject: { id: "subject-1", kind: subjectKind },
    } as ControlPortContext;
}

function record(enabled = true): ExtensionRuntimeRecord {
    return {
        activeGeneration: enabled ? "g1" : undefined,
        enabled,
        id: "example",
        retired: [],
        selectedGeneration: "g1",
        state: enabled ? "active" : "disabled",
        version: "1.0.0",
    };
}

function port(events: string[] = []): ExtensionControlPort {
    let enabled = true;
    return {
        async disable(id) {
            events.push(`disable:${id}`);
            enabled = false;
        },
        async enable(id) {
            events.push(`enable:${id}`);
            enabled = true;
        },
        async install(sourcePath) {
            events.push(`install:${sourcePath}`);
            return record();
        },
        async list() {
            events.push("list");
            return [record(enabled)];
        },
        async reload(id) {
            events.push(`reload:${id}`);
        },
        async remove(id, purge) {
            events.push(`remove:${id}:${purge}`);
            return { id, purged: purge, removed: true };
        },
    };
}

function operation(spec: ReturnType<typeof createExtensionControlObject>, name: string) {
    if (!spec.definition.methods.some((candidate) => candidate.name === name))
        throw new Error(`extension.${name} operation is missing`);
    const handle = {
        definitionId: spec.definition.id,
        objectId: spec.objectId,
        path: "/extensions",
    };
    return {
        name,
        handle: async (
            incoming: { id: string; name: string; payload?: unknown },
            portContext: ControlPortContext,
        ) =>
            await spec.handler(handle, name, (incoming.payload ?? null) as never, {
                portContext,
                signal: portContext?.signal ?? new AbortController().signal,
            }),
    };
}

test("Extension routes expose management reads without command or generic RPC surfaces", async () => {
    const events: string[] = [];
    const module = createExtensionControlObject(port(events));

    for (const removed of [
        "command",
        "tuiPage",
        "tuiPages",
        "webApplications",
        "webPage",
        "webPages",
    ]) {
        assert.equal(
            module.definition.methods.some((candidate) => candidate.name === removed),
            false,
            `/extensions should not expose ${removed}`,
        );
    }
    assert.deepEqual(
        await operation(module, "list").handle(
            { id: "1", name: "list" },
            context("web", "web-session"),
        ),
        [record()],
    );
    assert.deepEqual(
        await operation(module, "get").handle(
            {
                id: "2",
                name: "get",
                payload: { extensionId: "example" },
            },
            context("web", "web-session"),
        ),
        record(),
    );
    assert.deepEqual(events, ["list", "list"]);
});

test("Extension lifecycle mutations enforce Owner parity across local-owner, bearer, oauth2, and web-session while local-path install stays local-owner only", async () => {
    const events: string[] = [];
    const module = createExtensionControlObject(port(events));
    const install = operation(module, "install");
    const reload = operation(module, "reload");
    const remove = operation(module, "remove");

    // Non-owner subjects are rejected on lifecycle mutations regardless of peer.
    await assert.rejects(
        async () =>
            await reload.handle(
                {
                    id: "1",
                    name: "reload",
                    payload: { extensionId: "example" },
                },
                context("cli", "remote-client"),
            ),
        /require Owner authority/iu,
    );
    await assert.rejects(
        async () =>
            await reload.handle(
                {
                    id: "1b",
                    name: "reload",
                    payload: { extensionId: "example" },
                },
                context("web", "remote-client"),
            ),
        /require Owner authority/iu,
    );
    // Local host filesystem path install stays strictly local-owner CLI/TUI.
    await assert.rejects(
        async () =>
            await install.handle(
                {
                    id: "2",
                    name: "install",
                    payload: { sourcePath: "/tmp/example.dsext" },
                },
                context("web", "web-session"),
            ),
        /local host paths is restricted to the local owner/iu,
    );
    await assert.rejects(
        async () =>
            await install.handle(
                {
                    id: "3",
                    name: "install",
                    payload: { sourcePath: "/tmp/example.dsext" },
                },
                context("cli", "bearer"),
            ),
        /local host paths is restricted to the local owner/iu,
    );
    // Remote Owners (bearer, oauth2, web-session) have full parity with local-owner for lifecycle mutations.
    assert.deepEqual(
        await reload.handle(
            { id: "4", name: "reload", payload: { extensionId: "example" } },
            context("cli", "local-owner"),
        ),
        record(),
    );
    assert.deepEqual(
        await reload.handle(
            { id: "4b", name: "reload", payload: { extensionId: "example" } },
            context("tui", "local-owner"),
        ),
        record(),
    );
    assert.deepEqual(
        await reload.handle(
            { id: "4c", name: "reload", payload: { extensionId: "example" } },
            context("cli", "bearer"),
        ),
        record(),
    );
    assert.deepEqual(
        await reload.handle(
            { id: "4d", name: "reload", payload: { extensionId: "example" } },
            context("tui", "oauth2"),
        ),
        record(),
    );
    assert.deepEqual(
        await reload.handle(
            { id: "4e", name: "reload", payload: { extensionId: "example" } },
            context("web", "web-session"),
        ),
        record(),
    );
    assert.deepEqual(
        await install.handle(
            {
                id: "5",
                name: "install",
                payload: { sourcePath: "/tmp/example.dsext" },
            },
            context("cli", "local-owner"),
        ),
        record(),
    );
    assert.deepEqual(
        await install.handle(
            {
                id: "5b",
                name: "install",
                payload: { sourcePath: "/tmp/example.dsext" },
            },
            context("tui", "local-owner"),
        ),
        record(),
    );
    assert.deepEqual(
        await remove.handle(
            {
                id: "6",
                name: "remove",
                payload: { extensionId: "example", purge: true },
            },
            context("web", "bearer"),
        ),
        { id: "example", purged: true, removed: true },
    );
    assert.deepEqual(events, [
        "reload:example",
        "list",
        "reload:example",
        "list",
        "reload:example",
        "list",
        "reload:example",
        "list",
        "reload:example",
        "list",
        "install:/tmp/example.dsext",
        "install:/tmp/example.dsext",
        "remove:example:true",
    ]);
});

test("Extension route parser rejects invalid management ids before dispatch", async () => {
    const events: string[] = [];
    const module = createExtensionControlObject(port(events));

    await assert.rejects(
        async () =>
            await operation(module, "get").handle(
                {
                    id: "1",
                    name: "get",
                    payload: { extensionId: "Bad_ID" },
                },
                context("cli", "local-owner"),
            ),
        /extensionId must match/iu,
    );
    assert.deepEqual(events, []);
});

test("Extension installFromCatalog enforces expectedExtensionId, surfaces runtime failures, and honors AbortSignal", async () => {
    const bundleBytes = Buffer.from("official-web-dsext", "utf8");
    const bundleDigest = createHash("sha256").update(bundleBytes).digest("hex");
    const runtimeBytes = Buffer.from("official-web-runtime", "utf8");
    const runtimeDigest = createHash("sha256").update(runtimeBytes).digest("hex");
    const runtimeAsset = "portable-devshell-web-runtime-linux-arm64.tar.gz";
    const instances = new InstanceRegistry([
        {
            config: { enabled: true, name: "pc", provider: "ssh" },
            supervision: { handshake: { platform: { os: "linux", arch: "aarch64" } } },
        } as never,
        { config: { enabled: true, name: "offline", provider: "ssh" }, supervision: {} } as never,
    ]);

    const fetchedUrls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
        init?.signal?.throwIfAborted();
        const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        fetchedUrls.push(url);
        if (url.endsWith("portable-devshell-web.dsext.sha256")) {
            return new Response(`${bundleDigest}  portable-devshell-web.dsext\n`, { status: 200 });
        }
        if (url.endsWith("portable-devshell-web.dsext")) {
            return new Response(new Uint8Array(bundleBytes), { status: 200 });
        }
        if (url.endsWith(`${runtimeAsset}.sha256`)) {
            return new Response(`${runtimeDigest}  ${runtimeAsset}\n`, { status: 200 });
        }
        if (url.endsWith(runtimeAsset)) {
            return new Response(new Uint8Array(runtimeBytes), { status: 200 });
        }
        return new Response("Not Found", { status: 404 });
    }) as typeof fetch;

    const installCalls: Array<{ expectedExtensionId?: string; sourcePath: string }> = [];
    const catalogPort: ExtensionControlPort = {
        async disable() {},
        async enable() {},
        async install(sourcePath, options) {
            installCalls.push({
                ...(options?.expectedExtensionId === undefined
                    ? {}
                    : { expectedExtensionId: options.expectedExtensionId }),
                sourcePath,
            });
            return {
                enabled: true,
                id: options?.expectedExtensionId ?? "web",
                retired: [],
                selectedGeneration: "gen-web",
                state: "installed",
                version: "0.1.0",
            };
        },
        async list() {
            return [{ ...record(), id: "web" }];
        },
        async reload() {},
        async remove(id, purge) {
            return { id, purged: purge, removed: true };
        },
    };

    // 1. Runtime install failure is surfaced (never swallowed) with re-runnable official retry hint.
    const module = createExtensionControlObject(catalogPort, {
        instances,
        cliCommands: {
            async command() {
                throw new Error("worker offline");
            },
            list: () => [],
        },
        fetchImpl,
        hostVersion: "1.4.0",
    });
    const installFromCatalog = operation(module, "installFromCatalog");
    const result = (await installFromCatalog.handle(
        {
            id: "1",
            name: "installFromCatalog",
            payload: { extensionId: "web", instance: "pc", version: "1.4.0" },
        },
        context("web", "bearer"),
    )) as unknown as {
        extension: ExtensionRuntimeRecord;
        runtimeInstall?: { hint?: string; reason?: string; status: string };
        version: string;
    };
    assert.equal(result.extension.id, "web");
    assert.equal(result.extension.state, "active");
    assert.equal(fetchedUrls.at(-1)?.split("/").pop(), runtimeAsset);
    assert.equal(installCalls.length, 1);
    assert.equal(installCalls[0]!.expectedExtensionId, "web");
    assert.equal(result.runtimeInstall?.status, "skipped");
    assert.equal(result.runtimeInstall?.reason, "worker offline");
    assert.match(
        result.runtimeInstall?.hint ?? "",
        /devshell extension install web --version 1\.4\.0 --instance pc/u,
    );
    assert.doesNotMatch(result.runtimeInstall?.hint ?? "", /\/tmp\//u);

    // 2. Aborting context.signal during checksum fetch stops immediately without downloading or installing.
    const abortController = new AbortController();
    const abortedUrls: string[] = [];
    const abortFetch = (async (input: string | URL | Request, init?: RequestInit) => {
        const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        abortedUrls.push(url);
        abortController.abort(new Error("client disconnected"));
        init?.signal?.throwIfAborted();
        return new Response("unreachable", { status: 200 });
    }) as typeof fetch;

    const abortModule = createExtensionControlObject(catalogPort, {
        fetchImpl: abortFetch,
        hostVersion: "1.4.0",
    });
    const abortCtx = {
        ...context("cli", "local-owner"),
        signal: abortController.signal,
    };
    await assert.rejects(
        async () =>
            await operation(abortModule, "installFromCatalog").handle(
                {
                    id: "2",
                    name: "installFromCatalog",
                    payload: { extensionId: "web" },
                },
                abortCtx,
            ),
        /client disconnected/u,
    );
    assert.equal(abortedUrls.length, 1);
    assert.match(abortedUrls[0]!, /\.sha256$/u);
    assert.equal(installCalls.length, 1, "aborted download must never invoke port.install");

    // 3. Mismatched extension id returned by port.install is rejected.
    const mismatchPort: ExtensionControlPort = {
        ...catalogPort,
        async install() {
            return {
                enabled: true,
                id: "browser",
                retired: [],
                state: "installed",
                version: "0.1.0",
            };
        },
    };
    const mismatchModule = createExtensionControlObject(mismatchPort, {
        fetchImpl,
        hostVersion: "1.4.0",
    });
    await assert.rejects(
        async () =>
            await operation(mismatchModule, "installFromCatalog").handle(
                {
                    id: "3",
                    name: "installFromCatalog",
                    payload: { extensionId: "web" },
                },
                context("cli", "local-owner"),
            ),
        /installed "browser" instead of expected official extension "web"/u,
    );

    fetchedUrls.length = 0;
    const offline = (await installFromCatalog.handle(
        {
            id: "4",
            name: "installFromCatalog",
            payload: { extensionId: "web", instance: "offline" },
        },
        context("cli", "local-owner"),
    )) as unknown as typeof result;
    assert.equal(offline.runtimeInstall?.status, "skipped");
    assert.match(offline.runtimeInstall?.reason ?? "", /Worker platform.*offline/u);
    assert.deepEqual(
        fetchedUrls.map((url) => url.split("/").pop()),
        ["portable-devshell-web.dsext.sha256", "portable-devshell-web.dsext"],
    );
});

test("/extensions lifecycle methods accept { id } and /config/network#update returns restartControlRequired", async () => {
    const { parseConfigBatchUpdateRequest } = await import("@portable-devshell/shared");
    const { createConfigSectionControlObjects } =
        await import("../../../../../src/config/Route.ts");
    const ops: string[] = [];
    const rec: ExtensionRuntimeRecord = {
        activeGeneration: "g1",
        enabled: true,
        id: "access",
        retired: [],
        selectedGeneration: "g1",
        state: "active",
        version: "1.0.0",
    };
    const spec = createExtensionControlObject({
        ...createPort(),
        async disable(id, opts) {
            ops.push(`disable:${id}:${opts?.cascade === true}`);
        },
        async enable(id) {
            ops.push(`enable:${id}`);
        },
        async list() {
            return [rec];
        },
        async reload(id) {
            ops.push(`reload:${id}`);
        },
        async remove(id, purge) {
            ops.push(`remove:${id}:${purge}`);
            return { id, purged: purge, removed: true };
        },
    });
    const h = { definitionId: spec.definition.id, objectId: spec.objectId, path: "/extensions" };
    const ctx = {
        portContext: { peer: "web", subject: { id: "s1", kind: "web-session" } } as never,
        signal: new AbortController().signal,
    };
    assert.equal(
        ((await spec.handler(h, "get", { id: "access" }, ctx)) as { id: string }).id,
        "access",
    );
    await spec.handler(h, "enable", { id: "access" }, ctx);
    await spec.handler(h, "disable", { cascade: true, id: "access" }, ctx);
    await spec.handler(h, "reload", { id: "access" }, ctx);
    await spec.handler(h, "remove", { id: "access", purge: true }, ctx);
    assert.deepEqual(ops, [
        "enable:access",
        "disable:access:true",
        "reload:access",
        "remove:access:true",
    ]);

    // /config/network#update preserves network fields and includes restartControlRequired
    const sections = createConfigSectionControlObjects({
        getConfigView: () => ({
            network: { listenPort: 17890, mode: "unified" },
            restartControlRequired: true,
        }),
        updateConfig: async () => ({}),
        updateCorePaths: async () => {},
        validateConfigDraft: () => ({}),
    });
    const netSpec = sections.find((s) => s.objectId === "/config/network")!;
    const netOut = (await netSpec.handler(
        {
            definitionId: netSpec.definition.id,
            objectId: netSpec.objectId,
            path: "/config/network",
        },
        "update",
        { mode: "unified" },
        ctx,
    )) as Record<string, unknown>;
    assert.equal(netOut.mode, "unified");
    assert.equal(netOut.restartControlRequired, true);

    // ConfigBatchUpdateRequestSchema accepts network
    const batch = parseConfigBatchUpdateRequest({ network: { mode: "unified" } });
    assert.equal(batch.network?.mode, "unified");
});
