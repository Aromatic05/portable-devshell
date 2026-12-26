import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
    artifactErrorCodes,
    createRemoteError,
    type ArtifactPayloadDescriptor,
    type WorkerArtifactApi,
} from "@portable-devshell/shared";
import { guardArtifact } from "../../../../core/src/instance/runtime/execution/capability/artifact/Guard.ts";
import { createTestTempDirectory } from "../../../../../test/TestTempDirectory.ts";
import { ArtifactRecordStore } from "../../../src/artifact/RecordStore.ts";
import { ArtifactService } from "../../../src/artifact/Service.ts";
import { ArtifactTransferService } from "../../../src/artifact/Transfer.ts";
import { ExtensionArtifactCapabilityControl } from "../../../src/extension/api/cap/artifact/index.ts";
import { SandboxCapabilityDispatcher } from "../../../src/extension/sandbox/bridge/CapabilityDispatcher.ts";
import {
    createObjectCore,
    ObjectRegistry,
    RevocationLeaseManager,
} from "../../../src/object/Public.ts";
import { ControlHttpServer } from "../../../src/server/http/index.ts";
import { ControlWebRuntime } from "../../../src/server/web/Runtime.ts";
import { UUID_A, UUID_B, deferred, upsertBox } from "./ObjectTestHarness.js";
import { createTestObjectRegistry } from "../../support/ObjectRegistry.ts";

const PAYLOAD = new TextEncoder().encode("lease-transfer-payload"),
    BLAKE3 = "b".repeat(64);
const START_REQ = {
    operation: "start" as const,
    sourcePath: "./src.txt",
    sourceWorkspace: "/ws",
    targetInstance: "box-b",
    targetPath: "./out.txt",
    targetWorkspace: "/ws",
};

