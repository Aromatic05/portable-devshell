import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import test from "node:test";

import { artifactErrorCodes, createRemoteError, type ArtifactPayloadDescriptor, type WorkerArtifactApi } from "@portable-devshell/shared";
import { guardArtifact } from "../../../../core/src/instance/runtime/execution/capability/artifact/Guard.ts";
import { createTestTempDirectory } from "../../../../../test/TestTempDirectory.ts";
import { ArtifactRecordStore } from "../../../src/artifact/RecordStore.ts";
import { ArtifactService } from "../../../src/artifact/Service.ts";
import { ArtifactTransferService } from "../../../src/artifact/Transfer.ts";
import { ExtensionArtifactCapabilityControl } from "../../../src/extension/api/cap/artifact/index.ts";
import { SandboxCapabilityDispatcher } from "../../../src/extension/sandbox/bridge/CapabilityDispatcher.ts";
import { createObjectCore, ObjectRegistry, RevocationLeaseManager } from "../../../src/object/Public.ts";

const UUID_A = "11111111-1111-4111-8111-111111111111";
const UUID_B = "22222222-2222-4222-8222-222222222222";
const PAYLOAD = new TextEncoder().encode("lease-transfer-payload");
const BLAKE3 = "b".repeat(64);
const START_REQ = { operation: "start" as const, sourcePath: "./src.txt", sourceWorkspace: "/ws", targetInstance: "box-b", targetPath: "./out.txt", targetWorkspace: "/ws" };
const deferred = <T = void>() => { let resolve!: (v: T) => void; return { promise: new Promise<T>((r) => { resolve = r; }), resolve }; };

function makeEndpoint(opts: {
    beginCalls?: Array<{ leaseTtlMs?: number; operationLeaseId?: string }>;
    descriptor?: ArtifactPayloadDescriptor;
    finish?: (id: string, o?: { operationLeaseId?: string; signal?: AbortSignal }) => Promise<{ blake3: string; bytes: number; receiveId: string; targetPath: string }>;
    probe?: () => Promise<ArtifactPayloadDescriptor>;
    write?: (i: { bytes: Uint8Array; offsetBytes: number; receiveId: string }, s?: AbortSignal) => Promise<{ nextOffsetBytes: number; receivedBytes: number; receiveId: string }>;
} = {}): WorkerArtifactApi & { aborted: string[]; closedPayloads: string[]; finishCalls: number; probeCalls: number; renewCalls: Array<{ leaseId: string; ttlMs: number }>; revokeCalls: string[] } {
    const aborted: string[] = [], closedPayloads: string[] = [], renewCalls: Array<{ leaseId: string; ttlMs: number }> = [], revokeCalls: string[] = [];
    let seq = 0;
    const defaultDesc: ArtifactPayloadDescriptor = opts.descriptor ?? { mediaType: "text/plain", name: "src.txt", payloadBlake3: BLAKE3, payloadBytes: PAYLOAD.byteLength, type: "file" };
    const ep = {
        aborted, closedPayloads, finishCalls: 0, probeCalls: 0, renewCalls, revokeCalls,
        abortArtifactReceive: async (id: string) => { aborted.push(id); },
        beginArtifactReceive: async (i: { leaseTtlMs?: number; operationLeaseId?: string }) => {
            opts.beginCalls?.push({ ...(i.leaseTtlMs === undefined ? {} : { leaseTtlMs: i.leaseTtlMs }), ...(i.operationLeaseId === undefined ? {} : { operationLeaseId: i.operationLeaseId }) });
            return { nextOffsetBytes: 0, receiveId: `rcv-${++seq}` };
        },
        closeArtifactPayload: async (id: string) => { closedPayloads.push(id); },
        commitDirectory: async () => { throw new Error("unused"); },
        finishArtifactReceive: async (id: string, o?: { operationLeaseId?: string; signal?: AbortSignal }) => {
            ep.finishCalls += 1;
            return opts.finish ? await opts.finish(id, o) : { blake3: defaultDesc.payloadBlake3, bytes: defaultDesc.payloadBytes, receiveId: id, targetPath: "/ws/out.txt" };
        },
        inspectDirectory: async () => undefined,
        listDirectories: async () => [],
        openArtifactPayload: async (i: { expiresAtMs: number }) => {
            if (opts.probe) {
                ep.probeCalls += 1;
                return { descriptor: await opts.probe(), expiresAtMs: i.expiresAtMs, payloadId: `probe-${++seq}` };
            }
            return { descriptor: defaultDesc, expiresAtMs: i.expiresAtMs, payloadId: `src-${++seq}` };
        },
        readArtifactPayload: async ({ maxBytes, offsetBytes, payloadId }: { maxBytes: number; offsetBytes: number; payloadId: string }) => {
            const bytes = PAYLOAD.subarray(offsetBytes, offsetBytes + maxBytes);
            const nextOffsetBytes = offsetBytes + bytes.byteLength;
            return { bytes, eof: nextOffsetBytes >= PAYLOAD.byteLength, nextOffsetBytes, offsetBytes, payloadId, returnedBytes: bytes.byteLength, totalBytes: PAYLOAD.byteLength };
        },
        renewOperationLease: async (leaseId: string, ttlMs: number) => { renewCalls.push({ leaseId, ttlMs }); },
        retainText: async () => { throw new Error("unused"); },
        revokeOperationLease: async (leaseId: string) => { revokeCalls.push(leaseId); },
        writeArtifactReceive: async (i: { bytes: Uint8Array; offsetBytes: number; receiveId: string }, s?: AbortSignal) =>
            opts.write ? await opts.write(i, s) : { nextOffsetBytes: i.offsetBytes + i.bytes.byteLength, receivedBytes: i.bytes.byteLength, receiveId: i.receiveId },
    };
    return ep;
}

