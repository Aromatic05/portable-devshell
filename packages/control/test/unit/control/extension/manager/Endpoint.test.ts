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
import { deferred } from "../../../../support/Async.ts";

const record = (enabled = true, id = "example"): ExtensionRuntimeRecord => ({
    activeGeneration: enabled ? "g1" : undefined,
    enabled,
    id,
    retired: [],
    selectedGeneration: "g1",
    state: enabled ? "active" : "disabled",
    version: "1.0.0",
});

function createPort(events?: string[], id = "example"): ExtensionControlPort {
    let enabled = true;
    return {
        async disable(target) {
            events?.push(`disable:${target}`);
            enabled = false;
        },
        async enable(target) {
            events?.push(`enable:${target}`);
            enabled = true;
        },
        async install(sourcePath) {
            events?.push(`install:${sourcePath}`);
            return record(true, id);
        },
        async list() {
            events?.push("list");
            return events ? [record(enabled, id)] : [];
        },
        async reload(target) {
            events?.push(`reload:${target}`);
        },
        async remove(target, purge) {
            events?.push(`remove:${target}:${purge}`);
            return { id: target, purged: purge, removed: true };
        },
    };
}

function streamRecorder(onSend?: (message: unknown) => Promise<void> | void) {
    const sent: unknown[] = [];
    let close!: () => void, cancel!: () => void;
    const stream = {
        close: async () => {
            close?.();
        },
        onCancel(listener: () => void) {
            cancel = listener;
        },
        onClose(listener: () => void) {
            close = listener;
        },
        async send(message: unknown) {
            sent.push(message);
            await onSend?.(message);
        },
    } as unknown as MessageStream;
    return {
        cancel: () => cancel(),
        close: () => close(),
        hasCancel: () => typeof cancel === "function",
        hasClose: () => typeof close === "function",
        sent,
        stream,
    };
}

function subscribe(
    spec: ReturnType<typeof createExtensionControlObject>,
    stream: MessageStream,
    fromRevision: number,
): void {
    assert.ok(spec.subscribe);
    spec.subscribe(
        stream,
        { id: "req", name: "subscribe", payload: { fromRevision } },
        {} as never,
    );
}

const subSpec = (objectRegistry: ObjectRegistry) =>
    createExtensionControlObject(createPort(), {
        objectRegistry,
        snapshot: async () => {
            throw new Error("unused");
        },
    });

const context = (
    peer: "cli" | "tui" | "web",
    subjectKind: string,
    signal = new AbortController().signal,
): ControlPortContext =>
    ({
        afterReply() {},
        connectionId: "conn-1",
        host: "@control",
        peer,
        requestId: "req-1",
        signal,
        sourceHost: "conn-1",
        subject: { id: "subject-1", kind: subjectKind },
    }) as ControlPortContext;

async function callOp(
    spec: ReturnType<typeof createExtensionControlObject>,
    name: string,
    payload: unknown,
    portContext: ControlPortContext,
) {
    if (!spec.definition.methods.some((c) => c.name === name))
        throw new Error(`extension.${name} operation is missing`);
    return await spec.handler(
        { definitionId: spec.definition.id, objectId: spec.objectId, path: "/extensions" },
        name,
        (payload ?? null) as never,
        { portContext, signal: portContext.signal ?? new AbortController().signal },
    );
}

test("extension route snapshot delegates to its contextual atomic snapshot provider", async () => {
    const expected = {
        extensions: [],
        revision: 4,
        tuiPages: [],
        tuiSupported: true,
        webApplications: [],
        webPages: [],
        webSupported: true,
    };
    const ctx = { requestId: "snapshot-request" };
    let received: unknown;
    const spec = createExtensionControlObject(createPort(), {
        objectRegistry: new ObjectRegistry(),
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
            { portContext: ctx as never, signal: new AbortController().signal },
        ),
        expected,
    );
    assert.equal(received, ctx);
});