function makeEndpoint(
    opts: {
        beginCalls?: Array<{ leaseTtlMs?: number; operationLeaseId?: string }>;
        descriptor?: ArtifactPayloadDescriptor;
        finish?: (
            id: string,
            o?: { operationLeaseId?: string; signal?: AbortSignal },
        ) => Promise<{ blake3: string; bytes: number; receiveId: string; targetPath: string }>;
        probe?: () => Promise<ArtifactPayloadDescriptor>;
        write?: (
            i: { bytes: Uint8Array; offsetBytes: number; receiveId: string },
            s?: AbortSignal,
        ) => Promise<{ nextOffsetBytes: number; receivedBytes: number; receiveId: string }>;
    } = {},
) {
    const aborted: string[] = [],
        closedPayloads: string[] = [],
        renewCalls: Array<{ leaseId: string; ttlMs: number }> = [],
        revokeCalls: string[] = [];
    let seq = 0;
    const desc: ArtifactPayloadDescriptor = opts.descriptor ?? {
        mediaType: "text/plain",
        name: "src.txt",
        payloadBlake3: BLAKE3,
        payloadBytes: PAYLOAD.byteLength,
        type: "file",
    };
    const ep: WorkerArtifactApi & {
        aborted: string[];
        closedPayloads: string[];
        finishCalls: number;
        probeCalls: number;
        renewCalls: Array<{ leaseId: string; ttlMs: number }>;
        revokeCalls: string[];
    } = {
        aborted,
        closedPayloads,
        finishCalls: 0,
        probeCalls: 0,
        renewCalls,
        revokeCalls,
        abortArtifactReceive: async (id) => {
            aborted.push(id);
        },
        beginArtifactReceive: async (i) => {
            opts.beginCalls?.push({
                ...(i.leaseTtlMs !== undefined ? { leaseTtlMs: i.leaseTtlMs } : {}),
                ...(i.operationLeaseId !== undefined
                    ? { operationLeaseId: i.operationLeaseId }
                    : {}),
            });
            return { nextOffsetBytes: 0, receiveId: `rcv-${++seq}` };
        },
        closeArtifactPayload: async (id) => {
            closedPayloads.push(id);
        },
        commitDirectory: async () => {
            throw new Error("unused");
        },
        finishArtifactReceive: async (id, o) => {
            ep.finishCalls += 1;
            return opts.finish
                ? await opts.finish(id, o)
                : {
                      blake3: desc.payloadBlake3,
                      bytes: desc.payloadBytes,
                      receiveId: id,
                      targetPath: "/ws/out.txt",
                  };
        },
        inspectDirectory: async () => undefined,
        listDirectories: async () => [],
        openArtifactPayload: async (i) =>
            opts.probe
                ? ((ep.probeCalls += 1),
                  {
                      descriptor: await opts.probe(),
                      expiresAtMs: i.expiresAtMs,
                      payloadId: `probe-${++seq}`,
                  })
                : { descriptor: desc, expiresAtMs: i.expiresAtMs, payloadId: `src-${++seq}` },
        readArtifactPayload: async ({ maxBytes, offsetBytes, payloadId }) => {
            const bytes = PAYLOAD.subarray(offsetBytes, offsetBytes + maxBytes),
                nextOffsetBytes = offsetBytes + bytes.byteLength;
            return {
                bytes,
                eof: nextOffsetBytes >= PAYLOAD.byteLength,
                nextOffsetBytes,
                offsetBytes,
                payloadId,
                returnedBytes: bytes.byteLength,
                totalBytes: PAYLOAD.byteLength,
            };
        },
        renewOperationLease: async (leaseId, ttlMs) => {
            renewCalls.push({ leaseId, ttlMs });
        },
        retainText: async () => {
            throw new Error("unused");
        },
        revokeOperationLease: async (leaseId) => {
            revokeCalls.push(leaseId);
        },
        writeArtifactReceive: async (i, s) =>
            opts.write
                ? await opts.write(i, s)
                : {
                      nextOffsetBytes: i.offsetBytes + i.bytes.byteLength,
                      receivedBytes: i.bytes.byteLength,
                      receiveId: i.receiveId,
                  },
    };
    return ep;
}
function seedTwo(core: ReturnType<typeof createObjectCore>, ctxId: string) {
    upsertBox(core, UUID_A, "box-a", {
        caps: ["artifact"],
        provider: "local",
        remoteAcl: ["box-b"],
    });
    upsertBox(core, UUID_B, "box-b", { caps: ["artifact"], provider: "ssh" });
    core.registry.upsertContext({ ctxId, entryInstanceId: UUID_A });
}
async function setupTransferSvc(
    t: TestContext,
    source: WorkerArtifactApi,
    target: WorkerArtifactApi,
    opts: Partial<ConstructorParameters<typeof ArtifactTransferService>[0]> = {},
) {
    const registry = new ObjectRegistry();
    const store = new ArtifactRecordStore(registry);
    const svc = new ArtifactTransferService({
        chunkBytes: 1024,
        recordEvent: () => undefined,
        recordStore: store,
        resolveEndpoint: (n) => (n === "box-a" ? source : n === "box-b" ? target : undefined),
        terminalHistoryLimit: 16,
        ...opts,
    });
    await svc.initialize();
    t.after(async () => {
        await svc.stop();
        registry.dispose();
    });
    return { store, svc };
}

