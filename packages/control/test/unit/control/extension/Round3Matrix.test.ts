import assert from "node:assert/strict";
import test from "node:test";
import { objects as capabilityObjects } from "@portable-devshell/extension/capability";
import { routes as controlRoutes, type ControlRouteBinding, type ControlStreamBinding } from "@portable-devshell/extension/control";
import type { ToolCallRewriteInvocation } from "@portable-devshell/extension/toolcall";
import { createToolCallRuntime, type ControlPortContext, type MessageStream } from "@portable-devshell/shared";
import type { ExtensionRegistrationLease } from "../../../../src/extension/Api.ts";
import { createCapabilityObjectSandboxBinding } from "../../../../src/extension/api/point/capability/index.ts";
import { ControlExtensionRouteService } from "../../../../src/extension/api/point/control/Dispatch.ts";
import { ToolCallExtensionBinding } from "../../../../src/extension/api/point/toolcall/index.ts";
import { ExtensionGeneration } from "../../../../src/extension/registration/Generation.ts";
import type { ExtensionPointSandboxBridge } from "../../../../src/extension/registration/PointRegistry.ts";
import { createControlExtensionPointRegistry } from "../../../../src/extension/registration/Points.ts";
import { ExtensionRegistrationBuilder, ExtensionRegistrationSet } from "../../../../src/extension/registration/Registration.ts";
import { WebExtensionPageService } from "../../../../src/server/web/extension/page/Service.ts";
import { capCtx, capDecl, capManifest, deferred } from "./host/SandboxHarness.ts";

const streamDecl = { id: "watch", module: "events", operation: "watch", scope: "instance" } as const;
const manifest = (extensions: Record<string, unknown[]> = {}) => capManifest("matrix", "1.0.0", { extensions: extensions as never, name: "Matrix" });
const generation = (dispose = async () => {}) => { const r = new ExtensionGeneration({ dispose, generation: "same-hash", manifest: manifest(), registrations: new ExtensionRegistrationSet([]) }); r.activate(); return r; };
const ctx = (inst: string, signal = new AbortController().signal) =>
    ({ host: inst, peer: "web", requestId: `request-${inst}`, signal, subject: { id: `user-${inst}`, kind: "web-session" } }) as ControlPortContext;

const streamService = (acquireRegistration: () => Promise<unknown>, onChange: (l: () => void) => () => void = () => () => {}) => new ControlExtensionRouteService({
    acquireRegistration: acquireRegistration as never,
    listDeclarations: (p) => p === "control.streams" ? [{ declaration: streamDecl, extensionId: "matrix", generation: "same-hash", id: "watch", pointId: p }] : [],
    onChange,
});

function streamHost(binding: ControlStreamBinding, runtime = generation()) {
    const listeners = new Set<() => void>();
    let releases = 0;
    const service = streamService(async () => {
        const lease = runtime.acquire();
        return { extensionId: "matrix", lease: { ...lease, release() { releases++; lease.release(); } }, registration: { binding, declaration: streamDecl, id: "watch", pointId: "control.streams" } };
    }, (l) => { listeners.add(l); return () => { listeners.delete(l); }; });
    return { handle: service.modules("instance")[0]!.streams![0]!.handle, listeners, releases: () => releases, runtime, service };
}

function wire() {
    const frames: unknown[] = [], cancelled: unknown[] = [], closed = deferred();
    let closes = 0;
    return {
        cancelled, closed, closes: () => closes, frames,
        stream: { cancel: async (e: unknown) => { cancelled.push(e); closed.resolve(); }, close: async () => { closes++; closed.resolve(); }, send: async (m: unknown) => { frames.push(m); } } as unknown as MessageStream,
    };
}

