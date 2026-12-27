import { mkdir, mkdtemp, readdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, it } from "node:test";

import type { DriverInstanceConfig, DriverStatusEntry } from "@portable-devshell/harness-contracts";
import type { DriverHealthStatus } from "@portable-devshell/harness-driver-core";
import { NativeDriver } from "@portable-devshell/harness-driver-native";

import {
    DEFAULT_USAGE_COOLDOWN_MS,
    EventStore,
    MAX_SKILLS_PER_TURN,
    MAX_SKILL_FILE_BYTES,
    MAX_SKILL_INJECT_BYTES,
    MIN_USAGE_COOLDOWN_MS,
    OrchestratorError,
    SkillScanner,
    UsageQuotaManager,
    computeDriverStatusesDigest,
    computeUsageCredentialHash,
    extractSkillTokens,
    formatQuotaSummary,
    isCorrelated,
    orderDriverConfigs,
    orderDriverStatuses,
    parseSkillFrontmatter,
} from "../src/index.js";

import {
    createDaemonHarness,
    createMockDriver,
    deq,
    eq,
    gate,
    mkAllDrivers,
    mkWin,
    ok,
    rejects,
    sleep,
    waitFor,
} from "./DaemonTestSupport.js";

const ORDER = ["native-default", "codex-cli", "claude-cli", "agy-acp", "acp-generic"];

