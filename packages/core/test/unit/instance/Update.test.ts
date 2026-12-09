import assert from "node:assert/strict";
import test from "node:test";

import { WORKER_PROTOCOL_RANGE } from "@portable-devshell/shared";

import type { WorkerHandshakeResult } from "../../../src/instance/Api.js";
import type { WorkerTunnel } from "../../../src/instance/runtime/execution/capability/tunnel/Tunnel.js";
import {
    canContinueWithWorkerVersion,
    updateReverseWorker,
} from "../../../src/instance/runtime/supervision/Update.js";

function makeHandshake(overrides: Partial<WorkerHandshakeResult> = {}): WorkerHandshakeResult {
    return {
        homeDirectory: "/root",
        instance: "android-arch",
        workerVersion: "0.0.1",
        protocolVersion: WORKER_PROTOCOL_RANGE.min,
        platform: {
            os: "linux",
            arch: "aarch64",
        },
        capabilities: {
            tools: true,
            streaming: true,
            cancel: true,
            selfUpdate: false,
        },
        ...overrides,
    };
}

test("updateReverseWorker skips Linux workers that advertise capabilities.selfUpdate = false", async () => {
    let execCalled = false;
    const tunnel = {
        execProcess() {
            execCalled = true;
            throw new Error("should not attempt remote binary push when selfUpdate is false");
        },
    } as unknown as WorkerTunnel;

    const handshake = makeHandshake({
        platform: { os: "linux", arch: "aarch64" },
        capabilities: { tools: true, streaming: true, cancel: true, selfUpdate: false },
    });

    assert.equal(canContinueWithWorkerVersion(handshake, WORKER_PROTOCOL_RANGE), true);
    const result = await updateReverseWorker(tunnel, "android-arch", handshake, {
        generation: 1,
        isCurrent: () => true,
        beforeRestart: () => {
            throw new Error("should not schedule restart");
        },
    });
    assert.equal(result, undefined);
    assert.equal(execCalled, false);
});

test("updateReverseWorker skips native android workers", async () => {
    const tunnel = {} as unknown as WorkerTunnel;
    const handshake = makeHandshake({
        platform: { os: "android", arch: "aarch64" },
        capabilities: { tools: true, streaming: true, cancel: true },
    });

    const result = await updateReverseWorker(tunnel, "android-native", handshake, {
        generation: 1,
        isCurrent: () => true,
        beforeRestart: () => {
            throw new Error("should not schedule restart");
        },
    });
    assert.equal(result, undefined);
});