test("round3 stream backpressure retains retiring runtime, isolates simultaneous instances, and handles cancel/write failure", { timeout: 5000 }, async () => {
    const entered = deferred(), write = deferred();
    let disposed = 0;
    const h1 = streamHost(async (s, _r, inv) => { await s.send({ name: "blocked" }); assert.equal(inv.signal.aborted, true); }, generation(async () => { disposed++; }));
    const t1 = wire();
    t1.stream.send = async () => { entered.resolve(); await write.promise; };
    await h1.handle(t1.stream, { id: "one", name: "watch" }, ctx("a"));
    await entered.promise;
    const retiring = h1.runtime.retire();
    assert.deepEqual({ disposed, inFlight: h1.runtime.inFlight, listeners: h1.listeners.size, state: h1.runtime.state }, { disposed: 0, inFlight: 1, listeners: 1, state: "draining" });
    write.resolve();
    await retiring;
    assert.deepEqual({ closes: t1.closes(), disposed, listeners: h1.listeners.size, releases: h1.releases() }, { closes: 1, disposed: 1, listeners: 0, releases: 1 });

    const h2 = streamHost(async (s, _r, inv) => {
        const ab = new Promise<void>((r) => inv.signal.addEventListener("abort", () => r(), { once: true }));
        await s.send({ name: inv.destination, payload: inv.subject!.id });
        await ab;
    });
    const a = wire(), b = wire();
    await h2.handle(a.stream, { id: "a", name: "watch" }, ctx("a"));
    await h2.handle(b.stream, { id: "b", name: "watch" }, ctx("b"));
    assert.equal(h2.runtime.inFlight, 2);
    await h2.service.retireInstance("a");
    assert.deepEqual(a.frames, [{ name: "a", payload: "user-a" }]);
    assert.deepEqual(b.frames, [{ name: "b", payload: "user-b" }]);
    assert.deepEqual({ aCloses: a.closes(), bCloses: b.closes(), inFlight: h2.runtime.inFlight, listeners: h2.listeners.size }, { aCloses: 1, bCloses: 0, inFlight: 1, listeners: 1 });
    await h2.service.retireInstance("b");
    assert.deepEqual({ bCloses: b.closes(), listeners: h2.listeners.size, releases: h2.releases() }, { bCloses: 1, listeners: 0, releases: 2 });
    await h2.runtime.retire();

    let calls = 0;
    const h3 = streamHost(async () => { calls++; });
    const abort = new AbortController();
    abort.abort(new Error("peer disconnected before admission"));
    const t3 = wire();
    await h3.handle(t3.stream, { id: "a", name: "watch" }, ctx("a", abort.signal));
    await h3.service.retireInstance("a");
    assert.deepEqual({ calls, cancelled: t3.cancelled, closes: t3.closes(), inFlight: h3.runtime.inFlight, listeners: h3.listeners.size, releases: h3.releases() }, { calls: 0, cancelled: [], closes: 1, inFlight: 0, listeners: 0, releases: 1 });
    await h3.runtime.retire();

    const h4 = streamHost(async (s) => { await s.send({ name: "one" }); });
    const t4 = wire();
    t4.stream.send = async () => { throw new Error("write rejected"); };
    await h4.handle(t4.stream, { id: "a", name: "watch" }, ctx("a"));
    await t4.closed.promise;
    await h4.service.retireInstance("a");
    assert.equal(t4.cancelled.length, 1);
    assert.equal((t4.cancelled[0] as { message: string }).message, "write rejected");
    assert.deepEqual({ closes: t4.closes(), listeners: h4.listeners.size, releases: h4.releases() }, { closes: 0, listeners: 0, releases: 1 });
    const next = wire();
    await h4.handle(next.stream, { id: "b", name: "watch" }, ctx("b"));
    await next.closed.promise;
    await h4.service.retireInstance("b");
    assert.deepEqual(next.frames, [{ name: "one" }]);
    assert.deepEqual({ listeners: h4.listeners.size, releases: h4.releases() }, { listeners: 0, releases: 2 });
    await h4.runtime.retire();
});

test("round3 concurrent route failure preserves sibling leases and distinct points require independent bindings", async () => {
    const gate = deferred(), entered = deferred(), runtime = generation(), failure = new Error("instance a failed");
    const binding: ControlRouteBinding = async (_req, inv) => {
        if (inv.destination === "a") { entered.resolve(); await gate.promise; throw failure; }
        return { destination: inv.destination, user: inv.subject!.id };
    };
    const declaration = { id: "read", module: "settings", operation: "read", scope: "instance" } as const;
    const service = new ControlExtensionRouteService({
        acquireRegistration: async () => ({ extensionId: "matrix", lease: runtime.acquire(), registration: { binding, declaration, id: "read", pointId: "control.routes" } }),
        listDeclarations: (p: string) => p === "control.routes" ? [{ declaration, extensionId: "matrix", generation: "same-hash", id: "read", pointId: p }] : [],
        onChange: () => () => {},
    } as never);
    const handle = service.modules("instance")[0]!.operations[0]!.handle;
    const pending = handle({ id: "a", name: "read" }, ctx("a")), rejected = assert.rejects(async () => await pending, failure);
    await entered.promise;
    assert.deepEqual(await handle({ id: "b", name: "read" }, ctx("b")), { destination: "b", user: "user-b" });
    assert.equal(runtime.inFlight, 1);
    const retired = runtime.retire(); gate.resolve(); await rejected; await retired;
    assert.equal(runtime.inFlight, 0);

    const builder = new ExtensionRegistrationBuilder(manifest({
        [capabilityObjects.id]: [capDecl("same")],
        [controlRoutes.id]: [{ id: "same", module: "matrix", operation: "read", scope: "control" }],
    }), "/unused", createControlExtensionPointRegistry());
    const cap = { invoke: async () => "cap" }, route = async () => ({ ok: true });
    builder.register(capabilityObjects, "same", cap);
    await assert.rejects(builder.finalize(), /did not bind it/u);
    builder.register(controlRoutes, "same", route);
    const regs = await builder.finalize();
    assert.equal(regs.get(capabilityObjects.id, "same")!.binding, cap);
    assert.equal(regs.get(controlRoutes.id, "same")!.binding, route);
    assert.equal(regs.list().length, 2);
});

