import assert from "node:assert/strict";
import test from "node:test";
import { objects as capabilityObjects } from "@portable-devshell/extension/capability";
import { pages as tuiPages } from "@portable-devshell/extension/tui";
import type { ToolCallRewriteInvocation } from "@portable-devshell/extension/toolcall";
import { createToolCallRuntime } from "@portable-devshell/shared";
import type { ExtensionRegistrationLease } from "../../../../src/extension/Api.ts";
import { createCapabilityObjectSandboxBinding } from "../../../../src/extension/api/point/capability/index.ts";
import { ToolCallExtensionBinding } from "../../../../src/extension/api/point/toolcall/index.ts";
import { ExtensionGeneration } from "../../../../src/extension/registration/Generation.ts";
import type { ExtensionPointSandboxBridge } from "../../../../src/extension/registration/PointRegistry.ts";
import { createControlExtensionPointRegistry } from "../../../../src/extension/registration/Points.ts";
import {
    ExtensionRegistrationBuilder,
    ExtensionRegistrationSet,
} from "../../../../src/extension/registration/Registration.ts";
import { WebExtensionPageService } from "../../../../src/server/web/extension/page/Snapshot.ts";
import { capCtx, capDecl, capManifest, deferred } from "./host/SandboxHarness.ts";

const manifest = (extensions: Record<string, unknown[]> = {}) =>
    capManifest("matrix", "1.0.0", { extensions: extensions as never, name: "Matrix" });
const generation = (dispose = async () => {}) => {
    const r = new ExtensionGeneration({
        dispose,
        generation: "same-hash",
        manifest: manifest(),
        registrations: new ExtensionRegistrationSet([]),
    });
    r.activate();
    return r;
};
test("round3 distinct points require independent bindings", async () => {
    const builder = new ExtensionRegistrationBuilder(
        manifest({
            [capabilityObjects.id]: [capDecl("same")],
            [tuiPages.id]: [{ id: "same", title: "Same" }],
        }),
        "/unused",
        createControlExtensionPointRegistry(),
    );
    const cap = { invoke: async () => "cap" },
        page = async () => ({ items: [] });
    builder.register(capabilityObjects, "same", cap);
    await assert.rejects(builder.finalize(), /did not bind it/u);
    builder.register(tuiPages, "same", page);
    const regs = await builder.finalize();
    assert.equal(regs.get(capabilityObjects.id, "same")!.binding, cap);
    assert.equal(regs.get(tuiPages.id, "same")!.binding, page);
    assert.equal(regs.list().length, 2);
});

test("round3 capability sandbox interfacePort isolates IO and model context authorities", async () => {
    const bindCap = (invokeBinding: ExtensionPointSandboxBridge["invokeBinding"]) =>
        createCapabilityObjectSandboxBinding(
            { kind: "codeObject", supportsHandles: false },
            { codeDirectory: "/unused", extensionId: "matrix", id: "same" },
            { invokeBinding },
        );
    let writes = 0;
    const ioBinding = bindCap(async (pointId, id, _input, options) => {
        assert.equal(pointId, capabilityObjects.id);
        assert.equal(id, "same");
        await assert.rejects(
            options!.interfacePort!.request("code.context.instanceReference", { instance: "b" }),
            /instanceReference is unavailable/u,
        );
        await assert.rejects(
            options!.interfacePort!.request("secret.store", {}),
            /secret\.store interface is unavailable/u,
        );
        await options!.interfacePort!.request("cli.writeStdout", { chunk: "ok" });
        return "done";
    });
    assert.equal(
        await ioBinding.invoke(
            "run",
            {},
            capCtx({
                localOwner: false,
                io: {
                    readInput: async () => undefined,
                    requestInput: async () => {},
                    writeStderr: async () => {},
                    writeStdout: async (c) => {
                        assert.equal(c, "ok");
                        writes++;
                    },
                },
            }),
        ),
        "done",
    );
    assert.equal(writes, 1);

    const references: string[] = [];
    const ctxBinding = bindCap(async (pointId, _id, _input, options) => {
        assert.equal(pointId, capabilityObjects.id);
        assert.deepEqual(
            await options!.interfacePort!.request("code.context.instanceReference", {
                instance: "b",
            }),
            { current: false, handle: "b-handle" },
        );
        await assert.rejects(
            options!.interfacePort!.request("cli.writeStdout", { chunk: "escape" }),
            /CLI I\/O interface is unavailable/u,
        );
        return "done";
    });
    await ctxBinding.invoke(
        "run",
        {},
        capCtx({
            audience: "model",
            instance: "a",
            localOwner: false,
            workspace: "/a",
            instanceReference: async (i) => {
                references.push(i);
                return { current: false, handle: "b-handle" };
            },
        }),
    );
    assert.deepEqual(references, ["b"]);
});

