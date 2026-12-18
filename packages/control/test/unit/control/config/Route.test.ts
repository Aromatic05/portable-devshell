import assert from "node:assert/strict";
import test from "node:test";

import { createConfigControlObject } from "../../../../src/config/Route.ts";
import { buildApplyResult } from "../../../../src/config/engine/Result.ts";
import { ControlServerConfig } from "../../../../src/server/Config.ts";
import {
    createObjectCore,
    createObjectRouteModule,
    registerControlObjects,
} from "../../../../src/object/Public.ts";
import { normalizeConfigDraft } from "@portable-devshell/shared";

test("config route keeps legacy get while snapshot carries revision", async () => {
    const view = { restartControlRequired: false };
    const revision = 1;
    const spec = createConfigControlObject(
        {
            getConfigView: () => view as never,
        } as never,
        {
            get revision() {
                return revision;
            },
            subscribe: () => undefined,
        },
    );
    const handle = { definitionId: spec.definition.id, objectId: spec.objectId, path: "/config" };
    const ctx = { signal: new AbortController().signal };

    assert.deepEqual(await spec.handler(handle, "get", null, ctx), view);
    assert.deepEqual(await spec.handler(handle, "snapshot", null, ctx), { revision: 1, view });
});

test("network config changes mark restartControlRequired and do not hot-apply", async () => {
    const previous = normalizeConfigDraft({
        network: { direct: false, mode: "legacy" },
    });
    const next = normalizeConfigDraft({
        network: {
            direct: true,
            listenHost: "0.0.0.0",
            listenPort: 17890,
            mode: "unified",
        },
        mcp: { listenHost: "0.0.0.0", listenPort: 17890 },
        web: {
            auth: "token",
            enabled: true,
            listenHost: "0.0.0.0",
            listenPort: 17890,
            token: "a".repeat(32),
        },
    });
    const result = buildApplyResult(
        previous,
        next,
        [{ kind: "network.updated", target: "network" }],
        false,
    );
    assert.equal(result.restartControlRequired, true);
    assert.ok(result.affectedListeners.includes("0.0.0.0:17890"));

    const serverConfig = new ControlServerConfig({
        mcp: {} as never,
        replaceHttpRoutes: async () => undefined,
        transport: {} as never,
        web: {} as never,
    });
    const hotApplied = await serverConfig.apply(previous, next, {
        instanceAuth: false,
        mcp: false,
        network: true,
        web: false,
    });
    assert.equal(hotApplied, false);
});

test("config mutation routes require Owner authority across all Owner channels", async (t) => {
    const updates: string[] = [];
    const core = createObjectCore();
    t.after(() => core.dispose());
    const spec = createConfigControlObject(
        {
            getConfigView: () => ({}),
            updateConfig: async () => {
                updates.push("update");
                return {};
            },
            updateMcpConfig: async () => ({}),
            updateWebConfig: async () => ({}),
            validateConfigDraft: () => ({}),
        } as never,
        {
            get revision() {
                return core.registry.revision;
            },
            subscribe: () => undefined,
        },
    );
    const registered = registerControlObjects(core, [spec]);
    t.after(registered.dispose);
    const objectPort = createObjectRouteModule({ objectCore: core });
    const invokeOp = objectPort.operations.find((entry) => entry.name === "invoke")!;

    for (const kind of ["local-owner", "web-session", "bearer", "oauth2", "pair-code"]) {
        await invokeOp.handle(
            {
                id: `u-${kind}`,
                name: "invoke",
                payload: { input: {}, method: "update", path: "/config" },
            },
            { subject: { id: `sub-${kind}`, kind } } as never,
        );
    }
    assert.equal(updates.length, 5);

    for (const subject of [undefined, { id: "x", kind: "remote-client" }]) {
        await assert.rejects(
            async () =>
                await invokeOp.handle(
                    {
                        id: "deny",
                        name: "invoke",
                        payload: { input: {}, method: "update", path: "/config" },
                    },
                    { subject } as never,
                ),
            (error: unknown) =>
                typeof error === "object" &&
                error !== null &&
                (error as { code?: unknown }).code === "control.ownerAccessDenied",
        );
    }
});