test("round3 capability sandbox interfacePort isolates IO and model context authorities", async () => {
    const bindCap = (invokeBinding: ExtensionPointSandboxBridge["invokeBinding"]) =>
        createCapabilityObjectSandboxBinding({ kind: "codeObject", supportsHandles: false }, { codeDirectory: "/unused", extensionId: "matrix", id: "same" }, { invokeBinding });
    let writes = 0;
    const ioBinding = bindCap(async (pointId, id, _input, options) => {
        assert.equal(pointId, capabilityObjects.id); assert.equal(id, "same");
        await assert.rejects(options!.interfacePort!.request("code.context.instanceReference", { instance: "b" }), /instanceReference is unavailable/u);
        await assert.rejects(options!.interfacePort!.request("secret.store", {}), /secret\.store interface is unavailable/u);
        await options!.interfacePort!.request("cli.writeStdout", { chunk: "ok" });
        return "done";
    });
    assert.equal(await ioBinding.invoke("run", {}, capCtx({ localOwner: false, io: { readInput: async () => undefined, requestInput: async () => {}, writeStderr: async () => {}, writeStdout: async (c) => { assert.equal(c, "ok"); writes++; } } })), "done");
    assert.equal(writes, 1);

    const references: string[] = [];
    const ctxBinding = bindCap(async (pointId, _id, _input, options) => {
        assert.equal(pointId, capabilityObjects.id);
        assert.deepEqual(await options!.interfacePort!.request("code.context.instanceReference", { instance: "b" }), { current: false, handle: "b-handle" });
        await assert.rejects(options!.interfacePort!.request("cli.writeStdout", { chunk: "escape" }), /CLI I\/O interface is unavailable/u);
        return "done";
    });
    await ctxBinding.invoke("run", {}, capCtx({ audience: "model", instance: "a", localOwner: false, workspace: "/a", instanceReference: async (i) => { references.push(i); return { current: false, handle: "b-handle" }; } }));
    assert.deepEqual(references, ["b"]);
});

test("round3 page read pins old same-hash runtime, returns detached snapshot, and releases draining generation on invalid response", async () => {
    const readReq = (requestId: string) => ({ requestId, signal: new AbortController().signal });
    const entered = deferred(), finish = deferred(), disposed: string[] = [];
    const old = generation(async () => { disposed.push("old"); }), fresh = generation(async () => { disposed.push("fresh"); });
    let current = old;
    const snapshot = { tables: [{ columns: [{ id: "col", label: "Column" }], id: "table", rows: [{ cells: { col: { text: "old" } }, id: "row" }] }] };
    const svc = new WebExtensionPageService({
        acquireRegistration: async () => { const sel = current; return { lease: sel.acquire(), registration: { binding: async () => (sel === old ? (entered.resolve(), await finish.promise, snapshot) : { tables: [] }) } }; },
        listDeclarations: () => [],
    } as never);
    const pending = svc.invoke("page", { kind: "read" }, readReq("old"));
    await entered.promise; current = fresh;
    const retired = old.retire();
    assert.deepEqual(await svc.invoke("page", { kind: "read" }, readReq("fresh")), { tables: [] });
    assert.equal(old.inFlight, 1); assert.deepEqual(disposed, []);
    finish.resolve();
    const result = await pending; await retired;
    snapshot.tables[0]!.rows[0]!.cells.col.text = "mutated";
    assert.equal(result.tables[0]!.rows[0]!.cells.col!.text, "old");
    assert.equal(fresh.state, "active"); assert.deepEqual(disposed, ["old"]);
    await fresh.retire();

    const e2 = deferred(), f2 = deferred(), old2 = generation(), fresh2 = generation();
    const badSvc = new WebExtensionPageService({
        acquireRegistration: async () => ({ lease: old2.acquire(), registration: { binding: async () => { e2.resolve(); await f2.promise; return { tables: [{ columns: [{ id: "col", label: "Column" }], id: "bad", rows: [{ cells: { col: { href: "javascript:alert(1)", text: "link" } }, id: "row" }] }] }; } } }),
        listDeclarations: () => [],
    } as never);
    const rej = assert.rejects(badSvc.invoke("page", { kind: "read" }, readReq("bad")), /cell href protocol/u);
    await e2.promise; const ret2 = old2.retire(); f2.resolve(); await rej; await ret2;
    assert.deepEqual({ freshState: fresh2.state, inFlight: old2.inFlight, oldState: old2.state }, { freshState: "active", inFlight: 0, oldState: "disposed" });
    await fresh2.retire();
});

