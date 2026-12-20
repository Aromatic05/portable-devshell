import assert from "node:assert/strict";
import test from "node:test";

import {
    createConfigControlObject,
    createConfigSectionControlObjects,
} from "../../../../src/config/Route.ts";
import { ConfigRegistry } from "../../../../src/config/domain/Registry.ts";
import { buildApplyResult } from "../../../../src/config/engine/Result.ts";
import { ControlServerConfig } from "../../../../src/server/Config.ts";
import {
    createObjectCore,
    createObjectRouteModule,
    registerControlObjects,
} from "../../../../src/object/Public.ts";
import { normalizeConfigDraft, type JsonValue } from "@portable-devshell/shared";
import { createEditorHarness } from "./EditorHarness.ts";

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

test("MCP and Web section updates share the root batch editor and strict validation", async (t) => {
    const h = createEditorHarness({ noopPreflight: true });
    const core = createObjectCore();
    t.after(() => core.dispose());
    const root = createConfigControlObject(h.editor, { revision: 0, subscribe: () => undefined });
    assert.deepEqual(
        root.definition.methods.filter((m) => m.mutating).map((m) => m.name),
        ["update"],
    );
    const registered = registerControlObjects(core, [
        root,
        ...createConfigSectionControlObjects(h.editor),
    ]);
    t.after(registered.dispose);
    const port = createObjectRouteModule({ objectCore: core });
    const invoke = port.operations.find((op) => op.name === "invoke")!;
    const update = async (path: string, input: JsonValue) =>
        invoke.handle({ id: path, name: "invoke", payload: { input, method: "update", path } }, {
            subject: { id: "owner", kind: "local-owner" },
        } as never);

    await assert.rejects(update("/config", { patch: { enabled: true } }), {
        code: "control.configInvalid",
        details: { fieldPath: "patch", issueCode: "config.field.unknown", phase: "parse" },
    });
    await assert.rejects(update("/config/mcp", { patch: { enabled: false } }), {
        code: "control.configInvalid",
        details: { fieldPath: "mcp.patch", issueCode: "config.field.unknown", phase: "parse" },
    });
    await assert.rejects(
        update("/config", { mcp: { enabled: false }, web: { listenPort: "bad" } }),
        {
            code: "control.configInvalid",
            details: {
                fieldPath: "web.listenPort",
                issueCode: "config.type.integer",
                phase: "parse",
            },
        },
    );
    assert.equal(h.writes.length, 0);
    assert.equal(h.config.mcp.enabled, true);

    await update("/config/mcp", { enabled: false });
    await update("/config/web", { enabled: true, listenPort: 17892 });
    assert.equal(h.writes.length, 2);
    assert.equal(h.config.mcp.enabled, false);
    assert.equal(h.config.web.listenPort, 17892);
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

test("config sections support /config/network.update and /config/extensions/<id> CRUD", async (t) => {
    const core = createObjectCore();
    t.after(() => core.dispose());
    const patches: Array<Readonly<Record<string, unknown>>> = [];
    const registry = new ConfigRegistry([
        {
            defaultValue: { enabled: true },
            id: "demo",
            owner: { extensionId: "demo", generation: "gen-1", kind: "extension" },
            schema: {
                additionalProperties: false,
                properties: { enabled: { type: "boolean" } },
                required: ["enabled"],
                type: "object",
            },
        },
    ]);
    core.registry.ensureState("/config/extensions/demo", "config.extension", null, "sqlite");
    const specs = createConfigSectionControlObjects(
        {
            mutationRunner: {
                runExclusive: (op) => core.registry.withResourceLock("config.toml", op),
            },
            getConfigView: () => ({ network: { direct: true } }),
            updateConfig: async () => ({}),
            updateCorePaths: async (patch) => {
                patches.push(patch);
            },
            validateConfigDraft: () => ({}),
        },
        registry,
        undefined,
        core.registry,
    );
    const registered = registerControlObjects(core, specs);
    t.after(registered.dispose);
    const objectPort = createObjectRouteModule({ objectCore: core });
    const invokeOp = objectPort.operations.find((entry) => entry.name === "invoke")!;
    const ownerCtx = { subject: { id: "owner", kind: "local-owner" } } as never;

    await invokeOp.handle(
        {
            id: "net-u",
            name: "invoke",
            payload: { input: { direct: false }, method: "update", path: "/config/network" },
        },
        ownerCtx,
    );
    assert.deepEqual(patches, [{ "network.direct": false }]);

    assert.deepEqual(
        await invokeOp.handle(
            {
                id: "ext-get",
                name: "invoke",
                payload: { method: "get", path: "/config/extensions/demo" },
            },
            ownerCtx,
        ),
        { enabled: true },
    );
    assert.deepEqual(
        await invokeOp.handle(
            {
                id: "ext-val",
                name: "invoke",
                payload: {
                    input: { enabled: false },
                    method: "validate",
                    path: "/config/extensions/demo",
                },
            },
            ownerCtx,
        ),
        { valid: true, value: { enabled: false } },
    );
    await assert.rejects(
        async () =>
            await invokeOp.handle(
                {
                    id: "ext-bad",
                    name: "invoke",
                    payload: {
                        input: { enabled: "nope" },
                        method: "validate",
                        path: "/config/extensions/demo",
                    },
                },
                ownerCtx,
            ),
    );
    const changes: unknown[] = [];
    t.after(
        core.registry.onChange((event) => {
            if (event.kind === "config") changes.push(event.detail);
        }),
    );
    const update = (enabled: boolean) =>
        invokeOp.handle(
            {
                id: `ext-upd-${enabled}`,
                name: "invoke",
                payload: { input: { enabled }, method: "update", path: "/config/extensions/demo" },
            },
            ownerCtx,
        );
    assert.deepEqual(await Promise.all([update(false), update(true)]), [
        { enabled: false },
        { enabled: true },
    ]);
    assert.deepEqual(changes, [{ paths: ["demo.enabled"] }, { paths: ["demo.enabled"] }]);
    assert.deepEqual(
        await invokeOp.handle(
            {
                id: "ext-get2",
                name: "invoke",
                payload: { method: "get", path: "/config/extensions/demo" },
            },
            ownerCtx,
        ),
        { enabled: true },
    );
});