test("RevocationLease 3-state transitions, renewal denial, reentrant revoke, identity-safe dispose, TTL expiry, and projection order", async (t) => {
    const core = createObjectCore();
    try {
        const gate = deferred(),
            reasons: string[] = [];
        const lease = core.leases.create({
            dependencies: { policyScope: true },
            onRevoke: async (r) => {
                reasons.push(r);
                await gate.promise;
            },
            revalidate: () => true,
            ttlMs: 5_000,
        });
        assert.deepEqual(
            [lease.state, lease.renew().allowed, core.leases.list().length],
            ["active", true, 1],
        );
        const revoking = lease.revoke("policy-changed");
        assert.deepEqual(
            [lease.state, lease.signal.aborted, lease.renew().allowed],
            ["committed", true, false],
        );
        gate.resolve();
        await revoking;
        lease.dispose();
        assert.deepEqual(
            [reasons, lease.state, core.leases.list().length],
            [["policy-changed"], "confirmed-stopped", 0],
        );

        let valid = true;
        const lease2 = core.leases.create({
            dependencies: { policyScope: true },
            revalidate: () => valid,
        });
        assert.equal(lease2.renew(1_000).allowed, true);
        valid = false;
        assert.deepEqual(
            [lease2.renew(1_000).allowed, lease2.signal.aborted, lease2.state],
            [false, true, "committed"],
        );

        const r2: string[] = [];
        let reentrant: Promise<void> | undefined;
        const l1 = core.leases.create({
            id: "dup",
            dependencies: { policyScope: true },
            onRevoke: (r) => {
                r2.push(r);
            },
            revalidate: () => true,
        });
        l1.signal.addEventListener(
            "abort",
            () => {
                reentrant = l1.revoke("second");
            },
            { once: true },
        );
        const p1 = l1.revoke("first");
        assert.equal(reentrant, p1);
        await p1;
        l1.dispose();
        assert.deepEqual([r2, l1.revocationReason], [["first"], "first"]);
        const l2 = core.leases.create({
            id: "dup",
            dependencies: { policyScope: true },
            revalidate: () => true,
        });
        l1.dispose();
        assert.equal(
            core.leases.list().some((e) => e.id === l2.id),
            true,
        );

        seedTwo(core, "ctx-1");
        const space = {
            ctxId: "ctx-1",
            entryInstanceId: UUID_A,
            entryInstanceName: "box-a",
            kind: "context" as const,
        };
        const projLease = core.leases.create({
            dependencies: { ctxId: "ctx-1", instanceIds: [UUID_A, UUID_B], policyScope: true },
            revalidate: () => core.projection.project(space).instancesById.has(UUID_B),
        });
        core.registry.upsertContext({
            ctxId: "ctx-1",
            entryInstanceId: UUID_A,
            maskedInstanceIds: [UUID_B],
        });
        assert.equal(projLease.state, "committed");
    } finally {
        core.dispose();
    }
    let now = 1_000;
    const mgr = new RevocationLeaseManager(createTestObjectRegistry(t), { now: () => now });
    try {
        const l = mgr.create({
            dependencies: { policyScope: true },
            revalidate: () => true,
            ttlMs: 100,
        });
        assert.deepEqual([l.renew(0).allowed, l.renew(Number.NaN).allowed], [false, false]);
        now = 1_100;
        assert.deepEqual([l.renew(100).allowed, l.signal.aborted], [false, true]);
    } finally {
        mgr.dispose();
    }
});

