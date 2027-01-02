import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import type {
    DriverEventSink,
    DriverOpenOptions,
    HarnessDriver,
    HarnessHandle,
    TurnDispatchInput,
    TurnOutcome,
} from "@portable-devshell/harness-driver-core";

import { HarnessDaemon } from "../src/Daemon.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

afterEach(() => {
    while (tempDirs.length > 0) {
        rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
});

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error("Timed out waiting for condition");
}

function createUsageDriver(
    getUsage: () => { readonly inputTokens: number; readonly contextWindow?: number },
): HarnessDriver {
    return {
        kind: "agy",
        async open(_options: DriverOpenOptions): Promise<HarnessHandle> {
            return {
                driverKind: "agy",
                async send(input: TurnDispatchInput, sink: DriverEventSink): Promise<TurnOutcome> {
                    sink.onTextDelta(`done:${input.prompt}`, 0);
                    const u = getUsage();
                    return {
                        status: "completed",
                        usage: {
                            inputTokens: u.inputTokens,
                            outputTokens: 100,
                            ...(u.contextWindow !== undefined
                                ? { contextWindow: u.contextWindow }
                                : {}),
                        },
                    };
                },
                async interrupt() {},
                async close() {},
            };
        },
        async listModels() {
            return [{ id: "m1", name: "M1", contextWindow: 100_000 }];
        },
    };
}

function createDaemon(dataDir: string, driver: HarnessDriver, debounceMs = 15): HarnessDaemon {
    return new HarnessDaemon({
        dataDir,
        drivers: [driver],
        seedDefaultDrivers: false,
        autoProbeOnStart: false,
        prewarmOptions: { debounceMs },
    });
}