function seedTwoInstances(core: ReturnType<typeof createObjectCore>, ctxId: string) {
    core.registry.upsertInstance({ enabled: true, id: UUID_A, name: "box-a", provider: "local", remoteAcl: ["box-b"] });
    core.registry.upsertInstance({ enabled: true, id: UUID_B, name: "box-b", provider: "ssh", remoteAcl: [] });
    core.registry.upsertCapability({ capabilityId: "artifact", definitionId: "artifact", instanceId: UUID_A });
    core.registry.upsertCapability({ capabilityId: "artifact", definitionId: "artifact", instanceId: UUID_B });
    core.registry.upsertContext({ ctxId, entryInstanceId: UUID_A });
}

test("RevocationLease 3-state transitions, immediate renewal denial, and revalidate failure", async () => {
    const core = createObjectCore();
    try {
        const notifyGate = deferred(), reasons: string[] = [];
        const lease = core.leases.create({ dependencies: { policyScope: true }, onRevoke: async (r) => { reasons.push(r); await notifyGate.promise; }, revalidate: () => true, ttlMs: 5_000 });
        assert.equal(lease.state, "active");
        assert.equal(lease.renew().allowed, true);
        assert.equal(core.leases.listActive().length, 1);

        const revoking = lease.revoke("policy-changed");
        assert.equal(lease.state, "committed");
        assert.equal(lease.signal.aborted, true);
        assert.equal(lease.renew().allowed, false);
        notifyGate.resolve();
        await revoking;
        assert.equal(lease.state, "notified");
        assert.deepEqual(reasons, ["policy-changed"]);

        lease.confirmStopped();
        assert.equal(lease.state, "confirmed-stopped");
        assert.equal(core.leases.listActive().length, 0);
        assert.equal(core.leases.get(lease.id), undefined);

        let valid = true;
        const lease2 = core.leases.create({ dependencies: { policyScope: true }, revalidate: () => valid });
        assert.equal(lease2.renew(1_000).allowed, true);
        valid = false;
        assert.equal(lease2.renew(1_000).allowed, false);
        assert.equal(lease2.signal.aborted, true);
        assert.equal(lease2.state, "committed");
    } finally { core.dispose(); }
});