test("RevocationLeaseManager triggers on ObjectRegistry mutations and dual-side artifact.transfer revokes online", async (t) => {
    for (const [name, mutate] of [
        [
            "context-removed",
            (c: ReturnType<typeof createObjectCore>) => c.registry.removeContext("ctx-1"),
        ],
        [
            "mask",
            (c: ReturnType<typeof createObjectCore>) =>
                c.registry.upsertContext({
                    ctxId: "ctx-1",
                    entryInstanceId: UUID_A,
                    maskedInstanceIds: [UUID_B],
                }),
        ],
        [
            "policy",
            (c: ReturnType<typeof createObjectCore>) =>
                c.registry.bumpPolicyEpoch({ kind: "policy" }),
        ],
        [
            "capability-disabled",
            (c: ReturnType<typeof createObjectCore>) =>
                c.registry.upsertCapability({
                    capabilityId: "artifact",
                    definitionId: "artifact",
                    instanceId: UUID_B,
                    status: "disabled",
                }),
        ],
    ] as const) {
        const core = createObjectCore();
        try {
            seedTwo(core, "ctx-1");
            let allowed = true,
                revoked = 0;
            const lease = core.leases.create({
                dependencies: {
                    ctxId: "ctx-1",
                    extensionIds: ["artifact"],
                    instanceIds: [UUID_A, UUID_B],
                    policyScope: true,
                },
                onRevoke: () => {
                    revoked += 1;
                },
                revalidate: () => allowed,
            });
            core.registry.bumpPolicyEpoch({ kind: "policy" });
            assert.equal(lease.state, "active", name);
            allowed = false;
            mutate(core);
            assert.deepEqual(
                [lease.state, lease.signal.aborted, lease.renew().allowed],
                ["committed", true, false],
                name,
            );
            await Promise.resolve();
            assert.equal(revoked, 1, name);
        } finally {
            core.dispose();
        }
    }

    for (const [name, mutate] of [
        [
            "capability-disabled",
            (c: ReturnType<typeof createObjectCore>, d: string[]) => {
                d.push("artifact");
                c.registry.upsertCapability({
                    capabilityId: "artifact",
                    definitionId: "artifact",
                    instanceId: UUID_B,
                    status: "disabled",
                });
            },
        ],
        [
            "capability-removed",
            (c: ReturnType<typeof createObjectCore>) => {
                c.registry.removeCapability(UUID_B, "artifact");
            },
        ],
        [
            "instance-removed",
            (c: ReturnType<typeof createObjectCore>) => {
                c.registry.removeInstance(UUID_B);
            },
        ],
    ] as const) {
        const storageDir = await createTestTempDirectory(`rev-xfer-${name}`),
            core = createObjectCore(),
            writeStarted = deferred(),
            beginCalls: Array<{ leaseTtlMs?: number; operationLeaseId?: string }> = [];
        const source = makeEndpoint(),
            target = makeEndpoint({
                beginCalls,
                write: async (_i, sig) => {
                    writeStarted.resolve();
                    await new Promise<never>((_r, rej) => {
                        if (sig?.aborted) rej(new Error("aborted"));
                        else
                            sig?.addEventListener("abort", () => rej(new Error("aborted")), {
                                once: true,
                            });
                    });
                    throw new Error("unreachable");
                },
            });
        const service = new ArtifactService({
            objectRegistry: core.registry,
            resolveEndpoint: (n) => (n === "box-a" ? source : n === "box-b" ? target : undefined),
            resolveInstanceId: (n) => (n === "box-a" ? UUID_A : n === "box-b" ? UUID_B : undefined),
            resolveInstanceName: (id) =>
                id === UUID_A ? "box-a" : id === UUID_B ? "box-b" : undefined,
            shareUrl: (tok) => `http://127.0.0.1/share/${tok}`,
            storageDir,
        });
        await service.initialize();
        t.after(async () => {
            await service.stop();
            core.dispose();
            await rm(storageDir, { force: true, recursive: true });
        });
        seedTwo(core, "ctx-live");
        const disabledOnB: string[] = [];
        const dispatcher = new SandboxCapabilityDispatcher({
            artifacts: new ExtensionArtifactCapabilityControl({
                allowed: true,
                extensionId: "artifact",
                service,
            }),
            leases: core.leases,
            registry: core.registry,
            resolveInstancePolicy: (n: string) =>
                n === "box-a"
                    ? { controlInstances: [], instanceId: UUID_A, remoteAcl: ["box-b"] }
                    : n === "box-b"
                      ? {
                            controlInstances: [],
                            disabledExtensions: disabledOnB,
                            instanceId: UUID_B,
                            remoteAcl: [],
                        }
                      : undefined,
            resolveInvocationToken: () => ({
                aborted: false,
                scope: {
                    ctxId: "ctx-live",
                    entryInstance: "box-a",
                    instance: "box-a",
                    localOwner: false,
                },
            }),
        } as never);
        const started = (await dispatcher.dispatch(
            "req-1",
            "artifacts.startTransfer",
            {
                authorityInstance: "box-a",
                source: { instance: "box-a", path: "./src.txt", workspace: "/ws" },
                target: { instance: "box-b", path: "./out.txt", workspace: "/ws" },
            },
            new AbortController().signal,
            "tok-1",
        )) as { transfer: { transferId: string } };
        await writeStarted.promise;
        const [leaseInfo] = core.leases.list();
        assert.ok(leaseInfo && beginCalls[0]?.operationLeaseId === leaseInfo.id, name);
        mutate(core, disabledOnB);
        assert.deepEqual(
            [
                (await service.waitForTransfer(started.transfer.transferId)).status,
                target.finishCalls,
                target.aborted.length,
                core.leases.list().length,
            ],
            ["cancelled", 0, 1, 0],
            name,
        );
    }
});

