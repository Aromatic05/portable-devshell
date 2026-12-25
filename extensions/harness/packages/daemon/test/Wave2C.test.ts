import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";

import type {
    DriverCapabilities,
    DriverInstanceConfig,
    DriverStatusEntry,
    DriverUsageLimits,
    ModelDescriptor,
    StoredEventEnvelope,
} from "@portable-devshell/harness-contracts";
import {
    DriverRegistry,
    type DriverHealthStatus,
    type DriverTurnContext,
    type DriverTurnResult,
    type EngineDriver,
} from "@portable-devshell/harness-driver-core";

import { validateHarnessCommand } from "../src/CommandValidation.js";
import { EventStore } from "../src/EventStore.js";
import { HarnessOrchestrator } from "../src/Orchestrator.js";
import {
    ProviderStatusStore,
    computeDriverStatusesDigest,
    isCorrelated,
} from "../src/ProviderStatusStore.js";
import {
    MAX_SKILLS_PER_TURN,
    MAX_SKILL_FILE_BYTES,
    MAX_SKILL_INJECT_BYTES,
    SkillScanner,
    extractSkillTokens,
    parseSkillFrontmatter,
} from "../src/SkillScanner.js";
import {
    DEFAULT_USAGE_COOLDOWN_MS,
    MIN_USAGE_COOLDOWN_MS,
    UsageQuotaManager,
    computeUsageCredentialHash,
    formatQuotaSummary,
} from "../src/UsageQuotaManager.js";

async function waitForCondition(
    predicate: () => boolean,
    timeoutMs = 5_000,
    intervalMs = 15,
): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, intervalMs));
    }
    throw new Error(`Condition not met within ${timeoutMs}ms.`);
}

const DEFAULT_CAPABILITIES: DriverCapabilities = {
    streaming: true,
    thinking: true,
    resume: true,
    steer: false,
    followUp: true,
    fork: false,
    rollbackConversation: false,
    approvalInterception: true,
    mcpInjection: true,
    disableBuiltinTools: false,
    modelSelection: true,
    availableCommands: true,
};

class ConfigurableTestDriver implements EngineDriver {
    readonly kind;
    readonly capabilities: DriverCapabilities;

    probeCalls = 0;
    refreshModelsCalls = 0;
    probeUsageCalls = 0;
    readonly probedIds: string[] = [];
    readonly receivedPrompts: string[] = [];

    onProbe?: (instance: DriverInstanceConfig, signal?: AbortSignal) => Promise<DriverHealthStatus>;
    onRefreshModels?: (
        instance: DriverInstanceConfig,
        signal?: AbortSignal,
    ) => Promise<readonly ModelDescriptor[]>;
    onProbeUsage?: (
        instance: DriverInstanceConfig,
        signal?: AbortSignal,
    ) => Promise<DriverUsageLimits>;
    onRunTurn?: (
        instance: DriverInstanceConfig,
        context: DriverTurnContext,
    ) => Promise<DriverTurnResult>;

    constructor(
        kind: "native" | "claude" | "codex" | "acp",
        options?: {
            withRefreshModels?: boolean;
            withProbeUsage?: boolean;
        },
    ) {
        this.kind = kind;
        this.capabilities = { ...DEFAULT_CAPABILITIES };
        if (options?.withRefreshModels === false) {
            this.refreshModels = undefined;
        }
        if (options?.withProbeUsage === false) {
            this.probeUsage = undefined;
        }
    }

    async probe(instance: DriverInstanceConfig, signal?: AbortSignal): Promise<DriverHealthStatus> {
        this.probeCalls += 1;
        this.probedIds.push(instance.id);
        if (this.onProbe) {
            return await this.onProbe(instance, signal);
        }
        return {
            available: true,
            installed: true,
            status: "ready",
            version: "1.0.0",
            detail: `${this.kind} ready`,
            modelDescriptors: [{ id: `${this.kind}-default-model`, isDefault: true }],
        };
    }

    refreshModels?: (
        instance: DriverInstanceConfig,
        signal?: AbortSignal,
    ) => Promise<readonly ModelDescriptor[]> = async (instance, signal) => {
        this.refreshModelsCalls += 1;
        if (this.onRefreshModels) {
            return await this.onRefreshModels(instance, signal);
        }
        return [{ id: `${this.kind}-refreshed-model`, contextWindow: 200_000 }];
    };

    probeUsage?: (
        instance: DriverInstanceConfig,
        signal?: AbortSignal,
    ) => Promise<DriverUsageLimits> = async (instance, signal) => {
        this.probeUsageCalls += 1;
        if (this.onProbeUsage) {
            return await this.onProbeUsage(instance, signal);
        }
        return {
            checkedAt: new Date().toISOString(),
            source: "active_probe",
            windows: [
                {
                    id: "weekly",
                    kind: "weekly",
                    label: "Weekly",
                    usedPercent: 25,
                    remainingPercent: 75,
                },
                {
                    id: "5h",
                    kind: "session",
                    label: "5h",
                    usedPercent: 35,
                    remainingPercent: 65,
                },
            ],
        };
    };

    async runTurn(
        instance: DriverInstanceConfig,
        context: DriverTurnContext,
    ): Promise<DriverTurnResult> {
        this.receivedPrompts.push(context.inputText);
        if (this.onRunTurn) {
            return await this.onRunTurn(instance, context);
        }
        return { status: "completed", assistantText: "ok" };
    }
}