test("RevocationLeaseManager triggers on ObjectRegistry changes (context, mask, policy, capability)", async () => {
    const cases: Array<[string, (c: ReturnType<typeof createObjectCore>) => void]> = [
        ["context-removed", (c) => c.registry.removeContext("ctx-1")],
        ["mask", (c) => c.projection.maskInstance("ctx-1", UUID_B)],
        ["policy", (c) => c.registry.bumpPolicyEpoch({ kind: "policy" })],
        ["capability-disabled", (c) => c.registry.setCapabilityStatus(UUID_B, "artifact", "disabled")],
    ];
    for (const [name, mutate] of cases) {
        const core = createObjectCore();
        try {
            seedTwoInstances(core, "ctx-1");
            let allowed = true, revoked = 0;
            const lease = core.leases.create({ dependencies: { ctxId: "ctx-1", extensionIds: ["artifact"], instanceIds: [UUID_A, UUID_B], policyScope: true }, onRevoke: () => { revoked += 1; }, revalidate: () => allowed });
            core.registry.bumpPolicyEpoch({ kind: "policy" });
            assert.equal(lease.state, "active", `${name}: active while valid`);
            allowed = false;
            mutate(core);
            assert.equal(lease.state, "committed", `${name}: committed synchronously`);
            assert.equal(lease.signal.aborted, true, `${name}: signal aborted`);
            assert.equal(lease.renew().allowed, false, `${name}: renew denied`);
            await Promise.resolve();
            assert.equal(revoked, 1, `${name}: onRevoke fired`);
        } finally { core.dispose(); }
    }
});

test("dual-side artifact.transfer online revocation aborts on disable, capability removal, and instance removal", async (t) => {
    const cases: Array<[string, (c: ReturnType<typeof createObjectCore>, disabled: string[]) => void]> = [
        ["capability-disabled", (c, d) => { d.push("artifact"); c.registry.setCapabilityStatus(UUID_B, "artifact", "disabled"); }],
        ["capability-removed", (c) => { c.registry.removeCapability(UUID_B, "artifact"); }],
        ["instance-removed", (c) => { c.registry.removeInstance(UUID_B); }],
    ];
    for (const [name, mutate] of cases) {
        const storageDir = await createTestTempDirectory(`revocation-transfer-${name}`);
        const core = createObjectCore(), writeStarted = deferred();
        const beginCalls: Array<{ leaseTtlMs?: number; operationLeaseId?: string }> = [];
        const source = makeEndpoint();
        const target = makeEndpoint({
            beginCalls,
            write: async (_i, signal) => {
                writeStarted.resolve();
                await new Promise<never>((_r, rej) => { if (signal?.aborted) rej(new Error("aborted")); else signal?.addEventListener("abort", () => rej(new Error("aborted")), { once: true }); });
                throw new Error("unreachable");
            },
        });
        const service = new ArtifactService({
            resolveEndpoint: (n) => (n === "box-a" ? source : n === "box-b" ? target : undefined),
            resolveInstanceId: (n) => (n === "box-a" ? UUID_A : n === "box-b" ? UUID_B : undefined),
            resolveInstanceName: (id) => (id === UUID_A ? "box-a" : id === UUID_B ? "box-b" : undefined),
            shareUrl: (tok) => `http://127.0.0.1/share/${tok}`, storageDir,
        });
        await service.initialize();
        t.after(async () => { core.dispose(); await service.stop(); await rm(storageDir, { force: true, recursive: true }); });
        seedTwoInstances(core, "ctx-live");
        const disabledOnB: string[] = [];
        const dispatcher = new SandboxCapabilityDispatcher({
            artifacts: new ExtensionArtifactCapabilityControl({ allowed: true, extensionId: "artifact", service }),
            leases: core.leases, registry: core.registry,
            resolveInstancePolicy: (n: string) =>
                n === "box-a" ? { controlInstances: [], instanceId: UUID_A, remoteAcl: ["box-b"] }
                    : n === "box-b" ? { controlInstances: [], disabledExtensions: disabledOnB, instanceId: UUID_B, remoteAcl: [] } : undefined,
            resolveInvocationToken: () => ({ aborted: false, scope: { ctxId: "ctx-live", entryInstance: "box-a", instance: "box-a", localOwner: false } }),
        } as never);
        const started = (await dispatcher.dispatch(
            "req-1", "artifacts.startTransfer",
            { authorityInstance: "box-a", source: { instance: "box-a", path: "./src.txt", workspace: "/ws" }, target: { instance: "box-b", path: "./out.txt", workspace: "/ws" } },
            new AbortController().signal, "tok-1",
        )) as { transfer: { transferId: string } };
        await writeStarted.promise;
        const [lease] = core.leases.listActive();
        assert.ok(lease, name);
        assert.equal(beginCalls[0]?.operationLeaseId, lease.id, name);
        mutate(core, disabledOnB);
        assert.equal(lease.signal.aborted, true, name);
        assert.equal(lease.renew().allowed, false, name);
        const terminal = await service.waitForTransfer(started.transfer.transferId);
        assert.equal(terminal.status, "cancelled", name);
        assert.equal(target.finishCalls, 0, name);
        assert.equal(target.aborted.length, 1, name);
        assert.equal(lease.state, "confirmed-stopped", name);
    }
});