test("extension subscription serializes replay and live sends until the prior send resolves", async () => {
    const objectRegistry = new ObjectRegistry();
    objectRegistry.notify("extension", { extensionIds: ["first"] }, "/extensions");
    const firstGate = deferred(),
        firstEntered = deferred(),
        secondEntered = deferred();
    let sendCount = 0;
    const rec = streamRecorder(async () => {
        sendCount += 1;
        if (sendCount === 1) {
            firstEntered.resolve();
            await firstGate.promise;
        }
        if (sendCount === 2) secondEntered.resolve();
    });
    subscribe(subSpec(objectRegistry), rec.stream, 1);
    await firstEntered.promise;
    objectRegistry.notify("extension", { extensionIds: ["second"] }, "/extensions");
    await Promise.resolve();
    assert.equal(sendCount, 1);
    firstGate.resolve();
    await secondEntered.promise;
    assert.deepEqual(rec.sent, [
        { name: "event", payload: { extensionIds: ["first"], revision: 1 }, seq: 1 },
        { name: "event", payload: { extensionIds: ["second"], revision: 2 }, seq: 2 },
    ]);
    rec.close();
    objectRegistry.notify("extension", { extensionIds: ["third"] }, "/extensions");
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(rec.sent.length, 2);
    assert.equal(rec.hasCancel(), true);
});

test("extension subscription reports replay gaps and cancel stops later events", async () => {
    const objectRegistry = new ObjectRegistry(":memory:", { historyLimit: 1 });
    objectRegistry.notify("extension", { extensionIds: ["old"] }, "/extensions");
    objectRegistry.notify("extension", { extensionIds: ["current"] }, "/extensions");
    const rec = streamRecorder();
    subscribe(subSpec(objectRegistry), rec.stream, 1);
    await new Promise<void>((r) => setImmediate(r));
    rec.cancel();
    objectRegistry.notify("extension", { extensionIds: ["later"] }, "/extensions");
    await new Promise<void>((r) => setImmediate(r));
    assert.deepEqual(rec.sent, [
        { name: "gap", payload: { latestSeq: 2, oldestAvailableSeq: 2, requestedFromSeq: 1 } },
    ]);
});

test("extension subscription detaches after send rejection", async () => {
    const objectRegistry = new ObjectRegistry();
    let sendCount = 0;
    const rec = streamRecorder(async () => {
        sendCount += 1;
        throw new Error("stream send failed");
    });
    subscribe(subSpec(objectRegistry), rec.stream, 1);
    objectRegistry.notify("extension", { extensionIds: ["first"] }, "/extensions");
    await new Promise<void>((r) => setImmediate(r));
    objectRegistry.notify("extension", { extensionIds: ["second"] }, "/extensions");
    await new Promise<void>((r) => setImmediate(r));
    assert.deepEqual([sendCount, rec.hasClose(), rec.hasCancel()], [1, true, true]);
});

test("extension subscription rejects a negative fromRevision", () => {
    const rec = streamRecorder();
    assert.throws(
        () => subscribe(subSpec(new ObjectRegistry()), rec.stream, -1),
        /non-negative integer fromRevision/u,
    );
    assert.deepEqual(rec.sent, []);
});

test("Extension routes expose management reads without command or generic RPC surfaces", async () => {
    const events: string[] = [];
    const mod = createExtensionControlObject(createPort(events));
    for (const removed of [
        "command",
        "tuiPage",
        "tuiPages",
        "webApplications",
        "webPage",
        "webPages",
    ]) {
        assert.equal(
            mod.definition.methods.some((c) => c.name === removed),
            false,
            `/extensions should not expose ${removed}`,
        );
    }
    assert.deepEqual(await callOp(mod, "list", undefined, context("web", "web-session")), [
        record(),
    ]);
    assert.deepEqual(
        await callOp(mod, "get", { extensionId: "example" }, context("web", "web-session")),
        record(),
    );
    assert.deepEqual(events, ["list", "list"]);
});

