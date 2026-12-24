import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";

import {
    createMcpOAuthOidcDatabase,
    mcpOAuthAdapterDirectory,
    McpServer,
} from "@portable-devshell/mcp";
import {
    ControlPathHome,
    createDefaultControlConfig,
    Endpoint,
    Rpc,
    type JsonValue,
} from "@portable-devshell/shared";
import { WorkspaceEnvStore } from "../../../src/instance/env/Store.ts";
import { InstanceRegistry } from "../../../src/instance/Registry.ts";
import { createObjectCore, ownerPrincipalFromControlSubject } from "../../../src/object/Public.ts";
import { ControlRouteRegistry } from "../../../src/server/Route.ts";
import { McpControlModule } from "../../../src/server/mcp/Module.ts";
import { ControlWebSessionService } from "../../../src/server/web/auth/Session.ts";
import { ToolCallRegistryState } from "../../../src/toolcall/Registry.ts";
import { createTestTempDirectory } from "../../../../../test/TestTempDirectory.ts";

const OWNER = ownerPrincipalFromControlSubject({ id: "uid:1000", kind: "local-owner" })!;

async function seedOidcDb(
    dir: string,
    client: Record<string, unknown>,
    grantId: string,
    grant: Record<string, unknown>,
) {
    const db = createMcpOAuthOidcDatabase(dir);
    await db.prepare();
    await db.run("Client", (conn) => {
        conn.prepare(
            "INSERT INTO oidc_records (model, id, payload, expires_at) VALUES ('Client', ?, ?, NULL)",
        ).run(String(client.client_id), JSON.stringify(client));
    });
    await db.run("Grant", (conn) => {
        conn.prepare(
            "INSERT INTO oidc_records (model, id, payload, expires_at, grant_id) VALUES ('Grant', ?, ?, NULL, ?)",
        ).run(grantId, JSON.stringify(grant), grantId);
    });
    return db;
}