test("artifact.transfer commit-point ambiguity reconciliation reports honest outcome (file & directoryArchive)", async (t) => {
    const fileDesc = (blake3: string, bytes: number): ArtifactPayloadDescriptor => ({ mediaType: "text/plain", name: "out.txt", payloadBlake3: blake3, payloadBytes: bytes, type: "file" });
    const dirSrc: ArtifactPayloadDescriptor = { entryCount: 2, logicalBytes: 42, manifestBlake3: "m".repeat(64), mediaType: "application/zstd", name: "dir", payloadBlake3: BLAKE3, payloadBytes: PAYLOAD.byteLength, type: "directoryArchive" };
    const cases: Array<{ cancel?: boolean; code?: string; desc?: ArtifactPayloadDescriptor; err: Error; name: string; probes: number; probe: () => Promise<ArtifactPayloadDescriptor>; status: "cancelled" | "completed" | "failed" }> = [
        { name: "committed-beats-cancel", cancel: true, err: new Error("transport dropped"), probes: 1, status: "completed", probe: async () => fileDesc(BLAKE3, PAYLOAD.byteLength) },
        { name: "directory-manifest-matches", cancel: true, desc: dirSrc, err: new Error("transport dropped"), probes: 1, status: "completed", probe: async () => ({ ...dirSrc, payloadBlake3: "d".repeat(64), payloadBytes: PAYLOAD.byteLength + 7 }) },
        { name: "unreachable-never-cancelled", cancel: true, code: artifactErrorCodes.transferInterrupted, err: new Error("transport dropped"), probes: 1, status: "failed", probe: async () => { throw new Error("unreachable"); } },
        { name: "mismatched-probe-cancelled", cancel: true, err: new Error("transport dropped"), probes: 1, status: "cancelled", probe: async () => fileDesc("0".repeat(64), 1) },
        { name: "definitive-skips-probe", code: "artifact.receiveStateConflict", err: createRemoteError({ code: "artifact.receiveStateConflict", message: "Conflict.", retryable: false }), probes: 0, status: "failed", probe: async () => fileDesc(BLAKE3, PAYLOAD.byteLength) },
    ];
    for (const tc of cases) {
        const storageDir = await createTestTempDirectory(`commit-reconcile-${tc.name}`);
        const core = createObjectCore();
        const lease = core.leases.create({ dependencies: { policyScope: true }, revalidate: () => true });
        const source = makeEndpoint({ descriptor: tc.desc });
        const target = makeEndpoint({ descriptor: tc.desc, finish: async () => { if (tc.cancel) await lease.revoke("revoked-after-commit"); throw tc.err; }, probe: tc.probe });
        const service = new ArtifactService({ resolveEndpoint: (n) => (n === "box-a" ? source : n === "box-b" ? target : undefined), shareUrl: (tok) => `http://127.0.0.1/share/${tok}`, storageDir });
        await service.initialize();
        t.after(async () => { core.dispose(); await service.stop(); await rm(storageDir, { force: true, recursive: true }); });
        const started = await service.startTransfer(START_REQ, "box-a", { lease });
        const terminal = await service.waitForTransfer(started.transfer.transferId);
        assert.equal(terminal.status, tc.status, tc.name);
        assert.equal(target.probeCalls, tc.probes, tc.name);
        if (tc.code !== undefined) assert.equal(terminal.failure?.code, tc.code, tc.name);
        if (tc.probes > 0 && tc.status === "completed") assert.equal(target.closedPayloads.length, 1, tc.name);
        assert.equal(lease.state, "confirmed-stopped", tc.name);
    }
});

