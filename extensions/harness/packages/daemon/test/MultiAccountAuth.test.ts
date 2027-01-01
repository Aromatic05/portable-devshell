import assert from "node:assert/strict";
import {
    chmodSync,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    rmSync,
    writeFileSync,
} from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, it } from "node:test";

import type {
    DriverInstanceConfig,
    DriverQuotaSnapshot,
} from "@portable-devshell/harness-contracts";
import type { HarnessDriver } from "@portable-devshell/harness-driver-core";

import { ChangeBus } from "../src/base/ChangeBus.js";
import { Store } from "../src/base/Store.js";
import { ProviderDomain, sanitizeDriver } from "../src/domains/provider/ProviderDomain.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
    const dir = mkdtempSync(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
}

function makeFakeCli(dir: string, name: string, scriptBody: string): string {
    const file = join(dir, name);
    writeFileSync(file, `#!/usr/bin/env node\n${scriptBody}\n`, "utf8");
    chmodSync(file, 0o755);
    return file;
}

async function waitFor<T>(fn: () => T | undefined, timeoutMs = 4_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const res = fn();
        if (res !== undefined) return res;
        await new Promise((r) => setTimeout(r, 30));
    }
    throw new Error("Timed out waiting for condition");
}

afterEach(() => {
    while (tempDirs.length > 0) {
        rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
});

describe("Multi-account profile isolation and auth flows", () => {
    it("isolates managed Codex/Claude profiles, enforces file store, and prevents shadow-home leaks", () => {
        const root = makeTempDir("harness-multi-acct-");
        const fakeHome = join(root, "home");
        const profilesRoot = join(root, "profiles");
        mkdirSync(join(fakeHome, ".codex"), { recursive: true });
        writeFileSync(join(fakeHome, ".codex", "AGENTS.md"), "# Global Rules\n", "utf8");
        writeFileSync(join(fakeHome, ".codex", "auth.json"), '{"token":"secret"}\n', "utf8");
        writeFileSync(join(fakeHome, ".codex", "auth.json.bak"), '{"token":"bak"}\n', "utf8");
        writeFileSync(join(fakeHome, ".codex", "queue_1.sqlite"), "sqlite", "utf8");

        const store = new Store({ dbPath: join(root, "harness.db") });
        const bus = new ChangeBus();
        const domain = new ProviderDomain({
            store,
            bus,
            homeDir: fakeHome,
            profilesRootDir: profilesRoot,
        });

        try {
            const defClaude = domain.createDriver({
                id: "claude-cli",
                name: "Claude Default",
                kind: "claude",
                command: "claude",
            });
            assert.equal(defClaude.profileMode, "default");
            assert.equal(domain.resolveRuntimeEnv(defClaude).CLAUDE_CONFIG_DIR, undefined);

            const secondClaude = domain.createDriver({
                name: "Claude Work",
                kind: "claude",
                command: "claude",
            });
            assert.equal(secondClaude.profileMode, "managed");
            assert.ok(secondClaude.profilePath && existsSync(secondClaude.profilePath));
            assert.equal(
                domain.resolveRuntimeEnv(secondClaude).CLAUDE_CONFIG_DIR,
                secondClaude.profilePath,
            );

            // Reject duplicate Claude profile path (default or custom)
            assert.throws(
                () =>
                    domain.createDriver({
                        name: "Claude Dup",
                        kind: "claude",
                        profileMode: "custom",
                        profilePath: join(fakeHome, ".claude"),
                    }),
                /already used by provider/iu,
            );

            // Managed Codex profile enforces file credential store and only links allowlisted files
            const codex2 = domain.createDriver({
                name: "Codex #2",
                kind: "codex",
                command: "codex",
            });
            assert.equal(codex2.profileMode, "managed");
            assert.ok(codex2.profilePath);
            const toml = readFileSync(join(codex2.profilePath, "config.toml"), "utf8");
            assert.match(toml, /cli_auth_credentials_store\s*=\s*"file"/u);
            assert.ok(lstatSync(join(codex2.profilePath, "AGENTS.md")).isSymbolicLink());
            assert.equal(existsSync(join(codex2.profilePath, "auth.json")), false);
            assert.equal(existsSync(join(codex2.profilePath, "auth.json.bak")), false);
            assert.equal(existsSync(join(codex2.profilePath, "queue_1.sqlite")), false);

            // Deleting a managed provider cleans up its profile directory
            const managedDir = codex2.profilePath;
            assert.equal(domain.deleteDriver(codex2.id), true);
            assert.equal(existsSync(managedDir), false);
        } finally {
            domain.dispose();
            store.close();
        }
    });

    it("omits CLAUDE_CONFIG_DIR when a custom Claude path resolves to default ~/.claude", () => {
        const root = makeTempDir("harness-claude-default-");
        const fakeHome = join(root, "home");
        const store = new Store({ dbPath: join(root, "harness.db") });
        const bus = new ChangeBus();
        const domain = new ProviderDomain({
            store,
            bus,
            homeDir: fakeHome,
            profilesRootDir: join(root, "profiles"),
        });

        try {
            const drv = domain.createDriver({
                name: "Claude Explicit Default",
                kind: "claude",
                profileMode: "custom",
                profilePath: "~/.claude",
            });
            assert.equal(domain.resolveRuntimeEnv(drv).CLAUDE_CONFIG_DIR, undefined);
        } finally {
            domain.dispose();
            store.close();
        }
    });

    it("runs remote-safe device-code and loopback-redirect auth flows and invalidates handles on account switch", async () => {
        const root = makeTempDir("harness-auth-flows-");
        const fakeHome = join(root, "home");
        const binDir = join(root, "bin");
        mkdirSync(binDir, { recursive: true });

        const codexBin = makeFakeCli(
            binDir,
            "fake-codex",
            `
if (process.argv.includes("--version")) { console.log("codex 1.0.0"); process.exit(0); }
if (process.argv[2] === "logout") { console.log("logged out"); process.exit(0); }
if (process.argv[2] === "login" && process.argv.includes("--device-auth")) {
  if (process.env.DISPLAY || process.env.WAYLAND_DISPLAY) {
    console.error("DISPLAY leaked!");
    process.exit(2);
  }
  console.log("Open https://auth.openai.com/device and enter code ABCD-EF12");
  setTimeout(() => process.exit(0), 120);
}
`,
        );

        let receivedCallbackCode = "";
        const loopbackServer = createServer((req, res) => {
            const u = new URL(req.url ?? "/", "http://127.0.0.1");
            receivedCallbackCode = u.searchParams.get("code") ?? "";
            res.writeHead(200);
            res.end("ok");
        });
        await new Promise<void>((resolve) =>
            loopbackServer.listen(0, "127.0.0.1", () => resolve()),
        );
        const port = (loopbackServer.address() as { port: number }).port;

        const claudeBin = makeFakeCli(
            binDir,
            "fake-claude",
            `
if (process.argv.includes("--version")) { console.log("claude 2.0.0"); process.exit(0); }
if (process.argv[2] === "auth" && process.argv[3] === "logout") { console.log("signed out"); process.exit(0); }
if (process.argv[2] === "auth" && process.argv[3] === "login") {
  console.log("Visit https://claude.ai/oauth/authorize?client_id=test");
  setTimeout(() => process.exit(0), 300);
}
`,
        );

        let activeAccount = "alice@example.com";
        const stubCodexDriver: HarnessDriver = {
            kind: "codex",
            async open() {
                throw new Error("not used");
            },
            async readQuota(config: DriverInstanceConfig): Promise<DriverQuotaSnapshot> {
                return {
                    driverInstanceId: config.id,
                    accountKey: activeAccount,
                    authenticated: true,
                    plan: "plus",
                    windows: [],
                    updatedAt: new Date().toISOString(),
                };
            },
        };

        const invalidated: string[] = [];
        const store = new Store({ dbPath: join(root, "harness.db") });
        const bus = new ChangeBus();
        const domain = new ProviderDomain({
            store,
            bus,
            homeDir: fakeHome,
            profilesRootDir: join(root, "profiles"),
            drivers: [stubCodexDriver],
            quotaMinRefreshIntervalMs: 0,
            onCredentialsChanged: (id) => {
                invalidated.push(id);
            },
        });

        try {
            const codex = domain.createDriver({
                name: "Codex Account",
                kind: "codex",
                command: codexBin,
            });
            const flow = await domain.startAuth(codex.id, { method: "device_code" });
            const done = await waitFor(() => {
                const snap = domain.getAuthStatus(flow.flowId);
                return snap.status === "completed" ? snap : undefined;
            });
            assert.equal(done.userCode, "ABCD-EF12");
            assert.equal(done.verificationUri, "https://auth.openai.com/device");

            // Quota refresh syncs identity and invalidates live handles when account changes
            await domain.refreshQuota(codex.id, { force: true });
            assert.equal(
                domain.getDriverInstance(codex.id)?.authIdentity?.accountKey,
                "alice@example.com",
            );

            invalidated.length = 0;
            activeAccount = "bob@example.com";
            await domain.refreshQuota(codex.id, { force: true });
            assert.equal(
                domain.getDriverInstance(codex.id)?.authIdentity?.accountKey,
                "bob@example.com",
            );
            assert.ok(invalidated.includes(codex.id));

            // Claude OAuth flow supports remote loopback redirect replay
            const claude = domain.createDriver({
                name: "Claude Account",
                kind: "claude",
                command: claudeBin,
            });
            const cFlow = await domain.startAuth(claude.id, { method: "oauth_browser" });
            await waitFor(() => {
                const snap = domain.getAuthStatus(cFlow.flowId);
                return snap.authUrl ? snap : undefined;
            });
            await domain.submitAuth(
                cFlow.flowId,
                `http://127.0.0.1:${port}/callback?code=remote_xyz`,
            );
            assert.equal(receivedCallbackCode, "remote_xyz");

            // Logout clears auth identity and notifies handle invalidation
            invalidated.length = 0;
            const out = await domain.logoutAuth(codex.id);
            assert.equal(out.ok, true);
            assert.equal(domain.getDriverInstance(codex.id)?.authIdentity?.authenticated, false);
            assert.ok(invalidated.includes(codex.id));
        } finally {
            domain.dispose();
            store.close();
            loopbackServer.close();
        }
    });

    it("preserves secret env keys on update and auto-syncs authMethod from quota", async () => {
        const root = makeTempDir("harness-secret-env");
        const fakeHome = join(root, "home");
        mkdirSync(fakeHome, { recursive: true });
        const stubClaudeDriver: HarnessDriver = {
            kind: "claude",
            async open() {
                throw new Error("not used");
            },
            async readQuota(config: DriverInstanceConfig): Promise<DriverQuotaSnapshot> {
                return {
                    driverInstanceId: config.id,
                    accountKey: config.env?.ANTHROPIC_BASE_URL ?? "api-key",
                    authenticated: true,
                    windows: [],
                    updatedAt: new Date().toISOString(),
                };
            },
        };
        const store = new Store({ dbPath: join(root, "harness.db") });
        const bus = new ChangeBus();
        const quotaEvents: string[] = [];
        bus.subscribeChanges((ev) => {
            if (ev.kind === "quota.updated" || ev.kind === "quota.cleared") {
                quotaEvents.push(ev.kind);
            }
        });
        const domain = new ProviderDomain({
            store,
            bus,
            homeDir: fakeHome,
            profilesRootDir: join(root, "profiles"),
            drivers: [stubClaudeDriver],
            quotaMinRefreshIntervalMs: 0,
        });
        try {
            const claude = domain.createDriver({
                name: "Claude Router",
                kind: "claude",
                env: {
                    ANTHROPIC_BASE_URL: "https://openrouter.ai/api",
                    ANTHROPIC_AUTH_TOKEN: "sk-or-secret",
                    ANTHROPIC_API_KEY: "",
                },
            });
            const sanitized = sanitizeDriver(claude);
            assert.deepEqual(sanitized.env, { ANTHROPIC_BASE_URL: "https://openrouter.ai/api" });
            assert.deepEqual(sanitized.secretEnvKeys, [
                "ANTHROPIC_API_KEY",
                "ANTHROPIC_AUTH_TOKEN",
            ]);

            // Updating public env while preserving secrets must not wipe stored token or empty key
            domain.updateDriver(claude.id, {
                env: { ANTHROPIC_BASE_URL: "https://proxy.example.com" },
                preserveSecretEnvKeys: ["ANTHROPIC_AUTH_TOKEN", "ANTHROPIC_API_KEY"],
            });
            const reloaded = domain.getDriverInstance(claude.id)!;
            assert.equal(reloaded.env?.ANTHROPIC_BASE_URL, "https://proxy.example.com");
            assert.equal(reloaded.env?.ANTHROPIC_AUTH_TOKEN, "sk-or-secret");
            assert.equal(reloaded.env?.ANTHROPIC_API_KEY, "");

            // Auto-scheduled quota refresh populates authIdentity with authMethod="api_key"
            const verified = await waitFor(() => {
                const inst = domain.getDriverInstance(claude.id);
                return inst?.authIdentity?.accountKey === "https://proxy.example.com"
                    ? inst.authIdentity
                    : undefined;
            });
            assert.equal(verified.authenticated, true);
            assert.equal(verified.authMethod, "api_key");
            assert.equal(verified.credentialStore, "env");
            assert.ok(quotaEvents.includes("quota.cleared"));
            assert.ok(quotaEvents.includes("quota.updated"));
        } finally {
            domain.dispose();
            store.close();
        }
    });
});
