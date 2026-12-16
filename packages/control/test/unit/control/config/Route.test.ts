import assert from "node:assert/strict";
import test from "node:test";

import { ConfigChangeHub } from "../../../../src/config/change/Config.ts";
import { createConfigRouteModule } from "../../../../src/config/Route.ts";
import { buildApplyResult } from "../../../../src/config/engine/Result.ts";
import { ControlServerConfig } from "../../../../src/server/Config.ts";
import { normalizeConfigDraft } from "@portable-devshell/shared";

test("config route keeps legacy get while snapshot carries revision", async () => {
    const view = { restartControlRequired: false };
    const changes = new ConfigChangeHub();
    changes.publish(["control.logLevel"]);
    const module = createConfigRouteModule(
        {
            getConfigView: () => view as never,
        } as never,
        changes,
    );
    const get = module.operations.find((entry) => entry.name === "get");
    const snapshot = module.operations.find(
        (entry) => entry.name === "snapshot",
    );
    if (get === undefined || snapshot === undefined)
        throw new Error("config read routes are missing");

    assert.deepEqual(
        await get.handle({ id: "get", name: "get" }, {} as never),
        view,
    );
    assert.deepEqual(
        await snapshot.handle(
            { id: "snapshot", name: "snapshot" },
            {} as never,
        ),
        { revision: 1, view },
    );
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

test("config mutation routes require Owner authority across all Owner channels", async () => {
    const changes = new ConfigChangeHub();
    const updates: string[] = [];
    const module = createConfigRouteModule(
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
        changes,
    );
    const updateOp = module.operations.find((entry) => entry.name === "update")!;

    for (const kind of ["local-owner", "web-session", "bearer", "oauth2", "pair-code"]) {
        await updateOp.handle(
            { id: `u-${kind}`, name: "update", payload: {} },
            { subject: { id: `sub-${kind}`, kind } } as never,
        );
    }
    assert.equal(updates.length, 5);

    for (const subject of [undefined, { id: "x", kind: "remote-client" }]) {
        await assert.rejects(
            async () =>
                await updateOp.handle(
                    { id: "deny", name: "update", payload: {} },
                    { subject } as never,
                ),
            (error: unknown) =>
                typeof error === "object" &&
                error !== null &&
                (error as { code?: unknown }).code === "control.ownerAccessDenied",
        );
    }
});