test("guardArtifact forwards finishArtifactReceive options and operationLease RPCs", async () => {
    const finishCalls: Array<{ id: string; operationLeaseId?: string; signal?: AbortSignal }> = [];
    const raw = makeEndpoint({ finish: async (id, o) => { finishCalls.push({ id, ...o }); return { blake3: BLAKE3, bytes: PAYLOAD.byteLength, receiveId: id, targetPath: "/ws/out.txt" }; } });
    let ready = true;
    const guarded = guardArtifact(raw, () => { if (!ready) throw new Error("not-ready"); });
    const ac = new AbortController();
    await guarded.finishArtifactReceive("rcv-1", { operationLeaseId: "lease-1", signal: ac.signal });
    await guarded.renewOperationLease?.("lease-1", 500);
    await guarded.revokeOperationLease?.("lease-1");
    assert.deepEqual(finishCalls, [{ id: "rcv-1", operationLeaseId: "lease-1", signal: ac.signal }]);
    assert.deepEqual(raw.renewCalls, [{ leaseId: "lease-1", ttlMs: 500 }]);
    assert.deepEqual(raw.revokeCalls, ["lease-1"]);
    ready = false;
    await assert.rejects(() => guarded.renewOperationLease!("lease-1", 500), /not-ready/);
    await assert.rejects(() => guarded.revokeOperationLease!("lease-1"), /not-ready/);
});

test("Lease hardening: reentrant revoke, identity-safe dispose, TTL expiry, and projection-before-lease order", async () => {
    const core = createObjectCore();
    try {
        const reasons: string[] = [];
        let reentrant: Promise<void> | undefined;
        const l1 = core.leases.create({ id: "dup", dependencies: { policyScope: true }, onRevoke: (r) => { reasons.push(r); }, revalidate: () => true });
        l1.signal.addEventListener("abort", () => { reentrant = l1.revoke("second"); }, { once: true });
        const p1 = l1.revoke("first");
        assert.equal(reentrant, p1);
        await p1;
        assert.deepEqual(reasons, ["first"]);
        assert.equal(l1.revocationReason, "first");
        l1.confirmStopped();
        assert.equal(core.leases.get("dup"), undefined);
        const l2 = core.leases.create({ id: "dup", dependencies: { policyScope: true }, revalidate: () => true });
        l1.dispose();
        assert.equal(core.leases.get("dup"), l2);

        seedTwoInstances(core, "ctx-1");
        const space = { ctxId: "ctx-1", entryInstanceId: UUID_A, entryInstanceName: "box-a", kind: "context" as const };
        assert.equal(core.projection.project(space).instancesById.has(UUID_B), true);
        const projLease = core.leases.create({ dependencies: { ctxId: "ctx-1", instanceIds: [UUID_A, UUID_B], policyScope: true }, revalidate: () => core.projection.project(space).instancesById.has(UUID_B) });
        core.projection.maskInstance("ctx-1", UUID_B);
        assert.equal(projLease.state, "committed");
    } finally { core.dispose(); }

    let now = 1_000;
    const mgr = new RevocationLeaseManager(new ObjectRegistry(), { now: () => now });
    try {
        const l = mgr.create({ dependencies: { policyScope: true }, revalidate: () => true, ttlMs: 100 });
        assert.equal(l.renew(0).allowed, false);
        assert.equal(l.renew(Number.NaN).allowed, false);
        now = 1_100;
        assert.equal(l.renew(100).allowed, false);
        assert.equal(l.signal.aborted, true);
    } finally { mgr.dispose(); }
});