describe("Wave 2C: ProviderStatusStore, UsageQuotaManager & SkillScanner", () => {
    it("1. ProviderStatusStore: hydrates <1ms from 0o600 atomic disk cache, validates correlation, strips secrets, and never blocks getShellSnapshot()", async () => {
        const tempDir = await mkdtemp(join(tmpdir(), "harness-w2c-provider-"));
        const dbPath = join(tempDir, "harness.db");

        try {
            const store1 = new EventStore({ dbPath, env: {} });
            const registry1 = new DriverRegistry();
            const native1 = new ConfigurableTestDriver("native");
            const claude1 = new ConfigurableTestDriver("claude");
            const codex1 = new ConfigurableTestDriver("codex");
            const acp1 = new ConfigurableTestDriver("acp");

            claude1.onProbe = async () => ({
                available: true,
                installed: true,
                status: "ready",
                version: "2.1.0",
                detail: "Claude CLI ready",
                modelDescriptors: [
                    { id: "claude-sonnet-4-6", label: "Sonnet 4.6", contextWindow: 200_000 },
                ],
                commands: [{ name: "compact", description: "Compact context", source: "provider" }],
                auth: { status: "authenticated", email: "dev@example.com", label: "Pro" },
            });

            registry1.register(native1).register(claude1).register(codex1).register(acp1);

            const orch1 = new HarnessOrchestrator({
                store: store1,
                registry: registry1,
                dataDir: tempDir,
                autoBackgroundRefresh: false,
            });
            await orch1.start();

            // Store a secret in extraEnv to verify it is NEVER persisted to provider cache file
            store1.upsertDriverConfig({
                ...store1.getDriverConfig("claude-cli")!,
                extraEnv: { ANTHROPIC_API_KEY: "sk-ant-super-secret-value" },
            });

            await orch1.handleCommand({ type: "driver.probe", driverInstanceId: "claude-cli" });
            assert.equal(claude1.probeCalls, 1);
            assert.equal(native1.probeCalls, 0, "single-driver probe must not probe native");
            assert.equal(codex1.probeCalls, 0, "single-driver probe must not probe codex");
            assert.equal(acp1.probeCalls, 0, "single-driver probe must not probe acp");

            // Check atomic 0o600 disk file and zero secret leakage
            const cachePath = orch1.providerStatus.getCacheFilePath("claude-cli");
            const cacheStat = await stat(cachePath);
            assert.equal(cacheStat.mode & 0o777, 0o600);
            const rawDisk = await readFile(cachePath, "utf8");
            assert.ok(
                !rawDisk.includes("sk-ant-super-secret-value"),
                "raw secret must not be persisted",
            );

            // Verify isCorrelated rejects mismatched id or driver kind
            const parsedEntry = JSON.parse(rawDisk) as DriverStatusEntry;
            assert.equal(isCorrelated(parsedEntry, store1.getDriverConfig("claude-cli")!), true);
            assert.equal(
                isCorrelated(parsedEntry, {
                    ...store1.getDriverConfig("claude-cli")!,
                    driver: "codex",
                }),
                false,
            );
            assert.equal(
                isCorrelated(parsedEntry, {
                    ...store1.getDriverConfig("claude-cli")!,
                    id: "other-id",
                }),
                false,
            );

            await orch1.close();
            store1.close();

            // Cold restart: hydrate from disk and verify getShellSnapshot() does NOT block or probe!
            const store2 = new EventStore({ dbPath, env: {} });
            const registry2 = new DriverRegistry();
            const native2 = new ConfigurableTestDriver("native");
            const claude2 = new ConfigurableTestDriver("claude");
            const codex2 = new ConfigurableTestDriver("codex");
            const acp2 = new ConfigurableTestDriver("acp");

            // Make live probes artificially slow (2s) to prove getShellSnapshot() NEVER waits on them
            claude2.onProbe = async () => {
                await new Promise((r) => setTimeout(r, 2_000));
                return { available: true, version: "2.1.0" };
            };
            registry2.register(native2).register(claude2).register(codex2).register(acp2);

            const orch2 = new HarnessOrchestrator({
                store: store2,
                registry: registry2,
                dataDir: tempDir,
                autoBackgroundRefresh: false,
            });
            await orch2.start();

            const t0 = performance.now();
            const snapshot = await orch2.getShellSnapshot();
            const elapsedMs = performance.now() - t0;

            assert.equal(claude2.probeCalls, 0, "getShellSnapshot must not spawn CLI probes");
            assert.equal(native2.probeCalls, 0);
            assert.equal(codex2.probeCalls, 0);
            assert.equal(acp2.probeCalls, 0);
            assert.ok(elapsedMs < 250, `getShellSnapshot should be fast, got ${elapsedMs}ms`);

            const hydratedClaude = snapshot.drivers.find((d) => d.config.id === "claude-cli");
            assert.ok(hydratedClaude);
            assert.equal(hydratedClaude.available, true);
            assert.equal(hydratedClaude.version, "2.1.0");
            assert.equal(hydratedClaude.models?.[0]?.id, "claude-sonnet-4-6");
            assert.equal(hydratedClaude.commands?.[0]?.name, "compact");
            assert.equal(hydratedClaude.auth?.email, "dev@example.com");

            await orch2.close();
            store2.close();
        } finally {
            await rm(tempDir, { recursive: true, force: true });
        }
    });

    it("2. ProviderStatusStore: single-flight dedup, background refresh (enabled only, zero usage probes), transient failure retention, single-driver upsert/delete & digest-gated broadcast", async () => {
        const tempDir = await mkdtemp(join(tmpdir(), "harness-w2c-sf-"));
        const store = new EventStore({ env: {} });
        const registry = new DriverRegistry();

        const native = new ConfigurableTestDriver("native");
        const claude = new ConfigurableTestDriver("claude");
        const codex = new ConfigurableTestDriver("codex");
        const acp = new ConfigurableTestDriver("acp");

        let releaseClaudeProbe!: () => void;
        let claudeShouldFail = false;
        let claudeShouldTimeout = false;
        let claudeVersion = "3.0.0";

        claude.onProbe = async (_inst, signal) => {
            if (claudeShouldTimeout) {
                return await new Promise<DriverHealthStatus>((_resolve, reject) => {
                    signal?.addEventListener("abort", () => reject(new Error("Probe timed out")), {
                        once: true,
                    });
                });
            }
            if (claudeShouldFail) {
                throw new Error("Transient CLI spawn failure");
            }
            if (releaseClaudeProbe) {
                await new Promise<void>((r) => {
                    const prev = releaseClaudeProbe;
                    releaseClaudeProbe = () => {
                        prev();
                        r();
                    };
                });
            }
            return {
                available: true,
                installed: true,
                status: "ready",
                version: claudeVersion,
                modelDescriptors: [{ id: "claude-opus-4-6", contextWindow: 200_000 }],
                commands: [{ name: "review", description: "Review code", source: "provider" }],
                auth: { status: "authenticated", label: "Max" },
            };
        };

        registry.register(native).register(claude).register(codex).register(acp);

        const orchestrator = new HarnessOrchestrator({
            store,
            registry,
            dataDir: tempDir,
            providerProbeTimeoutMs: 80,
            backgroundRefreshDelayMs: 0,
            autoBackgroundRefresh: true,
        });

        try {
            // Seed a passive usage update so we verify transient failure also retains usageLimits
            const claudeCfg = store.getDriverConfig("claude-cli")!;
            await orchestrator.usageQuota.recordPassiveUpdate(claudeCfg, {
                checkedAt: new Date().toISOString(),
                source: "passive_stream",
                windows: [
                    {
                        id: "weekly",
                        kind: "weekly",
                        label: "Weekly",
                        usedPercent: 20,
                        remainingPercent: 80,
                    },
                ],
            });

            // Start triggers ONE background refresh pass (enabled only, ZERO usage probes!)
            let gateReleased = false;
            releaseClaudeProbe = () => {
                gateReleased = true;
            };
            await orchestrator.start();

            // Wait for background refresh to enter claude.probe, then issue concurrent single-flight probes
            await waitForCondition(() => claude.probeCalls === 1);
            const p1 = orchestrator.providerStatus.probeInstance("claude-cli");
            const p2 = orchestrator.providerStatus.probeInstance("claude-cli");
            const p3 = orchestrator.providerStatus.probeInstance("claude-cli");
            assert.equal(claude.probeCalls, 1, "single-flight must deduplicate concurrent probes");
            assert.equal(gateReleased, false);

            // Release the in-flight probe
            releaseClaudeProbe();
            const [r1, r2, r3] = await Promise.all([p1, p2, p3]);
            assert.equal(r1.version, "3.0.0");
            assert.equal(r2.version, "3.0.0");
            assert.equal(r3.version, "3.0.0");
            assert.equal(claude.probeCalls, 1);

            // Wait for background refresh of all enabled drivers to finish
            await waitForCondition(
                () => native.probeCalls === 1 && codex.probeCalls === 1 && acp.probeCalls === 1,
            );
            // Disabled acp-generic must NEVER have been probed!
            assert.ok(!acp.probedIds.includes("acp-generic"), "disabled driver must not be probed");
            // ZERO usage probes during startup / background refresh!
            assert.equal(native.probeUsageCalls, 0);
            assert.equal(claude.probeUsageCalls, 0);
            assert.equal(codex.probeUsageCalls, 0);
            assert.equal(acp.probeUsageCalls, 0);

            // Calling scheduleBackgroundRefresh again is a strict no-op (runs ONCE)
            orchestrator.providerStatus.scheduleBackgroundRefresh(0);
            await new Promise((r) => setTimeout(r, 30));
            assert.equal(native.probeCalls, 1);

            // Digest-gated broadcast: re-probing unchanged claude-cli emits 0 drivers.updated events!
            const driverEvents: StoredEventEnvelope[] = [];
            const unsub = store.subscribe((env) => {
                if (env.event.type === "drivers.updated") {
                    driverEvents.push(env);
                }
            });

            releaseClaudeProbe = undefined as unknown as () => void;
            await orchestrator.handleCommand({
                type: "driver.probe",
                driverInstanceId: "claude-cli",
            });
            assert.equal(claude.probeCalls, 2);
            assert.equal(
                driverEvents.length,
                0,
                "digest-gated broadcast must suppress unchanged drivers.updated",
            );

            // Changing version changes digest -> emits drivers.updated!
            claudeVersion = "3.1.0";
            await orchestrator.handleCommand({
                type: "driver.probe",
                driverInstanceId: "claude-cli",
            });
            assert.equal(driverEvents.length, 1);

            // Transient failure retention (thrown error)
            claudeShouldFail = true;
            await orchestrator.handleCommand({
                type: "driver.probe",
                driverInstanceId: "claude-cli",
            });
            const afterFail = orchestrator.providerStatus.getStatus("claude-cli")!;
            assert.equal(afterFail.status, "warning");
            assert.match(afterFail.detail ?? "", /Transient CLI spawn failure/u);
            assert.equal(afterFail.version, "3.1.0", "must retain last known version");
            assert.equal(afterFail.models?.[0]?.id, "claude-opus-4-6", "must retain models");
            assert.equal(afterFail.commands?.[0]?.name, "review", "must retain commands");
            assert.equal(afterFail.auth?.label, "Max", "must retain auth");
            assert.equal(
                afterFail.usageLimits?.windows[0]?.remainingPercent,
                80,
                "must retain usageLimits",
            );
            assert.equal(afterFail.quotaSummary, "Weekly 80% left");

            // Transient failure retention (timeout)
            claudeShouldFail = false;
            claudeShouldTimeout = true;
            await orchestrator.handleCommand({
                type: "driver.probe",
                driverInstanceId: "claude-cli",
            });
            const afterTimeout = orchestrator.providerStatus.getStatus("claude-cli")!;
            assert.equal(afterTimeout.status, "warning");
            assert.match(afterTimeout.detail ?? "", /timed out/iu);
            assert.equal(afterTimeout.version, "3.1.0");
            assert.equal(afterTimeout.models?.[0]?.id, "claude-opus-4-6");

            // driver.upsert ONLY probes the upserted driver!
            claudeShouldTimeout = false;
            const prevNativeProbes = native.probeCalls;
            const prevCodexProbes = codex.probeCalls;
            const prevClaudeProbes = claude.probeCalls;
            await orchestrator.handleCommand({
                type: "driver.upsert",
                config: {
                    id: "claude-custom",
                    name: "Claude Custom",
                    driver: "claude",
                    enabled: true,
                },
            });
            assert.equal(claude.probeCalls, prevClaudeProbes + 1);
            assert.equal(native.probeCalls, prevNativeProbes);
            assert.equal(codex.probeCalls, prevCodexProbes);

            // Cache file exists for claude-custom, and driver.delete removes it
            const customCachePath = orchestrator.providerStatus.getCacheFilePath("claude-custom");
            await stat(customCachePath);
            await orchestrator.handleCommand({
                type: "driver.delete",
                driverInstanceId: "claude-custom",
            });
            await assert.rejects(async () => await stat(customCachePath));

            // computeDriverStatusesDigest ignores volatile checkedAt
            const statuses = orchestrator.providerStatus.getStatuses();
            const altered = statuses.map((s) => ({ ...s, checkedAt: "2099-01-01T00:00:00.000Z" }));
            assert.equal(
                computeDriverStatusesDigest(statuses),
                computeDriverStatusesDigest(altered),
            );

            unsub();
        } finally {
            await orchestrator.close();
            store.close();
            await rm(tempDir, { recursive: true, force: true });
        }
    });

    it("3. ProviderStatusStore + Orchestrator: wires driver.refresh_models (with probe fallback) and driver_metadata_discovered", async () => {
        const tempDir = await mkdtemp(join(tmpdir(), "harness-w2c-meta-"));
        const store = new EventStore({ env: {} });
        const registry = new DriverRegistry();

        const codex = new ConfigurableTestDriver("codex", { withRefreshModels: true });
        const claude = new ConfigurableTestDriver("claude", { withRefreshModels: false });
        const native = new ConfigurableTestDriver("native");
        const acp = new ConfigurableTestDriver("acp");

        codex.onRefreshModels = async () => [
            { id: "gpt-5.4", label: "GPT 5.4", contextWindow: 400_000, isDefault: true },
            { id: "gpt-5.4-mini", label: "GPT 5.4 Mini", contextWindow: 200_000 },
        ];
        claude.onProbe = async () => ({
            available: true,
            installed: true,
            status: "ready",
            modelDescriptors: [{ id: "claude-sonnet-4-6", isDefault: true }],
        });

        native.onRunTurn = async (_inst, ctx) => {
            ctx.emit({
                type: "driver_metadata_discovered",
                models: [{ id: "native-pro", label: "Native Pro", contextWindow: 256_000 }],
                modes: ["plan", "workspace-auto"],
                commands: [
                    { name: "audit", description: "Run security audit", source: "provider" },
                ],
                contextWindow: 256_000,
            });
            return { status: "completed", assistantText: "discovered" };
        };

        registry.register(native).register(claude).register(codex).register(acp);

        const orchestrator = new HarnessOrchestrator({
            store,
            registry,
            dataDir: tempDir,
            autoBackgroundRefresh: false,
        });
        await orchestrator.start();

        try {
            // CommandValidation validates driver.refresh_models & driver.refresh_usage
            assert.deepEqual(
                validateHarnessCommand({
                    type: "driver.refresh_models",
                    driverInstanceId: "codex-cli",
                }),
                { type: "driver.refresh_models", driverInstanceId: "codex-cli" },
            );
            assert.deepEqual(
                validateHarnessCommand({
                    type: "driver.refresh_usage",
                    driverInstanceId: "codex-cli",
                }),
                { type: "driver.refresh_usage", driverInstanceId: "codex-cli" },
            );

            // driver.refresh_models uses driver.refreshModels when implemented
            const events: StoredEventEnvelope[] = [];
            const unsub = store.subscribe((env) => events.push(env));

            const codexRes = (await orchestrator.handleCommand({
                type: "driver.refresh_models",
                driverInstanceId: "codex-cli",
            })) as { driverInstanceId: string; modelCount: number };
            assert.equal(codex.refreshModelsCalls, 1);
            assert.equal(codex.probeCalls, 0);
            assert.equal(codexRes.modelCount, 2);
            assert.ok(events.some((e) => e.event.type === "drivers.updated"));

            // Persisted to disk cache
            const codexDisk = JSON.parse(
                await readFile(orchestrator.providerStatus.getCacheFilePath("codex-cli"), "utf8"),
            ) as DriverStatusEntry;
            assert.ok(
                codexDisk.models?.some((m) => m.id === "gpt-5.4" && m.contextWindow === 400_000),
            );

            // Fallback to probe when refreshModels is undefined
            const claudeRes = (await orchestrator.handleCommand({
                type: "driver.refresh_models",
                driverInstanceId: "claude-cli",
            })) as { driverInstanceId: string; modelCount: number };
            assert.equal(claude.probeCalls, 1);
            assert.equal(claudeRes.modelCount, 1);

            // driver_metadata_discovered during turn merges into disk cache + emits thread.usage_updated
            const { projectId } = (await orchestrator.handleCommand({
                type: "project.create",
                name: "MetaProj",
                target: { instance: "local", path: tempDir },
            })) as { projectId: string };
            const { threadId } = (await orchestrator.handleCommand({
                type: "thread.create",
                projectId,
                driverInstanceId: "native-default",
                model: "native-pro",
            })) as { threadId: string };

            events.length = 0;
            await orchestrator.handleCommand({
                type: "thread.send",
                threadId,
                message: "hello",
            });
            await waitForCondition(() => store.getThread(threadId)?.runState === "completed");

            assert.ok(
                events.some(
                    (e) =>
                        e.event.type === "thread.usage_updated" &&
                        e.event.threadId === threadId &&
                        e.event.contextWindow === 256_000,
                ),
                "must emit thread.usage_updated when contextWindow is discovered",
            );
            assert.ok(
                events.some((e) => e.event.type === "drivers.updated"),
                "must emit drivers.updated when metadata changes",
            );

            const nativeStatus = orchestrator.providerStatus.getStatus("native-default")!;
            assert.ok(
                nativeStatus.models?.some(
                    (m) => m.id === "native-pro" && m.contextWindow === 256_000,
                ),
            );
            assert.deepEqual(nativeStatus.modes, ["plan", "workspace-auto"]);
            assert.ok(nativeStatus.commands?.some((c) => c.name === "audit"));

            // Also persisted on disk
            const nativeDisk = JSON.parse(
                await readFile(
                    orchestrator.providerStatus.getCacheFilePath("native-default"),
                    "utf8",
                ),
            ) as DriverStatusEntry;
            assert.ok(nativeDisk.models?.some((m) => m.id === "native-pro"));

            unsub();
        } finally {
            await orchestrator.close();
            store.close();
            await rm(tempDir, { recursive: true, force: true });
        }
    });

    it("4. UsageQuotaManager: HARD ANTI-SPAM (zero auto probes), 15m floor, disk-persisted cooldown across restarts & sibling instances, single-flight, 429 exponential backoff, generic error cooldown & passive ingestion", async () => {
        const tempDir = await mkdtemp(join(tmpdir(), "harness-w2c-usage-"));
        const dbPath = join(tempDir, "harness.db");

        let fakeNow = Date.parse("2026-06-01T12:00:00.000Z");
        const clock = (): number => fakeNow;

        try {
            // Verify hard 15m minimum floor when minCooldownMs is NOT explicitly lowered
            const floorMgr = new UsageQuotaManager({
                dataDir: tempDir,
                cooldownMs: 1_000, // attempt to pass 1s -> MUST be clamped to 15m!
                now: clock,
            });
            const probeDriver = new ConfigurableTestDriver("codex");
            const cfgA: DriverInstanceConfig = {
                id: "codex-a",
                name: "Codex A",
                driver: "codex",
                enabled: true,
                extraEnv: { CODEX_HOME: "/tmp/shared-codex-home", OPENAI_API_KEY: "sk-secret-xyz" },
            };
            const cfgB: DriverInstanceConfig = {
                id: "codex-b",
                name: "Codex B (Sibling)",
                driver: "codex",
                enabled: true,
                extraEnv: { OPENAI_API_KEY: "sk-secret-xyz", CODEX_HOME: "/tmp/shared-codex-home" },
            };
            const cfgDifferent: DriverInstanceConfig = {
                id: "codex-c",
                name: "Codex C",
                driver: "codex",
                enabled: true,
                extraEnv: { CODEX_HOME: "/tmp/other-codex-home" },
            };

            // Sibling instances with same credentials/home (even different key order!) share hash
            assert.equal(
                computeUsageCredentialHash(cfgA),
                computeUsageCredentialHash(cfgB),
                "sibling instances sharing CLI home/account must share credential hash",
            );
            assert.notEqual(
                computeUsageCredentialHash(cfgA),
                computeUsageCredentialHash(cfgDifferent),
            );

            // First active refresh succeeds and enforces >= 15m cooldown floor!
            const firstRes = await floorMgr.refreshUsage(cfgA, probeDriver);
            assert.equal(firstRes.skipped, false);
            assert.equal(firstRes.refreshed, true);
            assert.equal(probeDriver.probeUsageCalls, 1);
            assert.equal(firstRes.quotaSummary, "Weekly 75% left · 5h 65% left");
            const nextAllowedMs = Date.parse(firstRes.nextAllowedAt!);
            assert.equal(
                nextAllowedMs - fakeNow,
                MIN_USAGE_COOLDOWN_MS,
                "cooldownMs < 15m must be clamped to 15m hard minimum floor",
            );

            // Check 0o600 disk file and NO raw secret in filename or file contents
            const usageFiles = await readdir(floorMgr.cacheDir);
            assert.equal(usageFiles.length, 1);
            assert.ok(!usageFiles[0]!.includes("sk-secret-xyz"));
            const usageFilePath = floorMgr.getCacheFilePath(cfgA);
            assert.equal((await stat(usageFilePath)).mode & 0o777, 0o600);
            const usageDiskText = await readFile(usageFilePath, "utf8");
            assert.ok(!usageDiskText.includes("sk-secret-xyz"));

            // Advance 10 minutes (still inside 15m floor): SIBLING instance B is skipped with ZERO calls!
            fakeNow += 10 * 60_000;
            const siblingSkip = await floorMgr.refreshUsage(cfgB, probeDriver);
            assert.equal(siblingSkip.skipped, true);
            assert.equal(siblingSkip.reason, "cooldown");
            assert.equal(
                probeDriver.probeUsageCalls,
                1,
                "cooldown must make ZERO probeUsage calls",
            );

            // Simulate daemon restart (brand-new UsageQuotaManager reading disk): STILL in cooldown!
            const restartedMgr = new UsageQuotaManager({
                dataDir: tempDir,
                now: clock,
            });
            const restartSkip = await restartedMgr.refreshUsage(cfgA, probeDriver);
            assert.equal(restartSkip.skipped, true);
            assert.equal(restartSkip.reason, "cooldown");
            assert.equal(probeDriver.probeUsageCalls, 1, "disk cooldown must survive restart");

            // Unsupported / disabled driver returns skipped/unsupported with ZERO calls
            const noUsageDriver = new ConfigurableTestDriver("native", { withProbeUsage: false });
            const unsupportedRes = await restartedMgr.refreshUsage(
                { id: "native-default", name: "Native", driver: "native", enabled: true },
                noUsageDriver,
            );
            assert.equal(unsupportedRes.skipped, true);
            assert.equal(unsupportedRes.reason, "unsupported");
            assert.equal(unsupportedRes.limits.unsupported, true);
            assert.equal(noUsageDriver.probeUsageCalls, 0);

            const disabledRes = await restartedMgr.refreshUsage(
                { ...cfgA, enabled: false },
                probeDriver,
            );
            assert.equal(disabledRes.skipped, true);
            assert.equal(disabledRes.reason, "unsupported");
            assert.equal(probeDriver.probeUsageCalls, 1);

            // Default cooldown is 30 minutes
            fakeNow += 6 * 60_000; // now past 15m
            const defaultRes = await restartedMgr.refreshUsage(cfgA, probeDriver);
            assert.equal(defaultRes.refreshed, true);
            assert.equal(probeDriver.probeUsageCalls, 2);
            assert.equal(
                Date.parse(defaultRes.nextAllowedAt!) - fakeNow,
                DEFAULT_USAGE_COOLDOWN_MS,
                "default cooldown must be 30 minutes",
            );

            // Single-flight lock keyed by credentialKey across concurrent sibling calls
            fakeNow += 31 * 60_000;
            let releaseUsage!: () => void;
            probeDriver.onProbeUsage = async () => {
                await new Promise<void>((r) => {
                    releaseUsage = r;
                });
                return {
                    checkedAt: new Date(fakeNow).toISOString(),
                    source: "active_probe",
                    windows: [
                        {
                            id: "weekly",
                            kind: "weekly",
                            label: "Weekly",
                            usedPercent: 30,
                            remainingPercent: 70,
                        },
                    ],
                };
            };
            const sf1 = restartedMgr.refreshUsage(cfgA, probeDriver);
            const sf2 = restartedMgr.refreshUsage(cfgB, probeDriver);
            await waitForCondition(() => typeof releaseUsage === "function");
            releaseUsage();
            const [sfr1, sfr2] = await Promise.all([sf1, sf2]);
            assert.equal(probeDriver.probeUsageCalls, 3, "single-flight must dedup sibling calls");
            assert.equal(sfr1.limits.windows[0]?.remainingPercent, 70);
            assert.equal(sfr2.limits.windows[0]?.remainingPercent, 70);

            // 429 exponential backoff: 30m -> 60m -> 120m -> 240m -> 360m while preserving last good windows!
            probeDriver.onProbeUsage = async () => {
                throw new Error("HTTP 429 Too Many Requests: rate limit exceeded");
            };
            const expectedBackoffMins = [30, 60, 120, 240, 360, 360];
            for (const expectedMins of expectedBackoffMins) {
                fakeNow += 400 * 60_000; // jump past previous backoff
                const errRes = await restartedMgr.refreshUsage(cfgA, probeDriver);
                assert.equal(errRes.refreshed, false);
                assert.equal(errRes.rateLimited, true);
                assert.equal(
                    Date.parse(errRes.backoffUntil!) - fakeNow,
                    expectedMins * 60_000,
                    `expected ${expectedMins}m backoff`,
                );
                assert.equal(
                    errRes.limits.windows[0]?.remainingPercent,
                    70,
                    "429 backoff must preserve last good limits.windows",
                );
                // Immediately retrying inside backoff returns cooldown with ZERO calls
                const callsBefore: number = probeDriver.probeUsageCalls;
                const blocked = await restartedMgr.refreshUsage(cfgA, probeDriver);
                assert.equal(blocked.skipped, true);
                assert.equal(blocked.reason, "cooldown");
                assert.equal(probeDriver.probeUsageCalls, callsBefore);
            }

            // Generic error preserves last good windows and enforces 15m minimum nextAllowedAt
            fakeNow += 400 * 60_000;
            probeDriver.onProbeUsage = async () => {
                throw new Error("ECONNREFUSED local daemon");
            };
            const genErr = await restartedMgr.refreshUsage(cfgA, probeDriver);
            assert.equal(genErr.refreshed, false);
            assert.equal(genErr.rateLimited, false);
            assert.equal(Date.parse(genErr.nextAllowedAt!) - fakeNow, MIN_USAGE_COOLDOWN_MS);
            assert.equal(genErr.limits.windows[0]?.remainingPercent, 70);

            // End-to-end Orchestrator test: anti-spam across ALL lifecycle actions + Layer A passive + Layer B manual
            const orchStore = new EventStore({ dbPath, env: {} });
            const orchRegistry = new DriverRegistry();
            const orchNative = new ConfigurableTestDriver("native", { withProbeUsage: false });
            const orchClaude = new ConfigurableTestDriver("claude");
            const orchCodex = new ConfigurableTestDriver("codex");
            const orchAcp = new ConfigurableTestDriver("acp");

            let passiveRemaining = 65;
            orchClaude.onRunTurn = async (_inst, ctx) => {
                ctx.emit({
                    type: "rate_limit_update",
                    limits: {
                        checkedAt: new Date(fakeNow).toISOString(),
                        source: "passive_stream",
                        windows: [
                            {
                                id: "weekly",
                                kind: "weekly",
                                label: "Weekly",
                                usedPercent: 25,
                                remainingPercent: 75,
                            },
                            {
                                id: "5h",
                                kind: "session",
                                label: "5h",
                                usedPercent: 100 - passiveRemaining,
                                remainingPercent: passiveRemaining,
                            },
                        ],
                    },
                });
                return { status: "completed", assistantText: "passive ok" };
            };

            orchRegistry
                .register(orchNative)
                .register(orchClaude)
                .register(orchCodex)
                .register(orchAcp);

            const orch = new HarnessOrchestrator({
                store: orchStore,
                registry: orchRegistry,
                dataDir: join(tempDir, "orch"),
                backgroundRefreshDelayMs: 0,
                autoBackgroundRefresh: true,
                usageNow: clock,
            });
            await orch.start();
            await waitForCondition(() => orchClaude.probeCalls === 1 && orchCodex.probeCalls === 1);

            // Lifecycle actions MUST trigger ZERO probeUsage calls!
            await orch.getShellSnapshot();
            await orch.handleCommand({ type: "driver.probe" });
            await orch.handleCommand({
                type: "driver.upsert",
                config: { ...orchStore.getDriverConfig("claude-cli")!, name: "Claude Updated" },
            });
            await orch.handleCommand({
                type: "driver.refresh_models",
                driverInstanceId: "codex-cli",
            });
            assert.equal(orchClaude.probeUsageCalls, 0);
            assert.equal(orchCodex.probeUsageCalls, 0);
            assert.equal(orchAcp.probeUsageCalls, 0);

            // Layer A: passive rate_limit_update during turn attaches usageLimits + quotaSummary
            const { projectId } = (await orch.handleCommand({
                type: "project.create",
                name: "UsageProj",
                target: { instance: "local", path: tempDir },
            })) as { projectId: string };
            const { threadId } = (await orch.handleCommand({
                type: "thread.create",
                projectId,
                driverInstanceId: "claude-cli",
            })) as { threadId: string };

            const driverUpdates: StoredEventEnvelope[] = [];
            const unsub = orchStore.subscribe((env) => {
                if (env.event.type === "drivers.updated") driverUpdates.push(env);
            });

            await orch.handleCommand({ type: "thread.send", threadId, message: "turn 1" });
            await waitForCondition(() => orchStore.getThread(threadId)?.runState === "completed");

            assert.equal(
                driverUpdates.length,
                1,
                "passive update should emit drivers.updated once",
            );
            const claudeAfterPassive = orch.providerStatus.getStatus("claude-cli")!;
            assert.equal(claudeAfterPassive.quotaSummary, "Weekly 75% left · 5h 65% left");
            assert.equal(claudeAfterPassive.usageLimits?.source, "passive_stream");
            assert.equal(orchClaude.probeUsageCalls, 0, "passive ingestion must make ZERO probes");

            // Identical passive update skips redundant write & drivers.updated broadcast!
            await orch.handleCommand({ type: "thread.send", threadId, message: "turn 2" });
            await waitForCondition(
                () =>
                    orchStore.listTurns(threadId).length === 2 &&
                    orchStore.getThread(threadId)?.runState === "completed",
            );
            assert.equal(
                driverUpdates.length,
                1,
                "identical passive rate_limit_update must skip redundant drivers.updated",
            );

            // Meaningful passive change updates disk cache, quotaSummary, and emits drivers.updated
            passiveRemaining = 55;
            await orch.handleCommand({ type: "thread.send", threadId, message: "turn 3" });
            await waitForCondition(
                () =>
                    orchStore.listTurns(threadId).length === 3 &&
                    orchStore.getThread(threadId)?.runState === "completed",
            );
            assert.equal(driverUpdates.length, 2);
            assert.equal(
                orch.providerStatus.getStatus("claude-cli")?.quotaSummary,
                "Weekly 75% left · 5h 55% left",
            );

            // Layer B: manual driver.refresh_usage executes once, then cooldown skips second call
            const manual1 = (await orch.handleCommand({
                type: "driver.refresh_usage",
                driverInstanceId: "codex-cli",
            })) as { skipped: boolean; refreshed: boolean; quotaSummary?: string };
            assert.equal(manual1.skipped, false);
            assert.equal(manual1.refreshed, true);
            assert.equal(manual1.quotaSummary, "Weekly 75% left · 5h 65% left");
            assert.equal(orchCodex.probeUsageCalls, 1);

            const manual2 = (await orch.handleCommand({
                type: "driver.refresh_usage",
                driverInstanceId: "codex-cli",
            })) as { skipped: boolean; reason?: string; nextAllowedAt?: string };
            assert.equal(manual2.skipped, true);
            assert.equal(manual2.reason, "cooldown");
            assert.ok(manual2.nextAllowedAt);
            assert.equal(orchCodex.probeUsageCalls, 1);

            assert.equal(
                formatQuotaSummary({
                    checkedAt: new Date(fakeNow).toISOString(),
                    source: "active_probe",
                    windows: [
                        {
                            id: "w",
                            kind: "weekly",
                            label: "Weekly",
                            usedPercent: 25,
                            remainingPercent: 75,
                        },
                        {
                            id: "s",
                            kind: "session",
                            label: "5-hour",
                            usedPercent: 35,
                            remainingPercent: 65,
                        },
                    ],
                }),
                "Weekly 75% left · 5h 65% left",
            );

            unsub();
            await orch.close();
            orchStore.close();
        } finally {
            await rm(tempDir, { recursive: true, force: true });
        }
    });

    it("5. SkillScanner: YAML frontmatter, personal/system + workspace-scoped roots (NOT process.cwd), bounded safety limits & real $skill/:skill expansion across drivers", async () => {
        const tempDir = await mkdtemp(join(tmpdir(), "harness-w2c-skills-"));
        const fakeHome = join(tempDir, "home");
        const projA = join(tempDir, "project-a");
        const projB = join(tempDir, "project-b");

        try {
            // 1. Unit test YAML frontmatter parsing (quotes, colons, folded >, literal |, user-invocable: false)
            const folded = parseSkillFrontmatter(
                [
                    "---",
                    'name: "auth-debug"',
                    "description: >",
                    "  Debug OAuth2: token refresh",
                    "  and session: expiry issues.",
                    'argument-hint: "<endpoint>"',
                    "---",
                    "# Body",
                ].join("\n"),
            );
            assert.equal(folded.name, "auth-debug");
            assert.equal(
                folded.description,
                "Debug OAuth2: token refresh and session: expiry issues.",
            );
            assert.equal(folded.argumentHint, "<endpoint>");
            assert.equal(folded.userInvocable, true);

            const literal = parseSkillFrontmatter(
                [
                    "---",
                    "name: multi-line",
                    "description: |",
                    "  Line one: alpha",
                    "  Line two: beta",
                    "user-invocable: false",
                    "---",
                ].join("\n"),
            );
            assert.equal(literal.name, "multi-line");
            assert.equal(literal.description, "Line one: alpha\nLine two: beta");
            assert.equal(literal.userInvocable, false);

            const colonUnquoted = parseSkillFrontmatter(
                [
                    "---",
                    "name: quick-fix",
                    "description: Use when: fixing lint: errors fast",
                    "---",
                ].join("\n"),
            );
            assert.equal(colonUnquoted.description, "Use when: fixing lint: errors fast");

            // 2. Unit test extractSkillTokens (ignores currency $100 and URLs https://)
            assert.deepEqual(
                extractSkillTokens(
                    "Spent $100 and $42.50 at https://example.com:8080/path and http://localhost:3000; run $code-review, :deploy-check, and ($v1.2-audit).",
                ),
                ["code-review", "deploy-check", "v1.2-audit"],
            );
            assert.deepEqual(extractSkillTokens("Costs $500 only, visit https://google.com"), []);

            // 3. Create skills across personal/system and workspace roots
            const writeSkill = async (
                dir: string,
                skillName: string,
                content: string,
            ): Promise<string> => {
                const skillDir = join(dir, skillName);
                await mkdir(skillDir, { recursive: true });
                const filePath = join(skillDir, "SKILL.md");
                await writeFile(filePath, content, "utf8");
                return filePath;
            };

            // System & personal roots
            await writeSkill(
                join(fakeHome, ".devshell", "skills"),
                "sys-diag",
                "---\nname: sys-diag\ndescription: System diagnostics\n---\nRun sys diag steps.",
            );
            await writeSkill(
                join(fakeHome, ".claude", "skills"),
                "claude-helper",
                "---\nname: claude-helper\ndescription: Personal Claude helper\n---\nClaude helper instructions.",
            );
            await writeSkill(
                join(fakeHome, ".codex", "skills"),
                "codex-helper",
                "---\nname: codex-helper\ndescription: Personal Codex helper\n---\nCodex helper instructions.",
            );
            await writeSkill(
                join(fakeHome, ".gemini", "config", "skills"),
                "gemini-cfg",
                "---\nname: gemini-cfg\ndescription: Gemini config skill\n---\nGemini cfg body.",
            );
            await writeSkill(
                join(fakeHome, ".gemini", "antigravity-cli", "skills"),
                "agy-helper",
                "---\nname: agy-helper\ndescription: Antigravity CLI skill\n---\nAgy body.",
            );

            // Workspace projA roots
            const repoSkillPath = await writeSkill(
                join(projA, ".agents", "skills"),
                "code-review",
                "---\nname: code-review\ndescription: Review: PR diffs carefully\n---\n1. Check types\n2. Check tests",
            );
            await writeSkill(
                join(projA, ".agent", "skills"),
                "alt-repo-skill",
                "---\nname: alt-repo-skill\ndescription: Alt repo skill\n---\nAlt repo body.",
            );
            await writeSkill(
                join(projA, ".claude", "skills"),
                "proj-claude",
                "---\nname: proj-claude\ndescription: Project Claude skill\n---\nProject Claude body.",
            );
            await writeSkill(
                join(projA, ".gemini", "skills"),
                "proj-gemini",
                "---\nname: proj-gemini\ndescription: Project Gemini skill\n---\nProject Gemini body.",
            );
            // Non-invocable skill MUST be skipped
            await writeSkill(
                join(projA, ".agents", "skills"),
                "hidden-internal",
                "---\nname: hidden-internal\ndescription: Internal only\nuser-invocable: false\n---\nHidden.",
            );
            // Oversized skill (>64KB) MUST be skipped
            await writeSkill(
                join(projA, ".agents", "skills"),
                "too-big",
                `---\nname: too-big\ndescription: Huge\n---\n${"A".repeat(MAX_SKILL_FILE_BYTES + 512)}`,
            );
            // Large skill (24KB: under 64KB scan cap, over 16KB inject cap) MUST be truncated on injection
            await writeSkill(
                join(projA, ".agents", "skills"),
                "large-skill",
                `---\nname: large-skill\ndescription: Large injectable skill\n---\n${"X".repeat(MAX_SKILL_INJECT_BYTES + 4096)}`,
            );
            // Extra skills to verify MAX_SKILLS_PER_TURN = 3 cap
            await writeSkill(
                join(projA, ".agents", "skills"),
                "skill-four",
                "---\nname: skill-four\ndescription: Fourth skill\n---\nFourth body.",
            );

            // Verify scanner roots never include process.cwd()
            const scanner = new SkillScanner({ homeDir: fakeHome });
            const scanRoots = scanner.buildScanRoots([projA]);
            assert.ok(
                !scanRoots.some((r) => r.dir.startsWith(join(process.cwd(), ".agents"))),
                "SkillScanner must NOT scan process.cwd()",
            );

            const discovered = await scanner.scan([projA]);
            const byName = new Map(discovered.map((s) => [s.name, s]));

            assert.equal(byName.get("sys-diag")?.scope, "system");
            assert.equal(byName.get("claude-helper")?.scope, "personal");
            assert.equal(byName.get("codex-helper")?.scope, "personal");
            assert.equal(byName.get("gemini-cfg")?.scope, "personal");
            assert.equal(byName.get("agy-helper")?.scope, "personal");
            assert.equal(byName.get("code-review")?.scope, "repo");
            assert.equal(byName.get("code-review")?.skillPath, repoSkillPath);
            assert.equal(byName.get("alt-repo-skill")?.scope, "repo");
            assert.equal(byName.get("proj-claude")?.scope, "project");
            assert.equal(byName.get("proj-gemini")?.scope, "project");
            assert.equal(
                byName.has("hidden-internal"),
                false,
                "user-invocable: false must be skipped",
            );
            assert.equal(byName.has("too-big"), false, "files > 64KB must be skipped");

            // Bounded maxEntries safety limit
            const tinyScanner = new SkillScanner({ homeDir: fakeHome, maxEntries: 2 });
            const bounded = await tinyScanner.scan([projA]);
            assert.ok(
                bounded.length <= 2,
                `expected <= 2 skills with maxEntries=2, got ${bounded.length}`,
            );

            // 4. End-to-end Orchestrator integration: ShellSnapshot discovers registered project skills
            //    and #executeTurn expands $skill / :skill into prompt (max 3 skills, 16KB cap each)
            const store = new EventStore({ env: {} });
            const registry = new DriverRegistry();
            const native = new ConfigurableTestDriver("native");
            const claude = new ConfigurableTestDriver("claude");
            const codex = new ConfigurableTestDriver("codex");
            const acp = new ConfigurableTestDriver("acp");
            registry.register(native).register(claude).register(codex).register(acp);

            const orchestrator = new HarnessOrchestrator({
                store,
                registry,
                dataDir: join(tempDir, "data"),
                homeDir: fakeHome,
                autoBackgroundRefresh: false,
            });
            await orchestrator.start();

            try {
                await mkdir(projB, { recursive: true });
                const { projectId: projAId } = (await orchestrator.handleCommand({
                    type: "project.create",
                    name: "Project A",
                    target: { instance: "local", path: projA },
                })) as { projectId: string };
                const { projectId: projBId } = (await orchestrator.handleCommand({
                    type: "project.create",
                    name: "Project B",
                    target: { instance: "local", path: projB },
                })) as { projectId: string };

                // ShellSnapshot includes registered local project skills
                const snap = await orchestrator.getShellSnapshot();
                assert.ok(snap.skills?.some((s) => s.name === "code-review" && s.scope === "repo"));
                assert.ok(snap.skills?.some((s) => s.name === "sys-diag" && s.scope === "system"));

                // Thread in projA on native-default activates $code-review, :proj-claude, /skill:large-skill, and ignores 4th ($skill-four), $100, https://...
                const { threadId: threadA } = (await orchestrator.handleCommand({
                    type: "thread.create",
                    projectId: projAId,
                    driverInstanceId: "native-default",
                })) as { threadId: string };

                const rawPrompt =
                    "Cost is $100 at https://example.com; please run $code-review, :proj-claude, /skill:large-skill, and $skill-four.";
                await orchestrator.handleCommand({
                    type: "thread.send",
                    threadId: threadA,
                    message: rawPrompt,
                });
                await waitForCondition(() => store.getThread(threadA)?.runState === "completed");

                assert.equal(native.receivedPrompts.length, 1);
                const sentPrompt = native.receivedPrompts[0]!;
                assert.ok(sentPrompt.includes("[Activated Skill: code-review]"));
                assert.ok(sentPrompt.includes("1. Check types"));
                assert.ok(sentPrompt.includes("[Activated Skill: proj-claude]"));
                assert.ok(sentPrompt.includes("Project Claude body."));
                assert.ok(sentPrompt.includes("[Activated Skill: large-skill]"));
                assert.ok(sentPrompt.includes("...[truncated]"), "skills > 16KB must be truncated");
                assert.ok(
                    !sentPrompt.includes("[Activated Skill: skill-four]"),
                    `must cap at MAX_SKILLS_PER_TURN (${MAX_SKILLS_PER_TURN})`,
                );
                assert.ok(sentPrompt.endsWith(rawPrompt));

                // Persisted user_message keeps the original clean prompt!
                const items = store.listItems(threadA);
                const userMsg = items.find((item) => item.kind === "user_message");
                assert.ok(userMsg && userMsg.kind === "user_message");
                assert.equal(userMsg.text, rawPrompt);

                // Workspace scoping on native-default: Thread in projB MUST NOT expand projA's repo skill!
                const { threadId: threadB } = (await orchestrator.handleCommand({
                    type: "thread.create",
                    projectId: projBId,
                    driverInstanceId: "native-default",
                })) as { threadId: string };
                await orchestrator.handleCommand({
                    type: "thread.send",
                    threadId: threadB,
                    message: "请使用$code-review和:sys-diag（含$50）",
                });
                await waitForCondition(() => store.getThread(threadB)?.runState === "completed");

                const promptB = native.receivedPrompts[1]!;
                assert.ok(
                    !promptB.includes("[Activated Skill: code-review]"),
                    "projA repo skill must not leak into projB thread",
                );
                assert.ok(
                    promptB.includes("[Activated Skill: sys-diag]"),
                    "system skill must expand in projB thread (including CJK boundaries)",
                );

                // Non-native CLI drivers (claude-cli, codex-cli) MUST NOT have raw SKILL.md injected into prompts
                const { threadId: threadClaude } = (await orchestrator.handleCommand({
                    type: "thread.create",
                    projectId: projAId,
                    driverInstanceId: "claude-cli",
                })) as { threadId: string };
                await orchestrator.handleCommand({
                    type: "thread.send",
                    threadId: threadClaude,
                    message: "Please run $code-review",
                });
                await waitForCondition(
                    () => store.getThread(threadClaude)?.runState === "completed",
                );
                assert.equal(claude.receivedPrompts[0], "Please run $code-review");

                const { threadId: threadCodex } = (await orchestrator.handleCommand({
                    type: "thread.create",
                    projectId: projBId,
                    driverInstanceId: "codex-cli",
                })) as { threadId: string };
                await orchestrator.handleCommand({
                    type: "thread.send",
                    threadId: threadCodex,
                    message: "Try :sys-diag",
                });
                await waitForCondition(
                    () => store.getThread(threadCodex)?.runState === "completed",
                );
                assert.equal(codex.receivedPrompts[0], "Try :sys-diag");
            } finally {
                await orchestrator.close();
                store.close();
            }
        } finally {
            await rm(tempDir, { recursive: true, force: true });
        }
    });
});
