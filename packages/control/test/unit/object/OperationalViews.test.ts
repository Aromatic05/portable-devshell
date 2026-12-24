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

test("Objectified operational views cover approvals, tasks, terminals, workspace-envs, auth sessions/grants, and MCP app leases", async (t) => {
    const root = await createTestTempDirectory("operational-views");
    const objectCore = createObjectCore();
    const worker = new Endpoint({ host: "box-a" });
    const internal = worker;

    const approvalDecided: unknown[] = [];
    const terminalKilled: unknown[] = [];
    const approvalRpc = new Rpc(worker.bind("approval"), {
        decide: (input) => {
            approvalDecided.push(input);
            return { id: "apr-1", status: "approved" };
        },
        get: (input) => ({ id: (input as { approvalId: string }).approvalId, status: "pending" }),
        list: () => [{ id: "apr-1", status: "pending" }],
    });
    const taskRpc = new Rpc(worker.bind("task"), {
        getGoals: () => ({ goals: [{ ctxId: "ctx-1", goal: "ship" }], lastSeq: 3 }),
        getWaits: (input) => ({
            lastSeq: 4,
            waits: [{ ctxId: (input as { ctxId: string }).ctxId, waitId: "w-1" }],
        }),
    });
    const terminalRpc = new Rpc(worker.bind("terminal"), {
        get: (input) => ({
            ...(input as Record<string, JsonValue>),
            state: "running",
        }),
        kill: (input) => {
            terminalKilled.push(input);
            return { ...(input as Record<string, JsonValue>), state: "killed" };
        },
        list: () => [{ generation: 1, state: "running", terminalId: "term-1", version: 2 }],
    });

    const envStore = new WorkspaceEnvStore((inst) => inst === "box-a", objectCore.registry);
    const sessions = new ControlWebSessionService({
        auth: { mode: "token", token: "secret-admin-token" },
    });
    const rawCookie = sessions.createSessionCookie();
    const rawPair = sessions.issueMobilePairCode();

    const controlPaths = new ControlPathHome(root);
    const oauthDir = controlPaths.oauthDir;
    assert.equal(mcpOAuthAdapterDirectory(oauthDir), join(oauthDir, "adapter"));
    const oauthDb = createMcpOAuthOidcDatabase(oauthDir);
    await oauthDb.prepare();
    await oauthDb.run("Client", (db) => {
        db.prepare(
            "INSERT INTO oidc_records (model, id, payload, expires_at) VALUES ('Client', ?, ?, NULL)",
        ).run(
            "cli-client",
            JSON.stringify({
                client_id: "cli-client",
                client_name: "Demo Client",
                client_secret: "TOP_SECRET_CLIENT_CRED",
                grant_types: ["authorization_code"],
                redirect_uris: ["https://app.example/cb"],
            }),
        );
    });
    await oauthDb.run("Grant", (db) => {
        db.prepare(
            "INSERT INTO oidc_records (model, id, payload, expires_at, grant_id) VALUES ('Grant', ?, ?, NULL, ?)",
        ).run(
            "grant-1",
            JSON.stringify({
                accountId: "owner",
                clientId: "cli-client",
                openid: { scope: "openid mcp" },
                resources: { "https://mcp.example/": { scope: "mcp" } },
            }),
            "grant-1",
        );
    });
    // Also populate standalone Web OAuth2 DB (<oauthDir>/web/adapter/oidc.sqlite3)
    const webOauthDb = createMcpOAuthOidcDatabase(join(oauthDir, "web"));
    await webOauthDb.prepare();
    await webOauthDb.run("Client", (db) => {
        db.prepare(
            "INSERT INTO oidc_records (model, id, payload, expires_at) VALUES ('Client', ?, ?, NULL)",
        ).run(
            "web-client",
            JSON.stringify({
                client_id: "web-client",
                client_name: "Standalone Web Client",
                grant_types: ["authorization_code"],
                redirect_uris: ["https://web.example/cb"],
            }),
        );
    });
    await webOauthDb.run("Grant", (db) => {
        db.prepare(
            "INSERT INTO oidc_records (model, id, payload, expires_at, grant_id) VALUES ('Grant', ?, ?, NULL, ?)",
        ).run(
            "web-grant-1",
            JSON.stringify({
                accountId: "owner",
                clientId: "web-client",
                openid: { scope: "openid web" },
            }),
            "web-grant-1",
        );
    });

    // Verify McpControlModule reads/revokes the real <oauthDir>/adapter/oidc.sqlite3 database
    const mcpModule = new McpControlModule({
        config: createDefaultControlConfig(),
        context: {
            resolve: async () => ({}) as never,
            validateForInstance: async () => ({}) as never,
        },
        controlPaths,
        endpoint: internal,
        http: {} as never,
        instances: new InstanceRegistry([]),
        toolRegistry: new ToolCallRegistryState(),
    });

    const mcpServer = new McpServer({
        context: {
            resolve: async () => ({}) as never,
            validateForInstance: async () => ({}) as never,
        },
        mcpAppLeaseFile: join(root, "mcpapp-leases.json"),
        storageDir: oauthDir,
        tools: { call: async () => null },
    });
    const mcpApp = mcpServer.app;
    await mcpApp.initialize();
    const rawLeaseToken = await mcpApp.leases.issue("box-a", "ctx-1");
    mcpApp.presence.open("box-a", "ctx-1");
    await mcpApp.leases.issue("box-b", "ctx-1");
    mcpApp.presence.open("box-b", "ctx-1");
    await mcpApp.leases.issue("box-b", "ctx-2");
    mcpApp.presence.open("box-b", "ctx-2");

    const routes = new ControlRouteRegistry({
        authAdmin: {
            listOAuthClients: async () =>
                (await mcpModule.listOAuthClients()) as unknown as JsonValue,
            listOAuthGrants: async () =>
                (await mcpModule.listOAuthGrants()) as unknown as JsonValue,
            listPairCodes: () => sessions.listPairCodes() as unknown as JsonValue,
            listSessions: () => sessions.listSessions() as unknown as JsonValue,
            revokeOAuthGrant: (grantId) => mcpModule.revokeOAuthGrant(grantId),
            revokePairCode: (id) => sessions.revokePairCode(id),
            revokeSession: (id) => sessions.revokeSession(id),
        },
        instanceEnvStore: envStore,
        instances: new InstanceRegistry([]),
        internalEndpoint: internal,
        mcpAppLeases: {
            list: async () => (await mcpApp.listLeases()) as unknown as JsonValue,
            revoke: (target) => mcpApp.revokeLease(target),
        },
        objectCore,
        overview: { read: async () => ({}) as never },
        shutdown() {},
    });

    t.after(async () => {
        routes.dispose();
        sessions.stop();
        await mcpModule.stop();
        await mcpApp.close();
        approvalRpc.close();
        taskRpc.close();
        terminalRpc.close();
        worker.close();
        objectCore.dispose();
        await rm(root, { force: true, recursive: true });
    });

    for (const [sub, def] of [
        ["approvals", "instance.approvals"],
        ["tasks", "instance.tasks"],
        ["terminals", "instance.terminals"],
    ] as const) {
        objectCore.registry.upsertControlObject(`/instances/box-a/${sub}`, def, "active", "state");
    }

    // 1. Instance operational objects
    assert.deepEqual(
        await objectCore.dispatcher.invoke(OWNER, "/instances/box-a/approvals", "list", {}),
        [{ id: "apr-1", status: "pending" }],
    );
    assert.deepEqual(
        await objectCore.dispatcher.invoke(OWNER, "/instances/box-a/approvals", "get", {
            approvalId: "apr-1",
        }),
        { id: "apr-1", status: "pending" },
    );
    assert.deepEqual(
        await objectCore.dispatcher.invoke(OWNER, "/instances/box-a/approvals", "decide", {
            approvalId: "apr-1",
            decision: "approve",
        }),
        { id: "apr-1", status: "approved" },
    );
    assert.equal(approvalDecided.length, 1);

    assert.deepEqual(
        await objectCore.dispatcher.invoke(OWNER, "/instances/box-a/tasks", "getGoals", {}),
        { goals: [{ ctxId: "ctx-1", goal: "ship" }], lastSeq: 3 },
    );
    assert.deepEqual(
        await objectCore.dispatcher.invoke(OWNER, "/instances/box-a/tasks", "getWaits", {
            ctxId: "ctx-1",
        }),
        { lastSeq: 4, waits: [{ ctxId: "ctx-1", waitId: "w-1" }] },
    );

    assert.deepEqual(
        await objectCore.dispatcher.invoke(OWNER, "/instances/box-a/terminals", "list", {}),
        [{ generation: 1, state: "running", terminalId: "term-1", version: 2 }],
    );
    assert.deepEqual(
        await objectCore.dispatcher.invoke(OWNER, "/instances/box-a/terminals", "kill", {
            generation: 1,
            terminalId: "term-1",
            version: 2,
        }),
        { generation: 1, state: "killed", terminalId: "term-1", version: 2 },
    );
    assert.equal(terminalKilled.length, 1);

    // 2. /instances/workspace-envs object methods
    await objectCore.dispatcher.invoke(OWNER, "/instances/workspace-envs", "set", {
        environments: [{ instance: "box-b", workspace: "/srv/b" }],
        instance: "box-a",
        workspace: root,
    });
    const envs = (await objectCore.dispatcher.invoke(
        OWNER,
        "/instances/workspace-envs",
        "list",
        {},
    )) as Array<{ instance: string; workspace: string }>;
    assert.equal(envs.length, 1);
    assert.equal(envs[0]?.instance, "box-a");
    await objectCore.dispatcher.invoke(OWNER, "/instances/workspace-envs", "delete", {
        instance: "box-a",
        workspace: root,
    });
    assert.deepEqual(
        await objectCore.dispatcher.invoke(OWNER, "/instances/workspace-envs", "list", {}),
        [],
    );

    // 3. /control/auth web sessions, pair codes, and OAuth clients/grants (NEVER leaking secrets)
    const listedSessions = (await objectCore.dispatcher.invoke(
        OWNER,
        "/control/auth",
        "listSessions",
        {},
    )) as Array<{ expiresAt: string; id: string }>;
    assert.equal(listedSessions.length, 1);
    assert.equal(rawCookie.includes(listedSessions[0]!.id), false);
    assert.deepEqual(
        await objectCore.dispatcher.invoke(OWNER, "/control/auth", "revokeSession", {
            id: listedSessions[0]!.id,
        }),
        { id: listedSessions[0]!.id, revoked: true },
    );
    assert.deepEqual(
        await objectCore.dispatcher.invoke(OWNER, "/control/auth", "listSessions", {}),
        [],
    );

    const listedPairs = (await objectCore.dispatcher.invoke(
        OWNER,
        "/control/auth",
        "listPairCodes",
        {},
    )) as Array<{ expiresAt: string; id: string }>;
    assert.equal(listedPairs.length, 1);
    assert.notEqual(listedPairs[0]!.id, rawPair.code);
    assert.deepEqual(
        await objectCore.dispatcher.invoke(OWNER, "/control/auth", "revokePairCode", {
            id: listedPairs[0]!.id,
        }),
        { id: listedPairs[0]!.id, revoked: true },
    );

    const clients = (await objectCore.dispatcher.invoke(
        OWNER,
        "/control/auth",
        "listOAuthClients",
        {},
    )) as Array<{ clientId: string; clientName?: string }>;
    assert.deepEqual(
        clients.map((c) => c.clientId),
        ["cli-client", "web-client"],
    );
    assert.equal(JSON.stringify(clients).includes("TOP_SECRET_CLIENT_CRED"), false);

    const grants = (await objectCore.dispatcher.invoke(
        OWNER,
        "/control/auth",
        "listOAuthGrants",
        {},
    )) as Array<{ grantId: string; scope?: string }>;
    assert.deepEqual(
        grants.map((g) => g.grantId),
        ["grant-1", "web-grant-1"],
    );
    // Revoking a non-existent grant returns revoked: false and does not pollute revoked_grants
    assert.deepEqual(
        await objectCore.dispatcher.invoke(OWNER, "/control/auth", "revokeOAuthGrant", {
            grantId: "nonexistent-grant",
        }),
        { grantId: "nonexistent-grant", revoked: false },
    );
    assert.deepEqual(oauthDb.revocationsSince(0), []);
    assert.deepEqual(webOauthDb.revocationsSince(0), []);

    assert.deepEqual(
        await objectCore.dispatcher.invoke(OWNER, "/control/auth", "revokeOAuthGrant", {
            grantId: "grant-1",
        }),
        { grantId: "grant-1", revoked: true },
    );
    assert.deepEqual(
        await objectCore.dispatcher.invoke(OWNER, "/control/auth", "revokeOAuthGrant", {
            grantId: "web-grant-1",
        }),
        { grantId: "web-grant-1", revoked: true },
    );
    assert.deepEqual(
        await objectCore.dispatcher.invoke(OWNER, "/control/auth", "listOAuthGrants", {}),
        [],
    );
    // Second revoke of already-revoked grant returns false
    assert.deepEqual(
        await objectCore.dispatcher.invoke(OWNER, "/control/auth", "revokeOAuthGrant", {
            grantId: "grant-1",
        }),
        { grantId: "grant-1", revoked: false },
    );

    // 4. /debug/leases mcpAppLeases list & scoped revoke (NEVER leaking token/hashes)
    const appLeases = (await objectCore.dispatcher.invoke(
        OWNER,
        "/debug/leases",
        "mcpAppLeases",
        {},
    )) as Array<{ ctxId: string; instance: string; tokenCount: number }>;
    assert.equal(appLeases.length, 3);
    assert.equal(JSON.stringify(appLeases).includes(rawLeaseToken), false);
    // Revoking { instance: "box-a", ctxId: "ctx-1" } preserves box-b presence & leases for ctx-1
    assert.deepEqual(
        await objectCore.dispatcher.invoke(OWNER, "/debug/leases", "revokeMcpAppLease", {
            ctxId: "ctx-1",
            instance: "box-a",
        }),
        { count: 1, revoked: true },
    );
    assert.equal(mcpApp.presence.has("box-a", "ctx-1"), false);
    assert.equal(mcpApp.presence.has("box-b", "ctx-1"), true);
    // Revoking { instance: "box-b" } without ctxId tears down all box-b leases & presence
    assert.deepEqual(
        await objectCore.dispatcher.invoke(OWNER, "/debug/leases", "revokeMcpAppLease", {
            instance: "box-b",
        }),
        { count: 2, revoked: true },
    );
    assert.equal(mcpApp.presence.has("box-b", "ctx-1"), false);
    assert.equal(mcpApp.presence.has("box-b", "ctx-2"), false);
    assert.deepEqual(
        await objectCore.dispatcher.invoke(OWNER, "/debug/leases", "mcpAppLeases", {}),
        [],
    );

    // 5. /debug/runtime#get exposes OS/system metrics summary alongside memory/uptime
    const runtimeMetrics = (await objectCore.dispatcher.invoke(
        OWNER,
        "/debug/runtime",
        "get",
        {},
    )) as {
        arch: string;
        nodeVersion: string;
        pid: number;
        platform: string;
        system: { cpuCount: number; memoryTotalBytes: number } | null;
    };
    assert.equal(runtimeMetrics.pid, process.pid);
    assert.equal(runtimeMetrics.platform, process.platform);
    assert.equal(runtimeMetrics.arch, process.arch);
    assert.equal(runtimeMetrics.nodeVersion, process.version);
    assert.ok(runtimeMetrics.system !== null);
    assert.ok(runtimeMetrics.system.cpuCount >= 1);
    assert.ok(runtimeMetrics.system.memoryTotalBytes > 0);
});