describe("Provider Status, Driver Ordering, Usage Quota & Skill Scanner", () => {
    it("1. Driver seeding (agy-acp), env protocol selection, legacy mock row migration, deterministic order, disabled reject, & driver preference", async (t) => {
        const dir = await mkdtemp(join(tmpdir(), "harness-prov-order-"));
        const dbPath = join(dir, "harness.db");
        const s1 = new EventStore({ dbPath, env: {} });
        const initCfgs = s1.listDriverConfigs();
        deq(
            [initCfgs[0]?.apiProtocol, initCfgs[0]?.model, initCfgs[0]?.models],
            ["openai-responses", undefined, undefined],
        );
        deq(
            initCfgs.map((c) => c.id),
            ORDER,
        );
        const agy = s1.getDriverConfig("agy-acp");
        ok(agy && agy.command === "agy" && agy.enabled && agy.args?.[0] === "acp");
        s1.close();
        const gemStore = new EventStore({ dbPath: ":memory:", env: { GEMINI_API_KEY: "gem-key" } });
        eq(gemStore.getDriverConfig("native-default")?.apiProtocol, "google-gemini");
        eq(gemStore.getDriverConfig("native-default")?.model, undefined);
        gemStore.close();
        const h = await createDaemonHarness(t, {
            dbPath,
            dataDir: join(dir, "data"),
            env: { ANTHROPIC_API_KEY: "test-key" },
        });
        eq(h.cfg("native-default")?.apiProtocol, "anthropic-messages");
        eq(h.cfg("native-default")?.name, "Native Agent (Default)");
        eq(h.cfg("native-default")?.model, undefined);
        eq(h.cfg("native-default")?.models, undefined);
        eq(orderDriverConfigs([...h.store.listDriverConfigs()].reverse())[0]?.id, "native-default");
        deq(
            orderDriverStatuses([...(await h.orch.getDriverStatuses())].reverse()).map(
                (s) => s.config.id,
            ),
            ORDER,
        );
        const pid = await h.mkProj("Ord", dir);
        await rejects(
            () => h.mkT(pid, "acp-generic"),
            (e: unknown) => e instanceof OrchestratorError && e.code === "driver.disabled",
        );
        const mkDef = (x: typeof h, p: string) =>
            x.run<{ threadId: string }>({ type: "thread.create", projectId: p });
        eq(h.th((await mkDef(h, pid)).threadId)?.driverInstanceId, "native-default");
        const customDb = join(dir, "legacy.db");
        const cs1 = new EventStore({ dbPath: customDb, env: {} });
        cs1.close();
        const rawDb = new DatabaseSync(customDb);
        rawDb.prepare("UPDATE drivers SET config_json = ? WHERE id = 'native-default'").run(
            JSON.stringify({
                id: "native-default",
                name: "Legacy Custom Native",
                driver: "native",
                enabled: true,
                apiProtocol: "mock",
                model: "native-mock",
                models: ["native-mock", "gpt-5.4"],
            }),
        );
        rawDb.close();
        const cs2 = new EventStore({ dbPath: customDb, env: { OPENAI_API_KEY: "test-key" } });
        const migrated = cs2.getDriverConfig("native-default");
        deq(
            [migrated?.name, migrated?.apiProtocol, migrated?.model, migrated?.models],
            ["Legacy Custom Native", "openai-responses", undefined, ["gpt-5.4"]],
        );
        cs2.close();
        let codexOk = true;
        const avail = (k: "claude" | "codex" | "acp", fn: () => boolean) =>
            createMockDriver(k, {
                onProbe: async () => ({
                    available: fn(),
                    installed: fn(),
                    status: fn() ? "ready" : "error",
                }),
            });
        const sel = await createDaemonHarness(t, {
            drivers: [
                new NativeDriver({ env: {} }),
                avail("codex", () => codexOk),
                avail("claude", () => false),
                avail("acp", () => false),
            ],
        });
        t.after(() => rm(dir, { recursive: true, force: true }));
        await sel.orch.providerStatus.probeAllEnabled();
        const sp = await sel.mkProj("Sel", dir);
        eq(sel.th((await mkDef(sel, sp)).threadId)?.driverInstanceId, "codex-cli");
        codexOk = false;
        await sel.orch.providerStatus.probeAllEnabled();
        eq(sel.th((await mkDef(sel, sp)).threadId)?.driverInstanceId, "native-default");
    });

    it("2. ProviderStatusStore: 0o600 cache hydration, single-flight, background refresh, digest gate, transient vs uninstalled, refresh_models, cold-start, & metadata", async (t) => {
        const dir = await mkdtemp(join(tmpdir(), "harness-prov-store-"));
        const dbPath = join(dir, "harness.db");
        const [n1, c1, x1, a1] = mkAllDrivers();
        c1.onProbe = async () => ({
            available: true,
            installed: true,
            status: "ready",
            version: "2.1.0",
            modelDescriptors: [{ id: "claude-sonnet-4-6", contextWindow: 200_000 }],
            commands: [{ name: "compact", description: "Compact", source: "provider" }],
            auth: { status: "authenticated", email: "dev@example.com", label: "Pro" },
        });
        const h1 = await createDaemonHarness(t, {
            dataDir: dir,
            dbPath,
            drivers: [n1, c1, x1, a1],
        });
        h1.store.upsertDriverConfig({
            ...h1.cfg("claude-cli")!,
            extraEnv: { ANTHROPIC_API_KEY: "sk-ant-secret" },
        });
        await h1.run({ type: "driver.probe", driverInstanceId: "claude-cli" });
        deq([c1.probeCalls, n1.probeCalls], [1, 0]);
        const cPath = h1.orch.providerStatus.getCacheFilePath("claude-cli");
        const raw = await readFile(cPath, "utf8");
        ok(((await stat(cPath)).mode & 0o777) === 0o600 && !raw.includes("sk-ant-secret"));
        const parsed = JSON.parse(raw) as DriverStatusEntry;
        const cCfg = h1.cfg("claude-cli")!;
        ok(
            isCorrelated(parsed, cCfg) &&
                !isCorrelated(parsed, { ...cCfg, driver: "codex" }) &&
                !isCorrelated(parsed, { ...cCfg, id: "x" }),
        );
        await h1.cleanup();
        const d2 = mkAllDrivers();
        d2[1].onProbe = async () => (await sleep(2_000), { available: true });
        const h2 = await createDaemonHarness(t, { dataDir: dir, dbPath, drivers: d2 });
        const t0 = performance.now();
        const snap = await h2.orch.getShellSnapshot();
        ok(performance.now() - t0 < 250 && d2[1].probeCalls === 0);
        const hyd = snap.drivers.find((d) => d.config.id === "claude-cli");
        deq(
            [hyd?.version, hyd?.models?.[0]?.id, hyd?.commands?.[0]?.name, hyd?.auth?.email],
            ["2.1.0", "claude-sonnet-4-6", "compact", "dev@example.com"],
        );
        await h2.cleanup();
        const [n3, c3, x3, a3] = mkAllDrivers();
        let probeGate: ReturnType<typeof gate> | undefined = gate();
        let cMode: "ok" | "fail" | "timeout" | "uninstalled" = "ok";
        let cVer = "3.0.0";
        c3.onProbe = async (_i, sig) => {
            if (cMode === "timeout")
                return await new Promise<DriverHealthStatus>((_r, rej) =>
                    sig?.addEventListener("abort", () => rej(new Error("Probe timed out")), {
                        once: true,
                    }),
                );
            if (cMode === "fail") throw new Error("Transient CLI spawn failure");
            if (cMode === "uninstalled")
                return { available: false, installed: false, status: "error", detail: "Gone" };
            if (probeGate) await probeGate.p;
            return {
                available: true,
                installed: true,
                status: "ready",
                version: cVer,
                modelDescriptors: [{ id: "claude-opus-4-6", contextWindow: 200_000 }],
                commands: [{ name: "review", description: "R", source: "provider" }],
                auth: { status: "authenticated", label: "Max" },
            };
        };
        const h3 = await createDaemonHarness(t, {
            drivers: [n3, c3, x3, a3],
            orchestrator: {
                providerProbeTimeoutMs: 80,
                backgroundRefreshDelayMs: 0,
                autoBackgroundRefresh: true,
            },
            start: false,
        });
        await h3.orch.usageQuota.recordPassiveUpdate(h3.cfg("claude-cli")!, {
            checkedAt: new Date().toISOString(),
            source: "passive_stream",
            windows: [mkWin("weekly", 80)],
        });
        await h3.orch.start();
        await waitFor(() => c3.probeCalls === 1);
        const ps = h3.orch.providerStatus;
        const [p1, p2] = [ps.probeInstance("claude-cli"), ps.probeInstance("claude-cli")];
        eq(c3.probeCalls, 1);
        probeGate.resolve();
        probeGate = undefined;
        eq((await Promise.all([p1, p2]))[0].version, "3.0.0");
        await waitFor(() => n3.probeCalls === 1 && x3.probeCalls === 1 && a3.probeCalls === 1);
        ok(!a3.probedIds.includes("acp-generic"));
        eq(n3.probeUsageCalls + c3.probeUsageCalls + x3.probeUsageCalls + a3.probeUsageCalls, 0);
        ps.scheduleBackgroundRefresh(0);
        await sleep(25);
        eq(n3.probeCalls, 1);
        const dW = h3.watch("drivers.updated");
        const probeCl = () => h3.run({ type: "driver.probe", driverInstanceId: "claude-cli" });
        await probeCl();
        eq(dW.list.length, 0);
        cVer = "3.1.0";
        await probeCl();
        eq(dW.list.length, 1);
        for (const [m, re] of [
            ["fail", /Transient/u],
            ["timeout", /timed out/iu],
        ] as const) {
            cMode = m;
            await probeCl();
            const s = h3.st("claude-cli")!;
            ok(s.status === "warning" && re.test(s.detail ?? "") && s.version === "3.1.0");
            ok(s.models?.[0]?.id === "claude-opus-4-6" && s.quotaSummary === "Weekly 80% left");
        }
        cMode = "uninstalled";
        await probeCl();
        deq([h3.st("claude-cli")?.status, h3.st("claude-cli")?.installed], ["error", false]);
        cMode = "ok";
        const prevN = n3.probeCalls;
        await h3.run({
            type: "driver.upsert",
            config: { id: "claude-custom", name: "C", driver: "claude", enabled: true },
        });
        eq(n3.probeCalls, prevN);
        const custCache = ps.getCacheFilePath("claude-custom");
        await stat(custCache);
        await h3.run({ type: "driver.delete", driverInstanceId: "claude-custom" });
        await rejects(() => stat(custCache));
        const sts = ps.getStatuses();
        eq(
            computeDriverStatusesDigest(sts),
            computeDriverStatusesDigest(
                sts.map((s) => ({ ...s, checkedAt: "2099-01-01T00:00:00.000Z" })),
            ),
        );
        const codexM = createMockDriver("codex", {
            onRefreshModels: async () => (
                await sleep(30),
                [{ id: "gpt-5.4", contextWindow: 400_000, isDefault: true }, { id: "gpt-5.4-mini" }]
            ),
        });
        const claudeNoRef = createMockDriver("claude", {
            withRefreshModels: false,
            onProbe: async () => ({
                available: true,
                installed: true,
                status: "ready",
                modelDescriptors: [{ id: "claude-sonnet-4-6", isDefault: true }],
            }),
        });
        const acpCold = createMockDriver("acp", {
            onProbe: async () => ({
                available: true,
                installed: true,
                status: "ready",
                version: "1.2.3",
                models: [],
            }),
            onRefreshModels: async () => [
                { id: "gemini-2.5-pro", isDefault: true },
                { id: "claude-sonnet-4-6" },
            ],
        });
        const natMeta = createMockDriver("native", {
            onRunTurn: async (_i, ctx) => {
                ctx.emit({
                    type: "driver_metadata_discovered",
                    models: [{ id: "native-pro", contextWindow: 256_000 }],
                    modes: ["plan", "workspace-auto"],
                    commands: [{ name: "audit", description: "A", source: "provider" }],
                    contextWindow: 256_000,
                });
                return { status: "completed", assistantText: "ok" };
            },
        });
        const h4 = await createDaemonHarness(t, {
            drivers: [natMeta, claudeNoRef, codexM, acpCold],
        });
        t.after(() => rm(dir, { recursive: true, force: true }));
        const [rm1, rm2] = await Promise.all([
            h4.orch.providerStatus.refreshModels("codex-cli"),
            h4.orch.providerStatus.refreshModels("codex-cli"),
        ]);
        deq(
            [codexM.refreshModelsCalls, codexM.probeCalls, rm1.models?.length, rm2.models?.length],
            [1, 0, 2, 2],
        );
        const clRef = await h4.run<{ modelCount: number }>({
            type: "driver.refresh_models",
            driverInstanceId: "claude-cli",
        });
        deq([clRef.modelCount, claudeNoRef.probeCalls], [1, 1]);
        await h4.orch.providerStatus.probeInstance("agy-acp");
        await waitFor(() => (h4.st("agy-acp")?.models?.length ?? 0) === 2);
        deq([acpCold.refreshModelsCalls, h4.st("agy-acp")?.modelsIncomplete], [1, false]);
        const { threadId } = await h4.mkThread(await h4.mkProj("M"), { model: "native-pro" });
        const mW = h4.watch("thread.usage_updated");
        await h4.sendWait(threadId, "hi");
        ok(
            mW.list.some(
                (e) => e.event.type === "thread.usage_updated" && e.event.contextWindow === 256_000,
            ),
        );
        deq(h4.st("native-default")?.modes, ["plan", "workspace-auto"]);
        const natCache = JSON.parse(
            await readFile(h4.orch.providerStatus.getCacheFilePath("native-default"), "utf8"),
        ) as DriverStatusEntry;
        ok(natCache.models?.some((m) => m.id === "native-pro"));

        // Preserves live-discovered contextWindow when later discovery omits contextWindow or refreshModels returns heuristic
        await h4.orch.providerStatus.mergeDiscoveredMetadata("agy-acp", {
            models: [{ id: "gemini-4-neon", label: "Gemini Neon" }],
            contextWindow: 512_000,
            activeModelId: "gemini-4-neon",
        });
        eq(h4.st("agy-acp")?.models?.find((m) => m.id === "gemini-4-neon")?.contextWindow, 512_000);
        await h4.orch.providerStatus.mergeDiscoveredMetadata("agy-acp", {
            models: [{ id: "gemini-4-neon", label: "Gemini Neon" }],
        });
        eq(h4.st("agy-acp")?.models?.find((m) => m.id === "gemini-4-neon")?.contextWindow, 512_000);
        acpCold.onRefreshModels = async () => [
            { id: "gemini-4-neon", label: "Gemini Neon", contextWindow: 1_000_000 },
        ];
        await h4.orch.providerStatus.refreshModels("agy-acp");
        eq(h4.st("agy-acp")?.models?.find((m) => m.id === "gemini-4-neon")?.contextWindow, 512_000);
    });

    it("3. UsageQuotaManager anti-spam: 15m floor, 30m default, hash, 0o600 cache, restart/sibling cooldown, single-flight, 429 backoff, passive precedence & Orchestrator", async (t) => {
        const dir = await mkdtemp(join(tmpdir(), "harness-prov-quota-"));
        let nowMs = Date.parse("2026-06-01T12:00:00.000Z");
        const clock = () => nowMs;
        const mgr = new UsageQuotaManager({ dataDir: dir, cooldownMs: 1_000, now: clock });
        const drv = createMockDriver("codex");
        const mkC = (
            id: string,
            extraEnv: Record<string, string>,
            accountTag?: string,
        ): DriverInstanceConfig => ({
            id,
            name: id,
            driver: "codex",
            enabled: true,
            ...(accountTag ? { accountTag } : {}),
            extraEnv,
        });
        const cfgA = mkC("codex-a", { CODEX_HOME: "/tmp/shared", OPENAI_API_KEY: "sk-sec" }, "W");
        const cfgB = mkC("codex-b", { OPENAI_API_KEY: "sk-sec", CODEX_HOME: "/tmp/shared" }, "P");
        const cfgC = mkC("codex-c", { CODEX_HOME: "/tmp/other" });
        eq(computeUsageCredentialHash(cfgA), computeUsageCredentialHash(cfgB));
        ok(computeUsageCredentialHash(cfgA) !== computeUsageCredentialHash(cfgC));
        const r1 = await mgr.refreshUsage(cfgA, drv);
        deq(
            [r1.refreshed, r1.quotaSummary, Date.parse(r1.nextAllowedAt!) - nowMs],
            [true, "Weekly 75% left · 5h 65% left", MIN_USAGE_COOLDOWN_MS],
        );
        const files = await readdir(mgr.cacheDir);
        const cf = mgr.getCacheFilePath(cfgA);
        ok(
            files.length === 1 &&
                !files[0]!.includes("sk-sec") &&
                ((await stat(cf)).mode & 0o777) === 0o600,
        );
        ok(!(await readFile(cf, "utf8")).includes("sk-sec"));
        nowMs += 10 * 60_000;
        eq((await mgr.refreshUsage(cfgB, drv)).reason, "cooldown");
        const rst = new UsageQuotaManager({ dataDir: dir, now: clock });
        deq([(await rst.refreshUsage(cfgA, drv)).reason, drv.probeUsageCalls], ["cooldown", 1]);
        const noU = createMockDriver("native", { withProbeUsage: false });
        eq(
            (
                await rst.refreshUsage(
                    { id: "native-default", name: "N", driver: "native", enabled: true },
                    noU,
                )
            ).reason,
            "unsupported",
        );
        eq((await rst.refreshUsage({ ...cfgA, enabled: false }, drv)).reason, "unsupported");
        nowMs += 6 * 60_000;
        eq(
            Date.parse((await rst.refreshUsage(cfgA, drv)).nextAllowedAt!) - nowMs,
            DEFAULT_USAGE_COOLDOWN_MS,
        );
        nowMs += 31 * 60_000;
        const [uStart, uDone] = [gate(), gate()];
        drv.onProbeUsage = async () => {
            uStart.resolve();
            await uDone.p;
            return {
                checkedAt: new Date(nowMs - 5_000).toISOString(),
                source: "active_probe",
                windows: [mkWin("weekly", 70)],
            };
        };
        const [sf1, sf2] = [rst.refreshUsage(cfgA, drv), rst.refreshUsage(cfgB, drv)];
        await uStart.p;
        nowMs += 10_000;
        await rst.recordPassiveUpdate(cfgA, {
            checkedAt: new Date(nowMs).toISOString(),
            source: "passive_stream",
            windows: [mkWin("weekly", 55)],
        });
        uDone.resolve();
        const [s1, s2] = await Promise.all([sf1, sf2]);
        deq(
            [
                drv.probeUsageCalls,
                s1.limits.source,
                s1.limits.windows[0]?.remainingPercent,
                s2.limits.windows[0]?.remainingPercent,
            ],
            [3, "passive_stream", 55, 55],
        );
        drv.onProbeUsage = async () => {
            throw new Error("HTTP 429 Too Many Requests");
        };
        for (const mins of [30, 60, 120, 240, 360, 360]) {
            nowMs += 400 * 60_000;
            const er = await rst.refreshUsage(cfgA, drv);
            deq(
                [
                    er.rateLimited,
                    Date.parse(er.backoffUntil!) - nowMs,
                    er.limits.windows[0]?.remainingPercent,
                ],
                [true, mins * 60_000, 55],
            );
            const before = drv.probeUsageCalls;
            deq(
                [(await rst.refreshUsage(cfgA, drv)).reason, drv.probeUsageCalls],
                ["cooldown", before],
            );
        }
        nowMs += 400 * 60_000;
        drv.onProbeUsage = async () => {
            throw new Error("ECONNREFUSED");
        };
        const ge = await rst.refreshUsage(cfgA, drv);
        deq(
            [
                ge.rateLimited,
                Date.parse(ge.nextAllowedAt!) - nowMs,
                ge.limits.windows[0]?.remainingPercent,
            ],
            [false, MIN_USAGE_COOLDOWN_MS, 55],
        );
        let pRem = 65;
        const oCl = createMockDriver("claude", {
            onRunTurn: async (_i, ctx) => {
                ctx.emit({
                    type: "rate_limit_update",
                    limits: {
                        checkedAt: new Date(nowMs).toISOString(),
                        source: "passive_stream",
                        windows: [mkWin("weekly", 75), mkWin("5h", pRem)],
                    },
                });
                return { status: "completed", assistantText: "ok" };
            },
        });
        const oCx = createMockDriver("codex");
        const hO = await createDaemonHarness(t, {
            dataDir: join(dir, "orch"),
            drivers: [
                createMockDriver("native", { withProbeUsage: false }),
                oCl,
                oCx,
                createMockDriver("acp"),
            ],
            orchestrator: {
                backgroundRefreshDelayMs: 0,
                autoBackgroundRefresh: true,
                usageNow: clock,
            },
        });
        t.after(() => rm(dir, { recursive: true, force: true }));
        await waitFor(() => oCl.probeCalls === 1 && oCx.probeCalls === 1);
        await hO.orch.getShellSnapshot();
        await hO.run({ type: "driver.probe" });
        await hO.run({
            type: "driver.upsert",
            config: { ...hO.cfg("claude-cli")!, name: "Claude Upd" },
        });
        await hO.run({ type: "driver.refresh_models", driverInstanceId: "codex-cli" });
        eq(oCl.probeUsageCalls + oCx.probeUsageCalls, 0);
        const { threadId } = await hO.mkT(await hO.mkProj("U", dir), "claude-cli");
        const dUp = hO.watch("drivers.updated");
        await hO.sendWait(threadId, "t1");
        deq(
            [dUp.list.length, hO.st("claude-cli")?.quotaSummary],
            [1, "Weekly 75% left · 5h 65% left"],
        );
        await hO.send(threadId, "t2");
        await hO.drain(threadId);
        eq(dUp.list.length, 1);
        pRem = 55;
        await hO.send(threadId, "t3");
        await hO.drain(threadId);
        deq(
            [dUp.list.length, hO.st("claude-cli")?.quotaSummary],
            [2, "Weekly 75% left · 5h 55% left"],
        );
        const refU = () =>
            hO.run<{ refreshed: boolean; reason?: string }>({
                type: "driver.refresh_usage",
                driverInstanceId: "codex-cli",
            });
        deq(
            [(await refU()).refreshed, (await refU()).reason, oCx.probeUsageCalls],
            [true, "cooldown", 1],
        );
        const sum = formatQuotaSummary({
            checkedAt: new Date(nowMs).toISOString(),
            source: "active_probe",
            windows: [mkWin("w", 75, "weekly", "Weekly"), mkWin("s", 65, "session", "5-hour")],
        });
        eq(sum, "Weekly 75% left · 5h 65% left");
    });

    it("4. SkillScanner: YAML frontmatter, tokens, roots (no process.cwd), symlink block, caps, & native-only expansion", async (t) => {
        const [native, claude, codex, acp] = mkAllDrivers();
        const dir = await mkdtemp(join(tmpdir(), "harness-prov-skills-"));
        const [fakeHome, projA, projB, outside] = [
            join(dir, "home"),
            join(dir, "project-a"),
            join(dir, "project-b"),
            join(dir, "outside"),
        ];
        const folded = parseSkillFrontmatter(
            '---\nname: "auth-debug"\ndescription: >\n  Debug OAuth2: token\n  and expiry.\nargument-hint: "<ep>"\n---\n# B',
        );
        deq(
            [folded.name, folded.description, folded.argumentHint, folded.userInvocable],
            ["auth-debug", "Debug OAuth2: token and expiry.", "<ep>", true],
        );
        const lit = parseSkillFrontmatter(
            "---\nname: ml\ndescription: |\n  L1: a\n  L2: b\nuser-invocable: false\n---",
        );
        deq([lit.description, lit.userInvocable], ["L1: a\nL2: b", false]);
        eq(
            parseSkillFrontmatter("---\nname: q\ndescription: Use when: fixing lint: errors\n---")
                .description,
            "Use when: fixing lint: errors",
        );
        const commentedAndArrays = parseSkillFrontmatter(
            [
                "---",
                "name: deploy-check # skill name",
                'description: "Handle #42 issues cleanly" # inline comment',
                "user-invocable: true # visible",
                "tags:",
                "  - ops",
                "  - release",
                "allowed-tools: [bash_run, file_read]",
                "---",
                "# Body",
            ].join("\n"),
        );
        deq(
            [
                commentedAndArrays.name,
                commentedAndArrays.description,
                commentedAndArrays.userInvocable,
                commentedAndArrays.tags,
                commentedAndArrays.allowedTools,
            ],
            [
                "deploy-check",
                "Handle #42 issues cleanly",
                true,
                ["ops", "release"],
                ["bash_run", "file_read"],
            ],
        );
        eq(
            parseSkillFrontmatter("---\nname: hidden\nuser-invocable: false # hidden\n---")
                .userInvocable,
            false,
        );
        deq(parseSkillFrontmatter("---\nname: [unclosed\n---"), { userInvocable: true });
        deq(
            extractSkillTokens(
                "Spent $100 at https://ex.com:8080/p; run $code-review, :deploy-check, ($v1.2-audit).",
            ),
            ["code-review", "deploy-check", "v1.2-audit"],
        );
        deq(extractSkillTokens("Costs $500, visit https://google.com"), []);
        deq(extractSkillTokens("请用/skill:review-pr、$lint-fix，以及:test-runner！"), [
            "review-pr",
            "lint-fix",
            "test-runner",
        ]);
        const writeSkill = async (root: string, name: string, body: string, meta = "") => {
            await mkdir(join(root, name), { recursive: true });
            await writeFile(
                join(root, name, "SKILL.md"),
                `---\nname: ${name}\n${meta}---\n${body}`,
                "utf8",
            );
        };
        const sk = (base: string, sub: string) => join(base, sub, "skills");
        for (const [r, n, b, m] of [
            [sk(fakeHome, ".devshell"), "sys-diag", "Run sys diag."],
            [sk(fakeHome, ".claude"), "claude-helper", "C."],
            [sk(fakeHome, ".codex"), "codex-helper", "X."],
            [join(fakeHome, ".gemini", "config", "skills"), "gemini-cfg", "G."],
            [join(fakeHome, ".gemini", "antigravity-cli", "skills"), "agy-helper", "A."],
            [sk(projA, ".agents"), "code-review", "1. Check types"],
            [sk(projA, ".agent"), "alt-repo-skill", "Alt."],
            [sk(projA, ".claude"), "proj-claude", "Proj Claude."],
            [sk(projA, ".gemini"), "proj-gemini", "PG."],
            [sk(projA, ".agents"), "hidden-internal", "H.", "user-invocable: false\n"],
            [sk(projA, ".agents"), "too-big", "A".repeat(MAX_SKILL_FILE_BYTES + 512)],
            [sk(projA, ".agents"), "large-skill", "X".repeat(MAX_SKILL_INJECT_BYTES + 4096)],
            [sk(projA, ".agents"), "skill-four", "4th."],
        ] as const)
            await writeSkill(r, n, b, m);
        await writeSkill(outside, "ext-skill", "body");
        await mkdir(sk(fakeHome, ".agents"), { recursive: true });
        await symlink(join(outside, "ext-skill"), join(sk(fakeHome, ".agents"), "evil-sym"));
        const scanner = new SkillScanner({ homeDir: fakeHome });
        ok(
            !scanner
                .buildScanRoots([projA])
                .some((r) => r.dir.startsWith(join(process.cwd(), ".agents"))),
        );
        const byName = new Map((await scanner.scan([projA])).map((s) => [s.name, s]));
        for (const [n, sc] of [
            ["sys-diag", "system"],
            ["claude-helper", "personal"],
            ["codex-helper", "personal"],
            ["gemini-cfg", "personal"],
            ["agy-helper", "personal"],
            ["code-review", "repo"],
            ["alt-repo-skill", "repo"],
            ["proj-claude", "project"],
            ["proj-gemini", "project"],
        ] as const)
            eq(byName.get(n)?.scope, sc);
        ok(!byName.has("hidden-internal") && !byName.has("too-big") && !byName.has("evil-sym"));
        ok(
            (await new SkillScanner({ homeDir: fakeHome, maxEntries: 2 }).scan([projA])).length <=
                2,
        );
        const h = await createDaemonHarness(t, {
            drivers: [native, claude, codex, acp],
            orchestrator: { homeDir: fakeHome },
        });
        t.after(() => rm(dir, { recursive: true, force: true }));
        await mkdir(projB, { recursive: true });
        const [pA, pB] = [await h.mkProj("A", projA), await h.mkProj("B", projB)];
        const snap = await h.orch.getShellSnapshot();
        ok(snap.skills?.some((s) => s.name === "code-review" && s.scope === "repo"));
        ok(snap.skills?.some((s) => s.name === "sys-diag" && s.scope === "system"));
        const { threadId: tA } = await h.mkThread(pA);
        const raw =
            "Cost $100 at https://ex.com; run $code-review, :proj-claude, /skill:large-skill, $skill-four.";
        await h.sendWait(tA, raw);
        const sA = native.receivedPrompts[0]!;
        ok(
            sA.includes("[Activated Skill: code-review]") &&
                sA.includes("1. Check types") &&
                sA.includes("[Activated Skill: proj-claude]"),
        );
        ok(
            sA.includes("...[truncated]") &&
                !sA.includes("[Activated Skill: skill-four]") &&
                sA.endsWith(raw),
            `cap ${MAX_SKILLS_PER_TURN}`,
        );
        const uMsg = h.store.listItems(tA).find((i) => i.kind === "user_message");
        eq(uMsg?.kind === "user_message" ? uMsg.text : "", raw);
        await h.sendWait((await h.mkThread(pB)).threadId, "请使用$code-review和:sys-diag（含$50）");
        ok(
            !native.receivedPrompts[1]!.includes("[Activated Skill: code-review]") &&
                native.receivedPrompts[1]!.includes("[Activated Skill: sys-diag]"),
        );
        for (const [did, proj, msg, drv] of [
            ["claude-cli", pA, "Run $code-review", claude],
            ["codex-cli", pB, "Try :sys-diag", codex],
        ] as const) {
            await h.sendWait((await h.mkT(proj, did)).threadId, msg);
            eq(drv.receivedPrompts[0], msg);
        }
    });
});
