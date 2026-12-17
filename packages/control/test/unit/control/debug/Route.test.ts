import assert from "node:assert/strict";
import test from "node:test";

import type {
    DebugPatchSummary,
    ControlPortContext,
} from "@portable-devshell/shared";

import { createDebugControlObject } from "../../../../src/debug/Public.ts";
import type { DebugApi } from "../../../../src/debug/Api.ts";

function context(
    peer: "cli" | "tui" | "web",
    subjectKind: string,
): ControlPortContext {
    return {
        connectionId: "conn-1",
        sourceHost: "conn-1",
        host: "@control",
        peer,
        requestId: "req-1",
        signal: new AbortController().signal,
        afterReply() {},
        subject: { id: "subject-1", kind: subjectKind },
    } as ControlPortContext;
}

function patch(): DebugPatchSummary {
    return {
        invocationCount: 0,
        loadedAt: "2026-09-06T00:00:00.000Z",
        patchId: "debug-1",
        state: "active",
        target: "worker:demo-local",
    };
}

function port(): DebugApi {
    return {
        listPatches: () => [patch()],
        listTargets: () => [
            { methods: ["callTool"], target: "worker:demo-local" },
        ],
        load: async () => patch(),
        release: () => patch(),
        unload: async () => ({ ...patch(), state: "unloaded" }),
    };
}

test("debug routes accept only local-owner CLI connections", async () => {
    const spec = createDebugControlObject(port());
    const handle = { definitionId: spec.definition.id, objectId: spec.objectId, path: "/control/debug" };

    assert.deepEqual(
        await spec.handler(
            handle,
            "targets",
            null,
            { portContext: context("cli", "local-owner"), signal: new AbortController().signal },
        ),
        [{ methods: ["callTool"], target: "worker:demo-local" }],
    );
    await assert.rejects(
        async () =>
            await spec.handler(
                handle,
                "targets",
                null,
                { portContext: context("cli", "bearer"), signal: new AbortController().signal },
            ),
        /restricted to the local owner CLI/iu,
    );
    await assert.rejects(
        async () =>
            await spec.handler(
                handle,
                "targets",
                null,
                { portContext: context("web", "local-owner"), signal: new AbortController().signal },
            ),
        /restricted to the local owner CLI/iu,
    );
});

test("debug load forwards source only after local ownership is established", async () => {
    let received: unknown;
    const service = port();
    service.load = async (request) => {
        received = request;
        return patch();
    };
    const spec = createDebugControlObject(service);
    const handle = { definitionId: spec.definition.id, objectId: spec.objectId, path: "/control/debug" };

    await spec.handler(
        handle,
        "load",
        {
            name: "probe",
            scope: { ctxId: "ctx-own", toolName: "file_read" },
            source: "() => ({ action: 'continue' })",
            target: "worker:demo-local",
        },
        { portContext: context("cli", "local-owner"), signal: new AbortController().signal },
    );

    assert.deepEqual(received, {
        name: "probe",
        scope: { ctxId: "ctx-own", toolName: "file_read" },
        source: "() => ({ action: 'continue' })",
        target: "worker:demo-local",
    });
});