test("commit-point ambiguity reconciliation & guardArtifact forwarding", async (t) => {
    const fileDesc = (blake3: string, bytes: number): ArtifactPayloadDescriptor => ({
        mediaType: "text/plain",
        name: "out.txt",
        payloadBlake3: blake3,
        payloadBytes: bytes,
        type: "file",
    });
    const dirSrc: ArtifactPayloadDescriptor = {
        entryCount: 2,
        logicalBytes: 42,
        manifestBlake3: "m".repeat(64),
        mediaType: "application/zstd",
        name: "dir",
        payloadBlake3: BLAKE3,
        payloadBytes: PAYLOAD.byteLength,
        type: "directoryArchive",
    };
    for (const tc of [
        {
            name: "committed-beats-cancel",
            cancel: true,
            err: new Error("dropped"),
            probes: 1,
            status: "completed",
            probe: async () => fileDesc(BLAKE3, PAYLOAD.byteLength),
        },
        {
            name: "directory-manifest-matches",
            cancel: true,
            desc: dirSrc,
            err: new Error("dropped"),
            probes: 1,
            status: "completed",
            probe: async () => ({
                ...dirSrc,
                payloadBlake3: "d".repeat(64),
                payloadBytes: PAYLOAD.byteLength + 7,
            }),
        },
        {
            name: "unreachable-never-cancelled",
            cancel: true,
            code: artifactErrorCodes.transferInterrupted,
            err: new Error("dropped"),
            probes: 1,
            status: "failed",
            probe: async () => {
                throw new Error("unreachable");
            },
        },
        {
            name: "mismatched-probe-cancelled",
            cancel: true,
            err: new Error("dropped"),
            probes: 1,
            status: "cancelled",
            probe: async () => fileDesc("0".repeat(64), 1),
        },
        {
            name: "definitive-conflict",
            code: "artifact.receiveStateConflict",
            err: createRemoteError({
                code: "artifact.receiveStateConflict",
                message: "Conflict.",
                retryable: false,
            }),
            probes: 0,
            status: "failed",
            probe: async () => fileDesc(BLAKE3, PAYLOAD.byteLength),
        },
        {
            name: "definitive-receiveFailed",
            code: "artifact.receiveFailed",
            err: createRemoteError({
                code: "artifact.receiveFailed",
                message: "staging io failed",
                retryable: false,
            }),
            probes: 0,
            status: "failed",
            probe: async () => fileDesc(BLAKE3, PAYLOAD.byteLength),
        },
    ] as const) {
        const core = createObjectCore(),
            lease = core.leases.create({
                dependencies: { policyScope: true },
                revalidate: () => true,
            });
        const target = makeEndpoint({
            descriptor: tc.desc,
            finish: async () => {
                if ("cancel" in tc) await lease.revoke("revoked-after-commit");
                throw tc.err;
            },
            probe: tc.probe,
        });
        const { svc } = await setupTransferSvc(t, makeEndpoint({ descriptor: tc.desc }), target);
        t.after(() => core.dispose());
        const terminal = await svc.waitForTransfer(
            (await svc.startTransfer(START_REQ, "box-a", { lease })).transfer.transferId,
        );
        assert.deepEqual(
            [terminal.status, target.probeCalls, lease.state],
            [tc.status, tc.probes, "confirmed-stopped"],
            tc.name,
        );
        if ("code" in tc) assert.equal(terminal.failure?.code, tc.code, tc.name);
        if (tc.probes > 0 && tc.status === "completed")
            assert.equal(target.closedPayloads.length, 1, tc.name);
    }

    const finishCalls: Array<{ id: string; operationLeaseId?: string; signal?: AbortSignal }> = [];
    const raw = makeEndpoint({
        finish: async (id, o) => {
            finishCalls.push({ id, ...o });
            return {
                blake3: BLAKE3,
                bytes: PAYLOAD.byteLength,
                receiveId: id,
                targetPath: "/ws/out.txt",
            };
        },
    });
    let ready = true;
    const guarded = guardArtifact(raw, () => {
            if (!ready) throw new Error("not-ready");
        }),
        ac = new AbortController();
    await guarded.finishArtifactReceive("rcv-1", {
        operationLeaseId: "lease-1",
        signal: ac.signal,
    });
    await guarded.renewOperationLease?.("lease-1", 500);
    await guarded.revokeOperationLease?.("lease-1");
    assert.deepEqual(
        [finishCalls, raw.renewCalls, raw.revokeCalls],
        [
            [{ id: "rcv-1", operationLeaseId: "lease-1", signal: ac.signal }],
            [{ leaseId: "lease-1", ttlMs: 500 }],
            ["lease-1"],
        ],
    );
    ready = false;
    await assert.rejects(() => guarded.renewOperationLease!("lease-1", 500), /not-ready/);
    await assert.rejects(() => guarded.revokeOperationLease!("lease-1"), /not-ready/);
});