test("round3 partial toolcall acquisition failure releases in reverse order and faulted outbound rewrite is never replayed", async () => {
    const releases: string[] = [], failure = new Error("second rewrite activation failed");
    let dispatches = 0;
    const rt1 = createToolCallRuntime({ resolveTarget: () => ({ dispatch: async () => { dispatches++; return {}; } }) });
    new ToolCallExtensionBinding({
        acquireRegistration: async (_p: string, id: string) => {
            if (id === "rewrite-b") throw failure;
            return { extensionId: "matrix", lease: { release: () => { releases.push(id); } }, registration: { binding: async () => ({ decision: "continue" }) } };
        },
        listDeclarations: (p: string) => (p === "toolcall.review" ? ["review"] : ["rewrite-a", "rewrite-b"]).map((id) => ({ declaration: { hook: id, id }, extensionId: "matrix", id })),
    } as never).install(rt1.hooks);
    try {
        await assert.rejects(rt1.api.call("a", "bash_run", {}, { source: "mcp" }), failure);
        assert.deepEqual(releases, ["rewrite-a", "review"]); assert.equal(dispatches, 0);
    } finally { rt1.close(); }

    const retired = new AbortController(), entered = deferred(), finish = deferred(), crash = new Error("masking crashed after entering hook");
    let acq = 0, outbound = 0, disp = 0, rel = 0;
    const rt2 = createToolCallRuntime({ resolveTarget: () => ({ dispatch: async (req) => {
        disp++;
        return (await req.hooks.rewrite({ callId: req.callId, direction: "outbound", value: { ...req.value, kind: "result", payload: { raw: "secret" } } })).payload;
    } }) });
    new ToolCallExtensionBinding({
        acquireRegistration: async () => {
            acq++;
            return { extensionId: "matrix", lease: { release: () => { rel++; }, retirementSignal: retired.signal }, registration: { binding: async (input: ToolCallRewriteInvocation) => {
                if (input.direction === "outbound") { outbound++; entered.resolve(); await finish.promise; throw crash; }
                return input.value;
            } } };
        },
        listDeclarations: (p: string) => p === "toolcall.rewrite" ? [{ declaration: { hook: "100-mask", id: "mask" }, extensionId: "matrix", id: "mask" }] : [],
    } as never).install(rt2.hooks);
    try {
        const rej = assert.rejects(rt2.api.call("a", "bash_run", {}, { source: "mcp" }), crash);
        await entered.promise; retired.abort(); finish.resolve(); await rej;
        assert.deepEqual({ acq, disp, outbound, rel }, { acq: 1, disp: 1, outbound: 1, rel: 1 });
    } finally { rt2.close(); }
});