test("Objectified operational views cover approvals, tasks, terminals, workspace-envs, auth sessions/grants, and MCP app leases", async (t) => {
    const root = await createTestTempDirectory("operational-views");
    const core = createObjectCore();
    const worker = new Endpoint({ host: "box-a" });
    const approvalDecided: unknown[] = [];
    const terminalKilled: unknown[] = [];

    const rpcs = [
        new Rpc(worker.bind("approval"), {
            decide: (input) => {
                approvalDecided.push(input);
                return { id: "apr-1", status: "approved" };
            },
            get: (input) => ({
                id: (input as { approvalId: string }).approvalId,
                status: "pending",
            }),
            list: () => [{ id: "apr-1", status: "pending" }],
        }),
        new Rpc(worker.bind("task"), {
            getGoals: () => ({ goals: [{ ctxId: "ctx-1", goal: "ship" }], lastSeq: 3 }),
            getWaits: (input) => ({
                lastSeq: 4,
                waits: [{ ctxId: (input as { ctxId: string }).ctxId, waitId: "w-1" }],
            }),
        }),
        new Rpc(worker.bind("terminal"), {
            get: (input) => ({ ...(input as Record<string, JsonValue>), state: "running" }),
            kill: (input) => {
                terminalKilled.push(input);
                return { ...(input as Record<string, JsonValue>), state: "killed" };
            },
            list: () => [{ generation: 1, state: "running", terminalId: "term-1", version: 2 }],
        }),
    ];

    const envStore = new WorkspaceEnvStore((inst) => inst === "box-a", core.registry);
    const sessions = new ControlWebSessionService({
        auth: { mode: "token", token: "secret-admin-token" },
    });
    const rawCookie = sessions.createSessionCookie();
    const rawPair = sessions.issueMobilePairCode();

    const controlPaths = new ControlPathHome(root);
    const oauthDir = controlPaths.oauthDir;
    assert.equal(mcpOAuthAdapterDirectory(oauthDir), join(oauthDir, "adapter"));
    const oauthDb = await seedOidcDb(
        oauthDir,
        {
            client_id: "cli-client",
            client_name: "Demo Client",
            client_secret: "TOP_SECRET_CLIENT_CRED",
            grant_types: ["authorization_code"],
            redirect_uris: ["https://app.example/cb"],
        },
        "grant-1",
        {
            accountId: "owner",
            clientId: "cli-client",
            openid: { scope: "openid mcp" },
            resources: { "https://mcp.example/": { scope: "mcp" } },
        },
    );
    const webOauthDb = await seedOidcDb(
        join(oauthDir, "web"),
        {
            client_id: "web-client",
            client_name: "Standalone Web Client",
            grant_types: ["authorization_code"],
            redirect_uris: ["https://web.example/cb"],
        },
        "web-grant-1",
        { accountId: "owner", clientId: "web-client", openid: { scope: "openid web" } },
    );

    const stubCtx = {
        resolve: async () => ({}) as never,
        validateForInstance: async () => ({}) as never,
    };
    const mcpModule = new McpControlModule({
        config: createDefaultControlConfig(),
        context: stubCtx,
        controlPaths,
        endpoint: worker,
        http: {} as never,
        instances: new InstanceRegistry([]),
        toolRegistry: new ToolCallRegistryState(),
    });
    const mcpApp = new McpServer({
        context: stubCtx,
        mcpAppLeaseFile: join(root, "mcpapp-leases.json"),
        storageDir: oauthDir,
        tools: { call: async () => null },
    }).app;
    await mcpApp.initialize();
    const rawLeaseToken = await mcpApp.leases.issue("box-a", "ctx-1");
    mcpApp.presence.open("box-a", "ctx-1");
    for (const ctxId of ["ctx-1", "ctx-2"]) {
        await mcpApp.leases.issue("box-b", ctxId);
        mcpApp.presence.open("box-b", ctxId);
    }

    const routes = new ControlRouteRegistry({
        authAdmin: {
            listOAuthClients: async () =>
                (await mcpModule.listOAuthClients()) as unknown as JsonValue,
            listOAuthGrants: async () =>
                (await mcpModule.listOAuthGrants()) as unknown as JsonValue,
            listPairCodes: () => sessions.listPairCodes() as unknown as JsonValue,
            listSessions: () => sessions.listSessions() as unknown as JsonValue,
            revokeOAuthGrant: (id) => mcpModule.revokeOAuthGrant(id),
            revokePairCode: (id) => sessions.revokePairCode(id),
            revokeSession: (id) => sessions.revokeSession(id),
        },
        instanceEnvStore: envStore,
        instances: new InstanceRegistry([]),
        internalEndpoint: worker,
        mcpAppLeases: {
            list: async () => (await mcpApp.listLeases()) as unknown as JsonValue,
            revoke: (target) => mcpApp.revokeLease(target),
        },
        objectCore: core,
        overview: { read: async () => ({}) as never },
        shutdown() {},
    });
    t.after(async () => {
        routes.dispose();
        sessions.stop();
        await mcpModule.stop();
        await mcpApp.close();
        for (const rpc of rpcs) rpc.close();
        worker.close();
        core.dispose();
        await rm(root, { force: true, recursive: true });
    });

    for (const sub of ["approvals", "tasks", "terminals"] as const) {
        core.registry.upsertControlObject(
            `/instances/box-a/${sub}`,
            `instance.${sub}`,
            "active",
            "state",
        );
    }
    const inv = <T = JsonValue>(path: string, method: string, input: JsonValue = {}) =>
        core.dispatcher.invoke(OWNER, path, method, input) as Promise<T>;

    // 1. Instance operational objects
    for (const [path, method, input, expected] of [
        ["/instances/box-a/approvals", "list", {}, [{ id: "apr-1", status: "pending" }]],
        [
            "/instances/box-a/approvals",
            "get",
            { approvalId: "apr-1" },
            { id: "apr-1", status: "pending" },
        ],
        [
            "/instances/box-a/approvals",
            "decide",
            { approvalId: "apr-1", decision: "approve" },
            { id: "apr-1", status: "approved" },
        ],
        [
            "/instances/box-a/tasks",
            "getGoals",
            {},
            { goals: [{ ctxId: "ctx-1", goal: "ship" }], lastSeq: 3 },
        ],
        [
            "/instances/box-a/tasks",
            "getWaits",
            { ctxId: "ctx-1" },
            { lastSeq: 4, waits: [{ ctxId: "ctx-1", waitId: "w-1" }] },
        ],
        [
            "/instances/box-a/terminals",
            "list",
            {},
            [{ generation: 1, state: "running", terminalId: "term-1", version: 2 }],
        ],
        [
            "/instances/box-a/terminals",
            "kill",
            { generation: 1, terminalId: "term-1", version: 2 },
            { generation: 1, state: "killed", terminalId: "term-1", version: 2 },
        ],
    ] as const) {
        assert.deepEqual(await inv(path, method, input as JsonValue), expected);
    }
    assert.deepEqual([approvalDecided.length, terminalKilled.length], [1, 1]);

    // 2. /instances/workspace-envs
    await inv("/instances/workspace-envs", "set", {
        environments: [{ instance: "box-b", workspace: "/srv/b" }],
        instance: "box-a",
        workspace: root,
    });
    const envs = await inv<Array<{ instance: string }>>("/instances/workspace-envs", "list");
    assert.deepEqual(
        envs.map((e) => e.instance),
        ["box-a"],
    );
    await inv("/instances/workspace-envs", "delete", { instance: "box-a", workspace: root });
    assert.deepEqual(await inv("/instances/workspace-envs", "list"), []);

    // 3. /control/auth sessions, pair codes, and OAuth clients/grants (no secret leaks)
    const listedSessions = await inv<Array<{ id: string }>>("/control/auth", "listSessions");
    assert.equal(listedSessions.length, 1);
    assert.equal(rawCookie.includes(listedSessions[0]!.id), false);
    assert.deepEqual(await inv("/control/auth", "revokeSession", { id: listedSessions[0]!.id }), {
        id: listedSessions[0]!.id,
        revoked: true,
    });
    assert.deepEqual(await inv("/control/auth", "listSessions"), []);

    const listedPairs = await inv<Array<{ id: string }>>("/control/auth", "listPairCodes");
    assert.equal(listedPairs.length, 1);
    assert.notEqual(listedPairs[0]!.id, rawPair.code);
    assert.deepEqual(await inv("/control/auth", "revokePairCode", { id: listedPairs[0]!.id }), {
        id: listedPairs[0]!.id,
        revoked: true,
    });

    const clients = await inv<Array<{ clientId: string }>>("/control/auth", "listOAuthClients");
    assert.deepEqual(
        clients.map((c) => c.clientId),
        ["cli-client", "web-client"],
    );
    assert.equal(JSON.stringify(clients).includes("TOP_SECRET_CLIENT_CRED"), false);

    const grants = await inv<Array<{ grantId: string }>>("/control/auth", "listOAuthGrants");
    assert.deepEqual(
        grants.map((g) => g.grantId),
        ["grant-1", "web-grant-1"],
    );
    assert.deepEqual(
        await inv("/control/auth", "revokeOAuthGrant", { grantId: "nonexistent-grant" }),
        { grantId: "nonexistent-grant", revoked: false },
    );
    assert.deepEqual([oauthDb.revocationsSince(0), webOauthDb.revocationsSince(0)], [[], []]);
    for (const grantId of ["grant-1", "web-grant-1"]) {
        assert.deepEqual(await inv("/control/auth", "revokeOAuthGrant", { grantId }), {
            grantId,
            revoked: true,
        });
    }
    assert.deepEqual(await inv("/control/auth", "listOAuthGrants"), []);
    assert.deepEqual(await inv("/control/auth", "revokeOAuthGrant", { grantId: "grant-1" }), {
        grantId: "grant-1",
        revoked: false,
    });

    // 4. /debug/leases mcpAppLeases list & scoped revoke
    const appLeases = await inv<Array<{ ctxId: string; instance: string }>>(
        "/debug/leases",
        "mcpAppLeases",
    );
    assert.equal(appLeases.length, 3);
    assert.equal(JSON.stringify(appLeases).includes(rawLeaseToken), false);
    assert.deepEqual(
        await inv("/debug/leases", "revokeMcpAppLease", { ctxId: "ctx-1", instance: "box-a" }),
        { count: 1, revoked: true },
    );
    assert.deepEqual(
        [mcpApp.presence.has("box-a", "ctx-1"), mcpApp.presence.has("box-b", "ctx-1")],
        [false, true],
    );
    assert.deepEqual(await inv("/debug/leases", "revokeMcpAppLease", { instance: "box-b" }), {
        count: 2,
        revoked: true,
    });
    assert.deepEqual(
        [mcpApp.presence.has("box-b", "ctx-1"), mcpApp.presence.has("box-b", "ctx-2")],
        [false, false],
    );
    assert.deepEqual(await inv("/debug/leases", "mcpAppLeases"), []);

    // 5. /debug/runtime#get
    const rt = await inv<{
        arch: string;
        nodeVersion: string;
        pid: number;
        platform: string;
        system: { cpuCount: number; memoryTotalBytes: number } | null;
    }>("/debug/runtime", "get");
    assert.deepEqual(
        [rt.pid, rt.platform, rt.arch, rt.nodeVersion],
        [process.pid, process.platform, process.arch, process.version],
    );
    assert.ok(rt.system && rt.system.cpuCount >= 1 && rt.system.memoryTotalBytes > 0);
});