test("Extension lifecycle mutations enforce Owner parity across local-owner, bearer, oauth2, and web-session while local-path install stays local-owner only", async () => {
    const events: string[] = [];
    const mod = createExtensionControlObject(createPort(events));

    for (const peer of ["cli", "web"] as const) {
        await assert.rejects(
            () => callOp(mod, "reload", { extensionId: "example" }, context(peer, "remote-client")),
            /require Owner authority/iu,
        );
    }
    for (const [peer, kind] of [
        ["web", "web-session"],
        ["cli", "bearer"],
    ] as const) {
        await assert.rejects(
            () => callOp(mod, "install", { sourcePath: "/tmp/example.dsext" }, context(peer, kind)),
            /local host paths is restricted to the local owner/iu,
        );
    }
    for (const [peer, kind] of [
        ["cli", "local-owner"],
        ["tui", "local-owner"],
        ["cli", "bearer"],
        ["tui", "oauth2"],
        ["web", "web-session"],
    ] as const) {
        assert.deepEqual(
            await callOp(mod, "reload", { extensionId: "example" }, context(peer, kind)),
            record(),
        );
    }
    for (const peer of ["cli", "tui"] as const) {
        assert.deepEqual(
            await callOp(
                mod,
                "install",
                { sourcePath: "/tmp/example.dsext" },
                context(peer, "local-owner"),
            ),
            record(),
        );
    }
    assert.deepEqual(
        await callOp(
            mod,
            "remove",
            { extensionId: "example", purge: true },
            context("web", "bearer"),
        ),
        { id: "example", purged: true, removed: true },
    );
    assert.deepEqual(events, [
        ...Array.from({ length: 5 }, () => ["reload:example", "list"]).flat(),
        "install:/tmp/example.dsext",
        "install:/tmp/example.dsext",
        "remove:example:true",
    ]);
});

