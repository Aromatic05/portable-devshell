import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import {
    asInstanceName,
    type EnvironmentTransport,
    type InstanceProcessEnvelope,
    type InstanceRuntimeTransport,
    type ProcessTransport,
} from "@portable-devshell/shared";

import { createContextRouteModule } from "../../../src/context/Route.js";
import { createContextRuntime } from "../../../src/context/index.js";

function makeProcessTransport(homes: Record<string, string>): (instance: string) => ProcessTransport {
    return (instance) => ({
        async readLogs() {
            return [];
        },
        async refresh() {
            return envelope(instance, homes[instance]);
        },
        async snapshot() {
            return envelope(instance, homes[instance]);
        },
        async start() {
            throw new Error("unused");
        },
        async stop() {
            throw new Error("unused");
        },
        async subscribe() {
            throw new Error("unused");
        },
    });
}

function envelope(instance: string, homeDirectory?: string): InstanceProcessEnvelope {
    return {
        lastSeq: 0,
        snapshot: {
            connectionState: "connected",
            daemonState: "running",
            lastSeq: 0,
            name: asInstanceName(instance),
            ready: true,
            status: "ready",
        },
        worker: {
            capabilities: { cancel: true, streaming: true, tools: true },
            ...(homeDirectory === undefined ? {} : { homeDirectory }),
            platform: { arch: "x86_64", os: "linux" },
            protocolVersion: "1",
            version: "test",
        },
    };
}

test("Context auto-remote attaches allowed remote instance to homeDirectory and enforces entry ACL", async () => {
    const contextFile = join(tmpdir(), `devshell-auto-remote-${randomUUID()}.json`);
    const acquired: string[] = [];
    const preparedCalls: Array<{ instance: string; workspace: string }> = [];
    const acls: Record<string, readonly string[]> = {
        "entry-local": ["remote-a"],
        "remote-a": ["remote-b"],
        "remote-b": ["*"],
    };

    const runtime = createContextRuntime({
        contextFile,
        environment: (instance): EnvironmentTransport => ({
            async prepareExtensionResource() {
                return { directory: "/skills" };
            },
            async prepareWorkspace(workspace) {
                preparedCalls.push({ instance, workspace });
                return {
                    projectMemoryAgentFile: `${workspace}/AGENTS.md`,
                    projectMemoryDirectory: `${workspace}/.agent`,
                    temporaryDirectory: `/tmp/${instance}-ctx`,
                    workspace,
                };
            },
            async readAlerts() {
                return { advice: [] };
            },
            async releaseAlerts() {},
            async touchAlerts() {
                return { advice: [] };
            },
            async touchTemporaryDirectory() {},
        }),
        leaseInstance: () => ({ release() {} }),
        process: makeProcessTransport({
            "entry-local": "/home/local",
            "remote-a": "/home/aromatic",
            "remote-b": "/home/secret",
        }),
        remoteAcl: (entry) => acls[entry] ?? ["*"],
        runtime: (instance): InstanceRuntimeTransport => ({
            async acquireReference() {
                acquired.push(instance);
                return {};
            },
            async appendEvent() {},
            async readEvents() {
                throw new Error("unused");
            },
            async releaseReference() {},
            async subscribeEvents() {
                throw new Error("unused");
            },
        }),
    });

    try {
        await runtime.initialize();
        const route = createContextRouteModule(runtime.api);
        const ensureAutoOp = route.operations.find(
            (op) => op.name === "ensureAutoSession",
        );
        assert.ok(ensureAutoOp);
        const session = (await ensureAutoOp.handle(
            {
                id: "req-1",
                name: "ensureAutoSession",
                payload: {
                    instance: "entry-local",
                    workspace: "/repo/main",
                },
            },
            {
                afterReply() {},
                connectionId: "conn-1",
                host: "control",
                peer: "cli",
                requestId: "req-1",
                signal: new AbortController().signal,
                sourceHost: "cli",
            },
        )) as { ctxId: string; instance: string; workspace: string };
        assert.equal(session.instance, "entry-local");
        assert.equal(session.workspace, "/repo/main");

        // Auto-attaching an ACL-allowed remote instance resolves its homeDirectory.
        const resolved = await runtime.api.resolve({
            autoAttachRemote: true,
            ctxId: session.ctxId,
            entryInstance: "entry-local",
            instance: "remote-a",
            principal: "local",
            touch: true,
        });
        const remoteEnv = resolved.environments.find((env) => env.instance === "remote-a");
        assert.equal(remoteEnv?.workspace, "/home/aromatic");
        assert.deepEqual(acquired, ["remote-a"]);
        assert.deepEqual(preparedCalls, [
            { instance: "entry-local", workspace: "/repo/main" },
            { instance: "remote-a", workspace: "/home/aromatic" },
        ]);

        // Second resolve reuses existing remote attachment without re-acquiring.
        await runtime.api.resolve({
            autoAttachRemote: true,
            ctxId: session.ctxId,
            entryInstance: "entry-local",
            instance: "remote-a",
            principal: "local",
            touch: true,
        });
        assert.deepEqual(acquired, ["remote-a"]);

        // ACL-disallowed target (even though remote-a allows remote-b) is rejected non-transitively.
        await assert.rejects(
            runtime.api.resolve({
                autoAttachRemote: true,
                ctxId: session.ctxId,
                entryInstance: "entry-local",
                instance: "remote-b",
                principal: "local",
                touch: true,
            }),
            { code: "control.invalidTarget" },
        );
        assert.deepEqual(acquired, ["remote-a"]);

        // Manual environ_remote attach also enforces entry ACL.
        const handleRef = await runtime.api.registry.referenceInstance(
            session.ctxId,
            "remote-b",
        );
        assert.ok(handleRef?.handle);
        await assert.rejects(
            runtime.api.environment.attachRemote(
                session.ctxId,
                handleRef.handle,
                "/srv/secret",
                undefined,
                "entry-local",
            ),
            { code: "control.invalidTarget" },
        );
    } finally {
        runtime.close();
        await rm(contextFile, { force: true });
        await rm(`${contextFile}.identity.sqlite3`, { force: true });
    }
});