async function setupDirectSwitch(t: TestContext) {
    t.mock.timers.enable({ apis: ["setInterval"] });
    const core = createObjectCore();
    t.after(() => core.dispose());
    const revalidate = t.mock.fn(() => true);
    const lease = core.leases.create({ dependencies: { policyScope: true }, revalidate });
    const beginCalls: Array<{ operationLeaseId?: string }> = [];
    const source = makeEndpoint(),
        target = makeEndpoint({ beginCalls });
    target.openArtifactDirectReceive = async ({ expiresAtMs }) => ({
        expiresAtMs,
        nextOffsetBytes: 0,
        receiverId: "direct",
        urls: ["https://target.test"],
    });
    target.closeArtifactDirectReceive = async () => {};
    source.pushArtifactPayloadDirect = async () => {
        throw new Error("direct path unavailable");
    };
    const { svc } = await setupTransferSvc(t, source, target, {
        directTransfer: true,
        leaseRenewIntervalMs: 10,
    });
    const run = async () => {
        const { transfer } = await svc.startTransfer(START_REQ, "box-a", { lease });
        return svc.waitForTransfer(transfer.transferId);
    };
    return { beginCalls, lease, revalidate, run, source, target };
}

test("direct switch renews locally between abort and begin and resumes worker renewal on relay", async (t) => {
    const { beginCalls, lease, revalidate, run, target } = await setupDirectSwitch(t);
    const { abortArtifactReceive, renewOperationLease, writeArtifactReceive } = target;
    target.renewOperationLease = async (id, ttl) => {
        if (beginCalls.length === target.aborted.length)
            throw createRemoteError({
                code: "worker.leaseExpired",
                message: "no receive",
                retryable: false,
            });
        await renewOperationLease!(id, ttl);
    };
    target.abortArtifactReceive = async (id) => {
        await abortArtifactReceive(id);
        t.mock.timers.tick(10);
    };
    target.writeArtifactReceive = async (input) => {
        t.mock.timers.tick(10);
        return writeArtifactReceive(input);
    };
    assert.equal((await run()).status, "completed");
    assert.equal(revalidate.mock.callCount(), 2);
    assert.deepEqual(target.aborted, ["rcv-1"]);
    assert.deepEqual(
        beginCalls.map((i) => i.operationLeaseId),
        [lease.id, lease.id],
    );
    assert.deepEqual(
        target.renewCalls.map((i) => i.leaseId),
        [lease.id],
    );
    assert.deepEqual(target.revokeCalls, []);
});

test("direct switch waits for an in-flight renewal and cancels on actual expiry", async (t) => {
    const { beginCalls, lease, run, source, target } = await setupDirectSwitch(t);
    const renewal = deferred();
    target.renewOperationLease = async () => {
        await renewal.promise;
        throw createRemoteError({
            code: "worker.leaseExpired",
            message: "expired",
            retryable: false,
        });
    };
    source.pushArtifactPayloadDirect = async () => {
        t.mock.timers.tick(10);
        throw new Error("direct path unavailable");
    };
    const done = run();
    await setImmediate();
    assert.equal(beginCalls.length, 1);
    assert.deepEqual(target.aborted, []);
    renewal.resolve();
    assert.equal((await done).status, "cancelled");
    assert.deepEqual(target.revokeCalls, [lease.id]);
    assert.deepEqual(target.aborted, ["rcv-1"]);
    assert.equal(beginCalls.length, 1);
    assert.equal(target.finishCalls, 0);
});

test("direct lease expiry is not retried as a relay transfer", async (t) => {
    const { beginCalls, run, source, target } = await setupDirectSwitch(t);
    source.pushArtifactPayloadDirect = async () => {
        throw createRemoteError({
            code: "artifact.leaseExpired",
            message: "expired",
            retryable: false,
        });
    };
    assert.equal((await run()).failure?.code, "artifact.leaseExpired");
    assert.equal(beginCalls.length, 1);
    assert.equal(target.finishCalls, 0);
});