describe("BackgroundPrewarm", () => {
    it("triggers at >=70% utilization, skips below 70%, and hits cache on compact/handoff", async () => {
        const dataDir = makeTempDir("harness-prewarm-hit-");
        let usage = { inputTokens: 60_000, contextWindow: 100_000 };
        const daemon = createDaemon(
            dataDir,
            createUsageDriver(() => usage),
        );
        let completeCalls = 0;

        daemon.providers.completeText = async (purpose) => {
            if (purpose !== "handoff_summary") return "auto-title";
            completeCalls += 1;
            return `prewarmed-summary-${completeCalls}`;
        };

        try {
            const drv = daemon.providers.createDriver({
                id: "drv-prewarm",
                name: "Prewarm Driver",
                kind: "agy",
                enabled: true,
            });
            const proj = daemon.projects.create({ name: "p1", path: dataDir });
            const { thread } = daemon.sessions.createSession({
                projectId: proj.id,
                driverInstanceId: drv.id,
                model: "m1",
            });

            // Turn 1 at 60% (< 70%) -> must NOT prewarm
            const t1 = await daemon.sessions.sendMessage(thread.id, { prompt: "first" });
            await daemon.sessions.waitForTurn(t1.turn.id);
            await new Promise((r) => setTimeout(r, 60));
            assert.equal(daemon.sessions.prewarm.hasCached(thread.id), false);
            assert.equal(completeCalls, 0);

            // Turn 2 at 72% (>= 70%) -> triggers background prewarm
            usage = { inputTokens: 72_000, contextWindow: 100_000 };
            const t2 = await daemon.sessions.sendMessage(thread.id, { prompt: "second" });
            await daemon.sessions.waitForTurn(t2.turn.id);
            await waitFor(() => daemon.sessions.prewarm.hasCached(thread.id));
            assert.equal(completeCalls, 1);

            // Compact consumes cached ContextHandoff without invoking completeText again
            const compacted = await daemon.sessions.compactThread(thread.id);
            assert.equal(completeCalls, 1);
            assert.ok(compacted.summary.includes("prewarmed-summary-1"));
            assert.equal(compacted.handoff?.reason, "compact");
            assert.equal(daemon.sessions.prewarm.hasCached(thread.id), false);
        } finally {
            await daemon.stop();
        }
    });

    it("invalidates cached prewarm when a new item arrives on the thread", async () => {
        const dataDir = makeTempDir("harness-prewarm-inv-");
        const daemon = createDaemon(
            dataDir,
            createUsageDriver(() => ({ inputTokens: 75_000, contextWindow: 100_000 })),
        );
        let completeCalls = 0;
        daemon.providers.completeText = async (purpose) => {
            if (purpose !== "handoff_summary") return "auto-title";
            completeCalls += 1;
            return `summary-${completeCalls}`;
        };

        try {
            const drv = daemon.providers.createDriver({
                id: "drv-inv",
                name: "Inv Driver",
                kind: "agy",
                enabled: true,
            });
            const proj = daemon.projects.create({ name: "p2", path: dataDir });
            const { thread } = daemon.sessions.createSession({
                projectId: proj.id,
                driverInstanceId: drv.id,
                model: "m1",
            });

            const t1 = await daemon.sessions.sendMessage(thread.id, { prompt: "turn1" });
            await daemon.sessions.waitForTurn(t1.turn.id);
            await waitFor(() => daemon.sessions.prewarm.hasCached(thread.id));
            assert.equal(completeCalls, 1);

            // Appending a new item invalidates the cached prewarm
            daemon.sessions.renderUi(thread.id, { type: "text", text: "new item" });
            assert.equal(daemon.sessions.prewarm.hasCached(thread.id), false);

            // Subsequent handoff must recompute instead of serving stale cache
            const era = await daemon.sessions.handoffThread(thread.id, "overflow");
            assert.equal(completeCalls, 2);
            assert.ok(era.handoff.summary.includes("summary-2"));
        } finally {
            await daemon.stop();
        }
    });

    it("cleanly aborts in-flight prewarm on daemon.stop()", async () => {
        const dataDir = makeTempDir("harness-prewarm-abort-");
        const daemon = createDaemon(
            dataDir,
            createUsageDriver(() => ({ inputTokens: 78_000, contextWindow: 100_000 })),
        );

        let started = false;
        let aborted = false;
        daemon.providers.completeText = async (purpose, opts) => {
            if (purpose !== "handoff_summary") return "auto-title";
            started = true;
            return new Promise<string>((_resolve, reject) => {
                opts.signal?.addEventListener(
                    "abort",
                    () => {
                        aborted = true;
                        reject(new Error("aborted"));
                    },
                    { once: true },
                );
            });
        };

        const drv = daemon.providers.createDriver({
            id: "drv-abort",
            name: "Abort Driver",
            kind: "agy",
            enabled: true,
        });
        const proj = daemon.projects.create({ name: "p3", path: dataDir });
        const { thread } = daemon.sessions.createSession({
            projectId: proj.id,
            driverInstanceId: drv.id,
            model: "m1",
        });

        const t1 = await daemon.sessions.sendMessage(thread.id, { prompt: "start" });
        await daemon.sessions.waitForTurn(t1.turn.id);
        await waitFor(() => started);

        await daemon.stop();
        assert.equal(aborted, true);
        assert.equal(daemon.sessions.prewarm.hasCached(thread.id), false);
    });

    it("never caches a stale in-flight result if invalidated while in-flight", async () => {
        const dataDir = makeTempDir("harness-prewarm-race-");
        const daemon = createDaemon(
            dataDir,
            createUsageDriver(() => ({ inputTokens: 80_000, contextWindow: 100_000 })),
        );

        let releaseComplete!: (val: string) => void;
        let started = false;
        daemon.providers.completeText = async (purpose) => {
            if (purpose !== "handoff_summary") return "auto-title";
            started = true;
            // Intentionally ignore opts.signal to verify BackgroundPrewarm still drops stale output
            return new Promise<string>((resolve) => {
                releaseComplete = resolve;
            });
        };

        try {
            const drv = daemon.providers.createDriver({
                id: "drv-race",
                name: "Race Driver",
                kind: "agy",
                enabled: true,
            });
            const proj = daemon.projects.create({ name: "p4", path: dataDir });
            const { thread } = daemon.sessions.createSession({
                projectId: proj.id,
                driverInstanceId: drv.id,
                model: "m1",
            });

            const t1 = await daemon.sessions.sendMessage(thread.id, { prompt: "first" });
            await daemon.sessions.waitForTurn(t1.turn.id);
            await waitFor(() => started);

            // Invalidate before the in-flight LLM call resolves
            daemon.sessions.prewarm.invalidate(thread.id);
            releaseComplete("stale-summary");
            await new Promise((r) => setTimeout(r, 30));

            assert.equal(daemon.sessions.prewarm.hasCached(thread.id), false);
        } finally {
            await daemon.stop();
        }
    });

    it("bounds cache size to maxEntries and resolves contextWindow from driver catalog", async () => {
        const dataDir = makeTempDir("harness-prewarm-lru-");
        // Omit contextWindow from usage so daemon must resolve it from driver catalog/defaultModel
        const daemon = new HarnessDaemon({
            dataDir,
            drivers: [createUsageDriver(() => ({ inputTokens: 75_000 }))],
            seedDefaultDrivers: false,
            autoProbeOnStart: false,
            prewarmOptions: { debounceMs: 10, maxEntries: 2 },
        });
        daemon.providers.completeText = async (purpose) =>
            purpose === "handoff_summary" ? "cached-summary" : "auto-title";

        try {
            const drv = daemon.providers.createDriver({
                id: "drv-lru",
                name: "LRU Driver",
                kind: "agy",
                enabled: true,
                defaultModel: "m1",
            });
            await daemon.providers.refreshModels(drv.id);
            const proj = daemon.projects.create({ name: "p5", path: dataDir });

            const ids: string[] = [];
            for (let i = 0; i < 3; i += 1) {
                const { thread } = daemon.sessions.createSession({
                    projectId: proj.id,
                    driverInstanceId: drv.id,
                });
                ids.push(thread.id);
                const t = await daemon.sessions.sendMessage(thread.id, { prompt: `turn-${i}` });
                await daemon.sessions.waitForTurn(t.turn.id);
                await waitFor(() => daemon.sessions.prewarm.hasCached(thread.id));
            }

            // Oldest entry evicted; newest 2 retained
            assert.equal(daemon.sessions.prewarm.hasCached(ids[0]!), false);
            assert.equal(daemon.sessions.prewarm.hasCached(ids[1]!), true);
            assert.equal(daemon.sessions.prewarm.hasCached(ids[2]!), true);
        } finally {
            await daemon.stop();
        }
    });
});
