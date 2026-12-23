import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import test from "node:test";

import type { MessageStream } from "@portable-devshell/shared";
import { createTestObjectRegistry } from "../../support/ObjectRegistry.ts";

import { ArtifactService } from "../../../src/artifact/Service.ts";
import { createConfigControlObject } from "../../../src/config/Route.ts";
import { createContextControlObject } from "../../../src/context/Route.ts";
import { createExtensionControlObject } from "../../../src/extension/manager/Endpoint.ts";
import { attachObjectChangeStream, ObjectRegistry } from "../../../src/object/Public.ts";
import { createInstanceConfigControlObject } from "../../../src/instance/Route.ts";
import { createTestTempDirectory } from "../../../../../test/TestTempDirectory.ts";

const tick = async () => await new Promise<void>((resolve) => setImmediate(resolve));

test("Artifact stream replay emits a gap for a cursor from the previous Control process", () => {
    const quota = { maxAgeMs: 60_000, maxBytes: 1024 * 1024, maxEntries: 8 };
    const oldReg = new ObjectRegistry();
    const old = oldReg.stream("/artifacts/events", "stream", "old-run", quota);
    old.append("artifact.shareCreated", "info", { instance: "alpha" });
    const nextReg = new ObjectRegistry();
    const next = nextReg.stream("/artifacts/events", "stream", "next-run", quota);
    assert.equal(next.read({ fromSeq: old.headSeq + 1 }).gap, true);
    assert.equal(next.read({ fromSeq: 1 }).gap, false);
    next.append("artifact.shareCreated", "info", { instance: "alpha" });
    assert.equal(next.read({ fromSeq: 2 }).gap, false);
    assert.equal(next.read({ fromSeq: 3 }).gap, true);
    oldReg.dispose();
    nextReg.dispose();
});

test("all four Control subscriptions end remote streams after send failure", async () => {
    const cases = [
        {
            name: "config",
            create: () => {
                const registry = new ObjectRegistry();
                return {
                    route: createConfigControlObject({ getConfigView: () => ({}) } as never, {
                        get revision() {
                            return registry.revision;
                        },
                        subscribe: (stream, fromRevision) =>
                            attachObjectChangeStream(
                                stream,
                                registry,
                                fromRevision,
                                (change) => change.kind === "config",
                                (change) => ({ paths: ["system.test"], revision: change.revision }),
                            ),
                    }),
                    publish: () => registry.notify("config", { paths: ["system.test"] }, "/config"),
                };
            },
        },
        {
            name: "context",
            create: () => {
                const objectRegistry = new ObjectRegistry();
                return {
                    route: createContextControlObject({ registry: { objectRegistry } } as never),
                    publish: () =>
                        objectRegistry.notify("context", { ctxIds: ["ctx"] }, "/contexts"),
                };
            },
        },
        {
            name: "extension",
            create: () => {
                const objectRegistry = new ObjectRegistry();
                return {
                    route: createExtensionControlObject(
                        {} as never,
                        { objectRegistry, snapshot: async () => ({}) } as never,
                    ),
                    publish: () =>
                        objectRegistry.notify(
                            "extension",
                            { extensionIds: ["extension.test"] },
                            "/extensions",
                        ),
                };
            },
        },
        {
            name: "instance",
            create: () => {
                const objectRegistry = new ObjectRegistry();
                return {
                    route: createInstanceConfigControlObject({ objectRegistry } as never),
                    publish: () => objectRegistry.notify("instance", "registry"),
                };
            },
        },
    ];
    for (const scenario of cases) {
        const { route, publish } = scenario.create();
        const handle = route.subscribe;
        assert.ok(handle, `${scenario.name}: missing subscription`);
        let failSend = false,
            sent = 0,
            closed = 0;
        const stream = {
            async send() {
                sent += 1;
                if (failSend) throw new Error("send failed");
            },
            async close() {
                closed += 1;
            },
            onClose: () => () => undefined,
            onCancel: () => () => undefined,
        } as unknown as MessageStream;
        let settled = false;
        const pending = Promise.resolve(
            handle(
                stream,
                {
                    id: "test",
                    name: "subscribe",
                    payload: { fromRevision: 1 },
                } as never,
                { subject: { id: "local", kind: "local-owner" } } as never,
            ),
        ).then(() => {
            settled = true;
        });
        await tick();
        assert.equal(settled, false, `${scenario.name}: subscription should stay open`);
        failSend = true;
        publish();
        await pending;
        assert.equal(closed, 1, `${scenario.name}: remote close missing`);
        failSend = false;
        const afterFailure = sent;
        publish();
        await tick();
        assert.equal(sent, afterFailure, `${scenario.name}: failed producer should stay detached`);
    }
});

test("ObjectRegistry delivers nested changes in replay order", (t) => {
    const registry = createTestObjectRegistry(t);
    registry.onChange((change) => {
        if (change.kind === "config") registry.notify("instance", "config");
    });
    const live: number[] = [];
    registry.onChange((change) => live.push(change.revision));
    registry.notify("config", { paths: ["instances"] });
    assert.deepEqual(live, [1, 2]);
    assert.deepEqual(
        live,
        registry.readChangesSince(1).changes.map((change) => change.revision),
    );
});

test("ObjectRegistry gap-recovers future cursors after process restart", () => {
    const registry = new ObjectRegistry();
    registry.notify("config", { paths: ["control.test"] }, "/config");
    registry.notify("extension", { extensionIds: ["extension.test"] }, "/extensions");
    registry.notify("instance", "registry");
    assert.equal(registry.readChangesSince(21).kind, "gap");
    assert.equal(registry.readChangesSince(4).kind, "events");
    registry.dispose();
});

test("Artifact service stops a live remote subscription before leaving its stream handler", async (t) => {
    const storageDir = await createTestTempDirectory("artifact-subscription-retirement");
    t.after(async () => await rm(storageDir, { recursive: true, force: true }));
    const service = new ArtifactService({
        objectRegistry: createTestObjectRegistry(t),
        storageDir,
        resolveEndpoint: () => undefined,
        shareUrl: (token) => `https://example.invalid/${token}`,
    });
    let closes = 0;
    const stream = {
        async send() {},
        async close() {
            closes += 1;
        },
        onClose: () => () => undefined,
        onCancel: () => () => undefined,
    } as unknown as MessageStream;
    await service.initialize();
    try {
        const serving = service.subscribe(stream, 1);
        await tick();
        await service.stop();
        await serving;
        await tick();
        assert.equal(closes, 1);
    } finally {
        await service.stop();
    }
});