test("periodic lease renewal, restart interruption, persist-failure preservation, renew-expiry gate, non-blocking revalidation, and bounded probe close", async (t) => {
    const core = createObjectCore();
    t.after(() => core.dispose());
    const run = async (
        svc: ArtifactTransferService,
        lease?: ReturnType<typeof core.leases.create>,
    ) =>
        svc.waitForTransfer(
            (await svc.startTransfer(START_REQ, "box-a", lease ? { lease } : {})).transfer
                .transferId,
        );
    const delayWrite =
        (ms: number, onTick?: () => void, fallbackMs?: number) =>
        async (
            i: { bytes: Uint8Array; offsetBytes: number; receiveId: string },
            sig?: AbortSignal,
        ) => {
            await new Promise<void>((res, rej) => {
                const tmr = setTimeout(() => {
                        if (onTick) onTick();
                        else res();
                    }, ms),
                    fb = fallbackMs ? setTimeout(res, fallbackMs) : undefined;
                fb?.unref();
                sig?.addEventListener(
                    "abort",
                    () => {
                        clearTimeout(tmr);
                        if (fb) clearTimeout(fb);
                        rej(new Error("aborted"));
                    },
                    { once: true },
                );
            });
            return {
                nextOffsetBytes: i.offsetBytes + i.bytes.byteLength,
                receivedBytes: i.bytes.byteLength,
                receiveId: i.receiveId,
            };
        };
    for (const flipFalse of [false, true]) {
        const beginCalls: Array<{ leaseTtlMs?: number; operationLeaseId?: string }> = [];
        let valid = true;
        const target = makeEndpoint({
            beginCalls,
            write: delayWrite(
                flipFalse ? 35 : 95,
                flipFalse
                    ? () => {
                          valid = false;
                      }
                    : undefined,
                flipFalse ? 180 : undefined,
            ),
        });
        const { svc } = await setupTransferSvc(t, makeEndpoint(), target, {
            leaseRenewIntervalMs: 15,
            leaseTtlMs: 60,
        });
        const lease = core.leases.create({
                dependencies: { policyScope: true },
                revalidate: () => valid,
                ttlMs: 60,
            }),
            term = await run(svc, lease);
        assert.equal(beginCalls[0]?.leaseTtlMs, 60);
        if (!flipFalse)
            assert.ok(
                term.status === "completed" &&
                    target.renewCalls.length >= 2 &&
                    target.revokeCalls.length === 0,
            );
        else
            assert.deepEqual(
                [term.status, target.finishCalls, target.revokeCalls],
                ["cancelled", 0, [lease.id]],
            );
    }

    const tRestart = makeEndpoint(),
        { store: s1, svc: svc1 } = await setupTransferSvc(t, makeEndpoint(), tRestart, {
            schedule: () => undefined,
        });
    const q = await svc1.startTransfer(START_REQ, "box-a", {
        lease: core.leases.create({ dependencies: { policyScope: true }, revalidate: () => true }),
    });
    await svc1.stop();
    const svc2 = new ArtifactTransferService({
        chunkBytes: 1024,
        recordEvent: () => undefined,
        recordStore: s1,
        resolveEndpoint: (n) =>
            n === "box-a" ? makeEndpoint() : n === "box-b" ? tRestart : undefined,
        terminalHistoryLimit: 16,
    });
    await svc2.initialize();
    assert.deepEqual(
        [svc2.getTransfer(q.transfer.transferId).status, tRestart.finishCalls],
        ["interrupted", 0],
    );
    await svc2.stop();

    const lease2 = core.leases.create({
        dependencies: { policyScope: true },
        revalidate: () => true,
    });
    const t2 = makeEndpoint({
        finish: async (id) => {
            void lease2.revoke("late");
            return {
                blake3: BLAKE3,
                bytes: PAYLOAD.byteLength,
                receiveId: id,
                targetPath: "/ws/out.txt",
            };
        },
    });
    const { store: s2, svc: svc3 } = await setupTransferSvc(t, makeEndpoint(), t2),
        origP2 = s2.persistTransfer.bind(s2);
    s2.persistTransfer = async (tr) => {
        if (tr.record.status === "completed") throw new Error("disk full");
        await origP2(tr);
    };
    assert.equal((await run(svc3, lease2)).status, "completed");

    const gate = deferred(),
        tExp = makeEndpoint();
    tExp.renewOperationLease = async () => {
        setTimeout(gate.resolve, 10);
        throw createRemoteError({
            code: "worker.leaseExpired",
            message: "expired",
            retryable: false,
        });
    };
    const { store: s3, svc: svc4 } = await setupTransferSvc(t, makeEndpoint(), tExp, {
            leaseRenewIntervalMs: 10,
            leaseTtlMs: 50,
        }),
        origP3 = s3.persistTransfer.bind(s3);
    s3.persistTransfer = async (tr) => {
        await origP3(tr);
        if (tr.record.status === "verifying") await gate.promise;
    };
    t.after(() => gate.resolve());
    assert.deepEqual(
        [
            (
                await run(
                    svc4,
                    core.leases.create({
                        dependencies: { policyScope: true },
                        revalidate: () => true,
                        ttlMs: 50,
                    }),
                )
            ).status,
            tExp.finishCalls,
        ],
        ["cancelled", 0],
    );

    let allow = true,
        revalCount = 0;
    const releaseRenew = deferred(),
        tReval = makeEndpoint({ write: delayWrite(90) });
    tReval.renewOperationLease = async () => await releaseRenew.promise;
    const { svc: svc5 } = await setupTransferSvc(t, makeEndpoint(), tReval, {
        leaseRenewIntervalMs: 10,
        leaseTtlMs: 200,
    });
    t.after(() => releaseRenew.resolve());
    assert.ok(
        (
            await run(
                svc5,
                core.leases.create({
                    dependencies: { policyScope: true },
                    revalidate: () => {
                        revalCount += 1;
                        if (revalCount >= 3) allow = false;
                        return allow;
                    },
                    ttlMs: 200,
                }),
            )
        ).status === "cancelled" &&
            revalCount >= 3 &&
            tReval.finishCalls === 0,
    );

    const releaseClose = deferred(),
        tClose = makeEndpoint({
            finish: async () => {
                throw new Error("link closed");
            },
            probe: async () => ({
                mediaType: "text/plain",
                name: "out.txt",
                payloadBlake3: BLAKE3,
                payloadBytes: PAYLOAD.byteLength,
                type: "file",
            }),
        });
    tClose.closeArtifactPayload = async () => await releaseClose.promise;
    const { svc: svc6 } = await setupTransferSvc(t, makeEndpoint(), tClose, {
        commitProbeTimeoutMs: 40,
    });
    t.after(() => releaseClose.resolve());
    const t0 = Date.now(),
        termClose = await run(svc6);
    await svc6.stop();
    assert.ok(termClose.status === "completed" && Date.now() - t0 < 500);
});

