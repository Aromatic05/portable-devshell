import assert from "node:assert/strict";
import test from "node:test";

import {
    AutoContextSession,
    contextErrorCodes,
    createRemoteError,
    extractAutoSessionTarget,
    selectDefaultInstanceName,
} from "../../src/index.js";

test("AutoContextSession coalesces concurrent Context init, routes remote calls, and retries expired Context once", async () => {
    let contextCalls = 0;
    const session = new AutoContextSession({
        ensureContext: async () => {
            contextCalls += 1;
            await new Promise((resolve) => setTimeout(resolve, 5));
            return `ctx-${contextCalls}`;
        },
        primaryInstance: "local",
        primaryWorkspace: "/repo/main",
        remoteEnabled: true,
        resolveRemoteWorkspace: async (ctxId, entry, target) => {
            assert.equal(entry, "local");
            if (ctxId === "ctx-1" && target === "prod-b") {
                throw createRemoteError({
                    code: contextErrorCodes.expired,
                    message: "Context expired",
                    retryable: false,
                });
            }
            return `/home/${target}`;
        },
    });

    // Concurrent ensureContext calls coalesce into one backend request
    const [a, b] = await Promise.all([
        session.ensureContext(),
        session.ensureContext(),
    ]);
    assert.equal(a, "ctx-1");
    assert.equal(b, "ctx-1");
    assert.equal(contextCalls, 1);

    // Remote call triggers Context renewal on expiry and retries once
    const result = await session.execute(
        "file_read",
        { instance: "prod-b", path: "/etc/hosts" },
        async (target) => target,
    );
    assert.deepEqual(result, {
        ctxId: "ctx-2",
        instance: "prod-b",
        isRemote: true,
        payload: { path: "/etc/hosts" },
        workspace: "/home/prod-b",
    });
    assert.equal(contextCalls, 2);

    // code_eval never extracts outer instance parameter
    assert.deepEqual(
        extractAutoSessionTarget(
            "code_eval",
            { instance: "prod-b", source: "1+1" },
            "local",
        ),
        {
            isRemote: false,
            payload: { instance: "prod-b", source: "1+1" },
            targetInstance: "local",
        },
    );
});

test("AutoContextSession rejects remote calls when remoteEnabled is false and selectDefaultInstanceName prefers local provider", async () => {
    const session = new AutoContextSession({
        primaryInstance: "local",
        primaryWorkspace: "/repo",
        remoteEnabled: false,
    });
    await assert.rejects(
        () =>
            session.execute(
                "bash_run",
                { command: "uname", instance: "prod-a" },
                async () => ({}),
            ),
        /Remote instance routing is disabled/u,
    );

    assert.equal(
        selectDefaultInstanceName(
            [
                { enabled: true, name: "mac-local", snapshot: { ready: true } },
                { enabled: true, name: "prod-ssh", snapshot: { ready: true } },
            ],
            [
                { enabled: true, name: "mac-local", provider: "local" },
                { enabled: true, name: "prod-ssh", provider: "ssh" },
            ],
        ),
        "mac-local",
    );
});