test("round3 page read pins old same-hash runtime, returns detached snapshot, and releases draining generation on invalid response", async () => {
    const readReq = (requestId: string) => ({ requestId, signal: new AbortController().signal });
    const entered = deferred(),
        finish = deferred(),
        disposed: string[] = [];
    const old = generation(async () => {
            disposed.push("old");
        }),
        fresh = generation(async () => {
            disposed.push("fresh");
        });
    let current = old;
    const snapshot = {
        tables: [
            {
                columns: [{ id: "col", label: "Column" }],
                id: "table",
                rows: [{ cells: { col: { text: "old" } }, id: "row" }],
            },
        ],
    };
    const svc = new WebExtensionPageService({
        acquireRegistration: async () => {
            const sel = current;
            return {
                lease: sel.acquire(),
                registration: {
                    binding: async () =>
                        sel === old
                            ? (entered.resolve(), await finish.promise, snapshot)
                            : { tables: [] },
                },
            };
        },
        listDeclarations: () => [],
    } as never);
    const pending = svc.invoke("page", { kind: "read" }, readReq("old"));
    await entered.promise;
    current = fresh;
    const retired = old.retire();
    assert.deepEqual(await svc.invoke("page", { kind: "read" }, readReq("fresh")), { tables: [] });
    assert.equal(old.inFlight, 1);
    assert.deepEqual(disposed, []);
    finish.resolve();
    const result = await pending;
    await retired;
    snapshot.tables[0]!.rows[0]!.cells.col.text = "mutated";
    assert.equal(result.tables[0]!.rows[0]!.cells.col!.text, "old");
    assert.equal(fresh.state, "active");
    assert.deepEqual(disposed, ["old"]);
    await fresh.retire();

    const e2 = deferred(),
        f2 = deferred(),
        old2 = generation(),
        fresh2 = generation();
    const badSvc = new WebExtensionPageService({
        acquireRegistration: async () => ({
            lease: old2.acquire(),
            registration: {
                binding: async () => {
                    e2.resolve();
                    await f2.promise;
                    return {
                        tables: [
                            {
                                columns: [{ id: "col", label: "Column" }],
                                id: "bad",
                                rows: [
                                    {
                                        cells: {
                                            col: { href: "javascript:alert(1)", text: "link" },
                                        },
                                        id: "row",
                                    },
                                ],
                            },
                        ],
                    };
                },
            },
        }),
        listDeclarations: () => [],
    } as never);
    const rej = assert.rejects(
        badSvc.invoke("page", { kind: "read" }, readReq("bad")),
        /cell href protocol/u,
    );
    await e2.promise;
    const ret2 = old2.retire();
    f2.resolve();
    await rej;
    await ret2;
    assert.deepEqual(
        { freshState: fresh2.state, inFlight: old2.inFlight, oldState: old2.state },
        { freshState: "active", inFlight: 0, oldState: "disposed" },
    );
    await fresh2.retire();
});

test("round3 partial toolcall acquisition failure releases in reverse order and faulted outbound rewrite is never replayed", async () => {
    const releases: string[] = [],
        failure = new Error("second rewrite activation failed");
    let dispatches = 0;
    const rt1 = createToolCallRuntime({
        resolveTarget: () => ({
            dispatch: async () => {
                dispatches++;
                return {};
            },
        }),
    });
    new ToolCallExtensionBinding({
        acquireRegistration: async (_p: string, id: string) => {
            if (id === "rewrite-b") throw failure;
            return {
                extensionId: "matrix",
                lease: {
                    release: () => {
                        releases.push(id);
                    },
                },
                registration: { binding: async () => ({ decision: "continue" }) },
            };
        },
        listDeclarations: (p: string) =>
            (p === "toolcall.review" ? ["review"] : ["rewrite-a", "rewrite-b"]).map((id) => ({
                declaration: { hook: id, id },
                extensionId: "matrix",
                id,
            })),
    } as never).install(rt1.hooks);
    try {
        await assert.rejects(rt1.api.call("a", "bash_run", {}, { source: "mcp" }), failure);
        assert.deepEqual(releases, ["rewrite-a", "review"]);
        assert.equal(dispatches, 0);
    } finally {
        rt1.close();
    }

    const retired = new AbortController(),
        entered = deferred(),
        finish = deferred(),
        crash = new Error("masking crashed after entering hook");
    let acq = 0,
        outbound = 0,
        disp = 0,
        rel = 0;
    const rt2 = createToolCallRuntime({
        resolveTarget: () => ({
            dispatch: async (req) => {
                disp++;
                return (
                    await req.hooks.rewrite({
                        callId: req.callId,
                        direction: "outbound",
                        value: { ...req.value, kind: "result", payload: { raw: "secret" } },
                    })
                ).payload;
            },
        }),
    });
    new ToolCallExtensionBinding({
        acquireRegistration: async () => {
            acq++;
            return {
                extensionId: "matrix",
                lease: {
                    release: () => {
                        rel++;
                    },
                    retirementSignal: retired.signal,
                },
                registration: {
                    binding: async (input: ToolCallRewriteInvocation) => {
                        if (input.direction === "outbound") {
                            outbound++;
                            entered.resolve();
                            await finish.promise;
                            throw crash;
                        }
                        return input.value;
                    },
                },
            };
        },
        listDeclarations: (p: string) =>
            p === "toolcall.rewrite"
                ? [
                      {
                          declaration: { hook: "100-mask", id: "mask" },
                          extensionId: "matrix",
                          id: "mask",
                      },
                  ]
                : [],
    } as never).install(rt2.hooks);
    try {
        const rej = assert.rejects(rt2.api.call("a", "bash_run", {}, { source: "mcp" }), crash);
        await entered.promise;
        retired.abort();
        finish.resolve();
        await rej;
        assert.deepEqual({ acq, disp, outbound, rel }, { acq: 1, disp: 1, outbound: 1, rel: 1 });
    } finally {
        rt2.close();
    }
});