test("ControlWebRuntime session revocation bumps ObjectRegistry policyEpoch and revokes active leases", async (t) => {
    const dir = await createTestTempDirectory("web-revocation-lease");
    const core = createObjectCore();
    const http = new ControlHttpServer();
    const httpLease = http.acquire({ listenHost: "127.0.0.1", listenPort: 0 });
    const web = new ControlWebRuntime({
        config: {
            mcp: { enabled: false, listenHost: "127.0.0.1", listenPort: 0, oauth2: {} },
            web: { auth: { mode: "none" }, enabled: true, listenHost: "127.0.0.1", listenPort: 0 },
        } as never,
        extensions: {
            acquireRegistration: async () => {
                throw new Error("unused");
            },
            generationDirectory: () => dir,
            listDeclarations: () => [],
        } as never,
        http,
        mcp: {
            oauthApproval: {} as never,
            oauthResource: () => {
                throw new Error("unused");
            },
        },
        oauthDirectory: dir,
        objectRegistry: core.registry,
    });
    t.after(async () => {
        await web.listener?.close();
        web.stop();
        await http.close();
        core.dispose();
        await rm(dir, { force: true, recursive: true });
    });

    await web.listener!.start(() => undefined);
    await web.startHost();
    const addr = httpLease.address;
    assert.ok(addr && typeof addr === "object");
    const res = await fetch(`http://127.0.0.1:${addr.port}/web/session`, { method: "POST" });
    assert.equal(res.status, 200);
    const [session] = web.listSessions();
    assert.ok(session);
    const lease = core.leases.create({
        dependencies: { policyScope: true },
        revalidate: () => web.listSessions().some((s) => s.id === session.id),
    });
    assert.equal(lease.state, "active");
    assert.equal(web.revokeSession(session.id), true);
    assert.equal(lease.state, "committed");
});