test("pending admission retirement closes promptly, releases late leases, handles failures, and stops post-retirement frames", { timeout: 5000 }, async () => {
    const acquiring = deferred(), acquired = deferred<ExtensionRegistrationLease>();
    const old = generation(), fresh = generation(), oldLease = old.acquire();
    const listeners = new Set<() => void>(), invocations: string[] = [];
    let acquisitions = 0;
    const binding: ControlStreamBinding = async (_s, _r, inv) => {
        invocations.push(inv.destination);
        await new Promise<void>((r) => inv.signal.addEventListener("abort", () => r(), { once: true }));
    };
    const registration = { binding, declaration: streamDecl, id: "watch", pointId: "control.streams" };
    const service = streamService(
        async () => (++acquisitions === 1 ? (acquiring.resolve(), await acquired.promise) : { extensionId: "matrix", lease: fresh.acquire(), registration }),
        (l) => { listeners.add(l); return () => { listeners.delete(l); }; },
    );
    const handle = service.modules("instance")[0]!.streams![0]!.handle;
    const pendingWire = wire(), otherWire = wire(), freshWire = wire();
    const pending = handle(pendingWire.stream, { id: "old", name: "watch" }, ctx("a"));
    try {
        await acquiring.promise;
        await handle(otherWire.stream, { id: "other", name: "watch" }, ctx("b"));
        await service.retireInstance("a"); await pending;
        assert.deepEqual({ cancelled: pendingWire.cancelled, freshInFlight: fresh.inFlight, otherCloses: otherWire.closes(), pendingCloses: pendingWire.closes() }, { cancelled: [], freshInFlight: 1, otherCloses: 0, pendingCloses: 1 });
        const retired = old.retire(); assert.equal(old.inFlight, 1);
        acquired.resolve({ extensionId: "matrix", lease: oldLease, registration }); await retired;
        assert.deepEqual({ invocations, listeners: listeners.size, oldInFlight: old.inFlight, oldState: old.state }, { invocations: ["b"], listeners: 1, oldInFlight: 0, oldState: "disposed" });
        await handle(freshWire.stream, { id: "fresh", name: "watch" }, ctx("a"));
        assert.deepEqual(invocations, ["b", "a"]);
        await service.retireInstance("a");
        assert.deepEqual({ freshCloses: freshWire.closes(), otherCloses: otherWire.closes() }, { freshCloses: 1, otherCloses: 0 });
        await service.retireInstance("b");
        assert.deepEqual({ freshInFlight: fresh.inFlight, listeners: listeners.size, otherCloses: otherWire.closes() }, { freshInFlight: 0, listeners: 0, otherCloses: 1 });
    } finally {
        acquired.resolve({ extensionId: "matrix", lease: oldLease, registration });
        await pending; await service.retireInstance("a"); await service.retireInstance("b"); await old.retire(); await fresh.retire();
    }

    const acq2 = deferred(), fail2 = deferred<never>(), ret2 = deferred();
    const svc2 = streamService(async () => { acq2.resolve(); try { return await fail2.promise; } finally { ret2.resolve(); } }, () => { assert.fail("failed admission must not subscribe"); });
    const w2 = wire(), p2 = svc2.modules("instance")[0]!.streams![0]!.handle(w2.stream, { id: "old", name: "watch" }, ctx("a"));
    await acq2.promise; await svc2.retireInstance("a"); await p2; assert.equal(w2.closes(), 1);
    fail2.reject(new Error("activation failed after retirement")); await ret2.promise; await svc2.retireInstance("a");
    assert.deepEqual({ cancelled: w2.cancelled, closes: w2.closes() }, { cancelled: [], closes: 1 });

    const svc3 = streamService(async () => { throw new Error("activation unavailable"); }, () => { assert.fail("activation failed"); });
    const w3 = wire();
    await assert.rejects(async () => await svc3.modules("instance")[0]!.streams![0]!.handle(w3.stream, { id: "failed", name: "watch" }, ctx("a")), /activation unavailable/u);
    await svc3.retireInstance("a"); assert.deepEqual({ cancelled: w3.cancelled, closes: w3.closes() }, { cancelled: [], closes: 0 });

    const ent4 = deferred(), fin4 = deferred(), w4 = wire();
    const host4 = streamHost(async (s) => { ent4.resolve(); await fin4.promise; await s.send({ name: "too-late" }); });
    try {
        await host4.handle(w4.stream, { id: "old", name: "watch" }, ctx("a")); await ent4.promise;
        const retiring = host4.service.retireInstance("a"); assert.equal(host4.runtime.inFlight, 1);
        fin4.resolve(); await retiring;
        assert.deepEqual({ cancelled: w4.cancelled, closes: w4.closes(), frames: w4.frames, inFlight: host4.runtime.inFlight, listeners: host4.listeners.size, releases: host4.releases() }, { cancelled: [], closes: 1, frames: [], inFlight: 0, listeners: 0, releases: 1 });
    } finally { fin4.resolve(); await host4.service.retireInstance("a"); await host4.runtime.retire(); }
});