test("Context auto-remote attaches distinct remote hosts concurrently and caches warm touch RPCs", async () => {
    const contextFile = join(tmpdir(), `devshell-auto-remote-concurrent-${randomUUID()}.json`);
    let releaseA!: () => void;
    const gateA = new Promise<void>((resolve) => {
        releaseA = resolve;
    });
    let startedA!: () => void;
    const aStarted = new Promise<void>((resolve) => {
        startedA = resolve;
    });
    let touchCalls = 0;

    const runtime = createContextRuntime({
        contextFile,
        environment: (instance): EnvironmentTransport => ({
            async prepareExtensionResource() {
                return { directory: "/skills" };
            },
            async prepareWorkspace(workspace) {
                return {
                    projectMemoryAgentFile: `${workspace}/AGENTS.md`,
                    projectMemoryDirectory: `${workspace}/.agent`,
                    temporaryDirectory: `/tmp/${instance}-ctx`,
                    workspace,
                };
            },
            async readAlerts() {
                return { advice: [] };
            },
            async releaseAlerts() {},
            async touchAlerts() {
                return { advice: [] };
            },
            async touchTemporaryDirectory() {
                touchCalls += 1;
            },
        }),
        leaseInstance: () => ({ release() {} }),
        process: makeProcessTransport({
            "entry-local": "/home/local",
            "remote-a": "/home/a",
            "remote-b": "/home/b",
        }),
        remoteAcl: () => ["*"],
        runtime: (instance): InstanceRuntimeTransport => ({
            async acquireReference() {
                if (instance === "remote-a") {
                    startedA();
                    await gateA;
                }
                if (instance === "remote-b") {
                    // Unblock remote-a only after remote-b starts concurrently.
                    await aStarted;
                    releaseA();
                }
                return {};
            },
            async appendEvent() {},
            async readEvents() {
                throw new Error("unused");
            },
            async releaseReference() {},
            async subscribeEvents() {
                throw new Error("unused");
            },
        }),
    });

    try {
        await runtime.initialize();
        const session = await runtime.api.ensureAutoSession!({
            instance: "entry-local",
            workspace: "/repo/main",
        });

        // Parallel auto-attach via resolve() must not serialize distinct hosts on ctxId.
        const [resolvedA, resolvedB] = await Promise.all([
            runtime.api.resolve({
                autoAttachRemote: true,
                ctxId: session.ctxId,
                entryInstance: "entry-local",
                instance: "remote-a",
                principal: "local",
                touch: true,
            }),
            runtime.api.resolve({
                autoAttachRemote: true,
                ctxId: session.ctxId,
                entryInstance: "entry-local",
                instance: "remote-b",
                principal: "local",
                touch: true,
            }),
        ]);
        assert.equal(
            resolvedA.environments.find((env) => env.instance === "remote-a")?.workspace,
            "/home/a",
        );
        assert.equal(
            resolvedB.environments.find((env) => env.instance === "remote-b")?.workspace,
            "/home/b",
        );

        // Repeated warm attachAutoRemote calls within TTL skip redundant touchTemporaryDirectory RPCs.
        const warmCalls = await Promise.all([
            runtime.api.environment.attachAutoRemote!(session.ctxId, "entry-local", "remote-a"),
            runtime.api.environment.attachAutoRemote!(session.ctxId, "entry-local", "remote-b"),
            runtime.api.environment.attachAutoRemote!(session.ctxId, "entry-local", "remote-a"),
        ]);
        assert.deepEqual(
            warmCalls.map((env) => env.workspace),
            ["/home/a", "/home/b", "/home/a"],
        );
        assert.equal(touchCalls, 0);
    } finally {
        runtime.close();
        await rm(contextFile, { force: true });
        await rm(`${contextFile}.identity.sqlite3`, { force: true });
    }
});