test("Extension route parser rejects invalid management ids before dispatch", async () => {
    const events: string[] = [];
    const mod = createExtensionControlObject(createPort(events));
    await assert.rejects(
        () => callOp(mod, "get", { extensionId: "Bad_ID" }, context("cli", "local-owner")),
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
            supervision: { handshake: { platform: { arch: "aarch64", os: "linux" } } },
        } as never,
        { config: { enabled: true, name: "offline", provider: "ssh" }, supervision: {} } as never,
    ]);

    const fetchedUrls: string[] = [];
    const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
        init?.signal?.throwIfAborted();
        const url =
            typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
        fetchedUrls.push(url);
        if (url.endsWith("portable-devshell-web.dsext.sha256"))
            return new Response(`${bundleDigest}  portable-devshell-web.dsext\n`, { status: 200 });
        if (url.endsWith("portable-devshell-web.dsext"))
            return new Response(new Uint8Array(bundleBytes), { status: 200 });
        if (url.endsWith(`${runtimeAsset}.sha256`))
            return new Response(`${runtimeDigest}  ${runtimeAsset}\n`, { status: 200 });
        if (url.endsWith(runtimeAsset))
            return new Response(new Uint8Array(runtimeBytes), { status: 200 });
        return new Response("Not Found", { status: 404 });
    }) as typeof fetch;

    const installCalls: Array<{ expectedExtensionId?: string; sourcePath: string }> = [];
    const catalogPort: ExtensionControlPort = {
        ...createPort(),
        async install(sourcePath, options) {
            installCalls.push({
                ...(options?.expectedExtensionId !== undefined
                    ? { expectedExtensionId: options.expectedExtensionId }
                    : {}),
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
        list: async () => [record(true, "web")],
    };

    const mod = createExtensionControlObject(catalogPort, {
        cliCommands: {
            command: async () => {
                throw new Error("worker offline");
            },
            list: () => [],
        },
        fetchImpl,
        hostVersion: "1.4.0",
        instances,
    });
    const result = (await callOp(
        mod,
        "installFromCatalog",
        { extensionId: "web", instance: "pc", version: "1.4.0" },
        context("web", "bearer"),
    )) as unknown as {
        extension: ExtensionRuntimeRecord;
        runtimeInstall?: { hint?: string; reason?: string; status: string };
        version: string;
    };
    assert.deepEqual(
        [
            result.extension.id,
            result.extension.state,
            fetchedUrls.at(-1)?.split("/").pop(),
            installCalls.length,
            installCalls[0]!.expectedExtensionId,
            result.runtimeInstall?.status,
            result.runtimeInstall?.reason,
        ],
        ["web", "active", runtimeAsset, 1, "web", "skipped", "worker offline"],
    );
    assert.match(
        result.runtimeInstall?.hint ?? "",
        /devshell extension install web --version 1\.4\.0 --instance pc/u,
    );
    assert.doesNotMatch(result.runtimeInstall?.hint ?? "", /\/tmp\//u);

    const abortController = new AbortController();
    const abortedUrls: string[] = [];
    const abortMod = createExtensionControlObject(catalogPort, {
        fetchImpl: (async (input: string | URL | Request, init?: RequestInit) => {
            abortedUrls.push(
                typeof input === "string" ? input : input instanceof URL ? input.href : input.url,
            );
            abortController.abort(new Error("client disconnected"));
            init?.signal?.throwIfAborted();
            return new Response("unreachable", { status: 200 });
        }) as typeof fetch,
        hostVersion: "1.4.0",
    });
    await assert.rejects(
        () =>
            callOp(
                abortMod,
                "installFromCatalog",
                { extensionId: "web" },
                context("cli", "local-owner", abortController.signal),
            ),
        /client disconnected/u,
    );
    assert.equal(abortedUrls.length, 1);
    assert.match(abortedUrls[0]!, /\.sha256$/u);
    assert.equal(installCalls.length, 1, "aborted download must never invoke port.install");

    const mismatchMod = createExtensionControlObject(
        {
            ...catalogPort,
            install: async () => ({
                enabled: true,
                id: "browser",
                retired: [],
                state: "installed",
                version: "0.1.0",
            }),
        },
        { fetchImpl, hostVersion: "1.4.0" },
    );
    await assert.rejects(
        () =>
            callOp(
                mismatchMod,
                "installFromCatalog",
                { extensionId: "web" },
                context("cli", "local-owner"),
            ),
        /installed "browser" instead of expected official extension "web"/u,
    );

    fetchedUrls.length = 0;
    const offline = (await callOp(
        mod,
        "installFromCatalog",
        { extensionId: "web", instance: "offline" },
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
    const spec = createExtensionControlObject({
        ...createPort(ops, "access"),
        async disable(id, opts) {
            ops.push(`disable:${id}:${opts?.cascade === true}`);
        },
        list: async () => [record(true, "access")],
    });
    const ctx = context("web", "web-session");
    assert.equal(
        ((await callOp(spec, "get", { id: "access" }, ctx)) as { id: string }).id,
        "access",
    );
    await callOp(spec, "enable", { id: "access" }, ctx);
    await callOp(spec, "disable", { cascade: true, id: "access" }, ctx);
    await callOp(spec, "reload", { id: "access" }, ctx);
    await callOp(spec, "remove", { id: "access", purge: true }, ctx);
    assert.deepEqual(ops, [
        "enable:access",
        "disable:access:true",
        "reload:access",
        "remove:access:true",
    ]);

    const netSpec = createConfigSectionControlObjects({
        getConfigView: () => ({
            network: { listenPort: 17890, mode: "unified" },
            restartControlRequired: true,
        }),
        updateConfig: async () => ({}),
        updateCorePaths: async () => {},
        validateConfigDraft: () => ({}),
    }).find((s) => s.objectId === "/config/network")!;
    const netOut = (await netSpec.handler(
        {
            definitionId: netSpec.definition.id,
            objectId: netSpec.objectId,
            path: "/config/network",
        },
        "update",
        { mode: "unified" },
        { portContext: ctx, signal: ctx.signal },
    )) as Record<string, unknown>;
    assert.deepEqual([netOut.mode, netOut.restartControlRequired], ["unified", true]);
    assert.equal(
        parseConfigBatchUpdateRequest({ network: { mode: "unified" } }).network?.mode,
        "unified",
    );
});