test("periodic lease renewal sustains long transfers and revokes when revalidate flips false", async (t) => {
    for (const flipFalse of [false, true]) {
        const storageDir = await createTestTempDirectory(`lease-renew-${flipFalse}`);
        const core = createObjectCore(), store = new ArtifactRecordStore(storageDir);
        await store.initialize();
        const beginCalls: Array<{ leaseTtlMs?: number; operationLeaseId?: string }> = [];
        let valid = true;
        const source = makeEndpoint();
        const target = makeEndpoint({
            beginCalls,
            write: async (i, signal) => {
                await new Promise<void>((res, rej) => {
                    const timer = setTimeout(() => { if (flipFalse) valid = false; else res(); }, flipFalse ? 35 : 95);
                    const fallback = flipFalse ? setTimeout(res, 180) : undefined;
                    fallback?.unref();
                    signal?.addEventListener("abort", () => { clearTimeout(timer); if (fallback) clearTimeout(fallback); rej(new Error("aborted")); }, { once: true });
                });
                return { nextOffsetBytes: i.offsetBytes + i.bytes.byteLength, receivedBytes: i.bytes.byteLength, receiveId: i.receiveId };
            },
        });
        const svc = new ArtifactTransferService({ chunkBytes: 1024, leaseRenewIntervalMs: 15, leaseTtlMs: 60, recordEvent: () => undefined, recordStore: store, resolveEndpoint: (n) => (n === "box-a" ? source : n === "box-b" ? target : undefined), terminalHistoryLimit: 16 });
        await svc.initialize();
        t.after(async () => { core.dispose(); await svc.stop(); await rm(storageDir, { force: true, recursive: true }); });
        const lease = core.leases.create({ dependencies: { policyScope: true }, revalidate: () => valid, ttlMs: 60 });
        const started = await svc.startTransfer(START_REQ, "box-a", { lease });
        const terminal = await svc.waitForTransfer(started.transfer.transferId);
        assert.equal(beginCalls[0]?.leaseTtlMs, 60);
        if (!flipFalse) {
            assert.equal(terminal.status, "completed");
            assert.ok(target.renewCalls.length >= 2);
            assert.equal(target.revokeCalls.length, 0);
        } else {
            assert.equal(terminal.status, "cancelled");
            assert.equal(target.finishCalls, 0);
            assert.deepEqual(target.revokeCalls, [lease.id]);
        }
    }
});

test("queued leased transfer becomes interrupted on restart and post-commit persist failure keeps completed", async (t) => {
    const dir1 = await createTestTempDirectory("lease-restart-queued"), store1 = new ArtifactRecordStore(dir1);
    await store1.initialize();
    const core = createObjectCore(), source = makeEndpoint(), target = makeEndpoint();
    const mkSvc = (schedule?: (task: () => void) => void) => new ArtifactTransferService({ chunkBytes: 1024, recordEvent: () => undefined, recordStore: store1, resolveEndpoint: (n) => (n === "box-a" ? source : n === "box-b" ? target : undefined), ...(schedule ? { schedule } : {}), terminalHistoryLimit: 16 });
    const svc1 = mkSvc(() => undefined);
    await svc1.initialize();
    const queued = await svc1.startTransfer(START_REQ, "box-a", { lease: core.leases.create({ dependencies: { policyScope: true }, revalidate: () => true }) });
    await svc1.stop();
    const svc2 = mkSvc();
    await svc2.initialize();
    t.after(async () => { core.dispose(); await svc2.stop(); await rm(dir1, { force: true, recursive: true }); });
    assert.equal(svc2.getTransfer(queued.transfer.transferId).status, "interrupted");
    assert.equal(target.finishCalls, 0);

    const dir2 = await createTestTempDirectory("lease-post-commit-persist"), store2 = new ArtifactRecordStore(dir2);
    await store2.initialize();
    const origPersist = store2.persistTransfer.bind(store2);
    store2.persistTransfer = async (tr) => { if (tr.record.status === "completed") throw new Error("disk full"); await origPersist(tr); };
    const lease2 = core.leases.create({ dependencies: { policyScope: true }, revalidate: () => true });
    const t2 = makeEndpoint({ finish: async (id) => { void lease2.revoke("late-revoke"); return { blake3: BLAKE3, bytes: PAYLOAD.byteLength, receiveId: id, targetPath: "/ws/out.txt" }; } });
    const svc3 = new ArtifactTransferService({ chunkBytes: 1024, recordEvent: () => undefined, recordStore: store2, resolveEndpoint: (n) => (n === "box-a" ? source : n === "box-b" ? t2 : undefined), terminalHistoryLimit: 16 });
    await svc3.initialize();
    t.after(async () => { await svc3.stop(); await rm(dir2, { force: true, recursive: true }); });
    const started = await svc3.startTransfer(START_REQ, "box-a", { lease: lease2 });
    assert.equal((await svc3.waitForTransfer(started.transfer.transferId)).status, "completed");
});

test("definitive receiveFailed skips probe, renewal expiration blocks finish, pending worker renew does not block local revalidation, and probe cleanup is bounded", async (t) => {
    const core = createObjectCore();
    t.after(() => core.dispose());

    // H1: artifact.receiveFailed with identical pre-existing destination must fail, never complete.
    {
        const dir = await createTestTempDirectory("lease-h1-receive-failed"), store = new ArtifactRecordStore(dir);
        await store.initialize();
        const source = makeEndpoint(), target = makeEndpoint({
            finish: async () => { throw createRemoteError({ code: "artifact.receiveFailed", message: "staging io failed", retryable: false }); },
            probe: async () => ({ mediaType: "text/plain", name: "out.txt", payloadBlake3: BLAKE3, payloadBytes: PAYLOAD.byteLength, type: "file" }),
        });
        const svc = new ArtifactTransferService({ chunkBytes: 1024, recordEvent: () => undefined, recordStore: store, resolveEndpoint: (n) => (n === "box-a" ? source : n === "box-b" ? target : undefined), terminalHistoryLimit: 16 });
        await svc.initialize();
        t.after(async () => { await svc.stop(); await rm(dir, { force: true, recursive: true }); });
        const tr = await svc.startTransfer(START_REQ, "box-a");
        const terminal = await svc.waitForTransfer(tr.transfer.transferId);
        assert.equal(terminal.status, "failed");
        assert.equal(terminal.failure?.code, "artifact.receiveFailed");
    }

    // H2a: worker renewal expiration during verifying prevents finishArtifactReceive from being called.
    {
        const dir = await createTestTempDirectory("lease-h2a-renew-expire"), store = new ArtifactRecordStore(dir);
        await store.initialize();
        let releaseVerify!: () => void;
        const verifyBlocked = new Promise<void>((r) => { releaseVerify = r; });
        const origPersist = store.persistTransfer.bind(store);
        store.persistTransfer = async (tr) => {
            await origPersist(tr);
            if (tr.record.status === "verifying") await verifyBlocked;
        };
        const source = makeEndpoint(), target = makeEndpoint();
        target.renewOperationLease = async () => {
            setTimeout(releaseVerify, 10);
            throw createRemoteError({ code: "worker.leaseExpired", message: "expired", retryable: false });
        };
        const svc = new ArtifactTransferService({ chunkBytes: 1024, leaseRenewIntervalMs: 10, leaseTtlMs: 50, recordEvent: () => undefined, recordStore: store, resolveEndpoint: (n) => (n === "box-a" ? source : n === "box-b" ? target : undefined), terminalHistoryLimit: 16 });
        await svc.initialize();
        t.after(async () => { releaseVerify(); await svc.stop(); await rm(dir, { force: true, recursive: true }); });
        const lease = core.leases.create({ dependencies: { policyScope: true }, revalidate: () => true, ttlMs: 50 });
        const tr = await svc.startTransfer(START_REQ, "box-a", { lease });
        const terminal = await svc.waitForTransfer(tr.transfer.transferId);
        assert.equal(terminal.status, "cancelled");
        assert.equal(target.finishCalls, 0);
    }

    // H2b: pending worker renew RPC must NOT block periodic local lease.revalidate().
    {
        const dir = await createTestTempDirectory("lease-h2b-local-reval"), store = new ArtifactRecordStore(dir);
        await store.initialize();
        let allow = true, revalCount = 0, releaseWorkerRenew!: () => void;
        const source = makeEndpoint(), target = makeEndpoint({
            write: async (i, s) => {
                await new Promise<void>((resolve, reject) => {
                    const tmr = setTimeout(resolve, 90);
                    s?.addEventListener("abort", () => { clearTimeout(tmr); reject(new Error("aborted")); }, { once: true });
                });
                return { nextOffsetBytes: i.offsetBytes + i.bytes.byteLength, receivedBytes: i.bytes.byteLength, receiveId: i.receiveId };
            },
        });
        target.renewOperationLease = async () => await new Promise<void>((r) => { releaseWorkerRenew = r; });
        const svc = new ArtifactTransferService({ chunkBytes: 1024, leaseRenewIntervalMs: 10, leaseTtlMs: 200, recordEvent: () => undefined, recordStore: store, resolveEndpoint: (n) => (n === "box-a" ? source : n === "box-b" ? target : undefined), terminalHistoryLimit: 16 });
        await svc.initialize();
        t.after(async () => { releaseWorkerRenew?.(); await svc.stop(); await rm(dir, { force: true, recursive: true }); });
        const lease = core.leases.create({ dependencies: { policyScope: true }, revalidate: () => { revalCount += 1; if (revalCount >= 3) allow = false; return allow; }, ttlMs: 200 });
        const tr = await svc.startTransfer(START_REQ, "box-a", { lease });
        const terminal = await svc.waitForTransfer(tr.transfer.transferId);
        assert.equal(terminal.status, "cancelled");
        assert.ok(revalCount >= 3);
        assert.equal(target.finishCalls, 0);
    }

    // M1: stalled closeArtifactPayload during reconciliation is bounded by commitProbeTimeoutMs so stop() settles.
    {
        const dir = await createTestTempDirectory("lease-m1-bounded-close"), store = new ArtifactRecordStore(dir);
        await store.initialize();
        let releaseClose!: () => void;
        const source = makeEndpoint(), target = makeEndpoint({
            finish: async () => { throw new Error("transport link closed"); },
            probe: async () => ({ mediaType: "text/plain", name: "out.txt", payloadBlake3: BLAKE3, payloadBytes: PAYLOAD.byteLength, type: "file" }),
        });
        target.closeArtifactPayload = async () => await new Promise<void>((r) => { releaseClose = r; });
        const svc = new ArtifactTransferService({ chunkBytes: 1024, commitProbeTimeoutMs: 40, recordEvent: () => undefined, recordStore: store, resolveEndpoint: (n) => (n === "box-a" ? source : n === "box-b" ? target : undefined), terminalHistoryLimit: 16 });
        await svc.initialize();
        t.after(async () => { releaseClose?.(); await rm(dir, { force: true, recursive: true }); });
        const tr = await svc.startTransfer(START_REQ, "box-a");
        const startedAt = Date.now();
        const terminal = await svc.waitForTransfer(tr.transfer.transferId);
        await svc.stop();
        assert.equal(terminal.status, "completed");
        assert.ok(Date.now() - startedAt < 500, "reconciliation cleanup must be bounded");
    }
});
