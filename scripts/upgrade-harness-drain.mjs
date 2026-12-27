#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { readFile, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { packageHarnessExtension } from "./package-harness.mjs";

const DEFAULT_TIMEOUT_SEC = 300;
const POLL_INTERVAL_MS = 1_000;

function defaultStateDir(env = process.env) {
    if (env.DEVSHELL_HARNESS_DATA_DIR?.trim()) return resolve(env.DEVSHELL_HARNESS_DATA_DIR.trim());
    const base = env.PORTABLE_DEVSHELL_HOME?.trim() || join(homedir(), ".devshell");
    return resolve(base, "control", "extensions", "state", "harness");
}

function readOption(args, name) {
    const idx = args.indexOf(name);
    if (idx === -1) return undefined;
    const value = args[idx + 1];
    if (value === undefined || value.startsWith("--")) {
        throw new Error(`${name} requires a value`);
    }
    return value;
}

function isProcessAlive(pid) {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
        process.kill(pid, 0);
        return true;
    } catch (err) {
        return err?.code === "EPERM";
    }
}

async function readRunningDaemon(stateDir) {
    const runtimePath = join(stateDir, "runtime.json");
    let raw;
    try {
        raw = await readFile(runtimePath, "utf8");
    } catch (err) {
        if (err?.code === "ENOENT") return undefined;
        throw err;
    }
    let parsed;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return undefined;
    }
    if (!parsed || typeof parsed.port !== "number" || !isProcessAlive(parsed.pid)) {
        return undefined;
    }
    const host = typeof parsed.host === "string" && parsed.host ? parsed.host : "127.0.0.1";
    const baseUrl =
        typeof parsed.url === "string" && parsed.url
            ? parsed.url.replace(/\/+$/u, "")
            : `http://${host.includes(":") ? `[${host}]` : host}:${parsed.port}`;
    return {
        pid: parsed.pid,
        baseUrl,
        token: typeof parsed.token === "string" && parsed.token ? parsed.token : undefined,
    };
}

function runCommand(command, args, label) {
    const result = spawnSync(command, args, {
        env: process.env,
        stdio: "inherit",
    });
    if (result.error !== undefined || result.status !== 0) {
        throw new Error(`${label} failed with exit code ${result.status ?? "unknown"}.`, {
            cause: result.error,
        });
    }
}

async function waitForDrain(daemon, timeoutSec, force) {
    const headers = {
        "content-type": "application/json",
        ...(daemon.token ? { "x-devshell-gateway-token": daemon.token } : {}),
    };
    const drainRes = await fetch(`${daemon.baseUrl}/api/admin/drain`, {
        method: "POST",
        headers,
        body: "{}",
        signal: AbortSignal.timeout(10_000),
    });
    const drainBody = await drainRes.text();
    let drainJson;
    try {
        drainJson = drainBody ? JSON.parse(drainBody) : {};
    } catch {
        drainJson = {};
    }
    if (!drainRes.ok || drainJson?.ok !== true) {
        throw new Error(
            `POST ${daemon.baseUrl}/api/admin/drain failed (HTTP ${drainRes.status}): ${drainBody}`,
        );
    }

    let activeTurnCount = Number(drainJson.activeTurnCount ?? 0);
    process.stdout.write(
        `[upgrade-harness-drain] Drain initiated on pid ${daemon.pid} (${daemon.baseUrl}); activeTurnCount=${activeTurnCount}\n`,
    );
    if (activeTurnCount === 0) return { drained: true, activeTurnCount: 0 };

    const deadline = Date.now() + timeoutSec * 1_000;
    let lastLogged = activeTurnCount;
    while (Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
        if (!isProcessAlive(daemon.pid)) {
            process.stdout.write(
                `[upgrade-harness-drain] Previous daemon pid ${daemon.pid} already exited.\n`,
            );
            return { drained: true, activeTurnCount: 0 };
        }
        try {
            const healthRes = await fetch(`${daemon.baseUrl}/api/health`, {
                headers: daemon.token ? { "x-devshell-gateway-token": daemon.token } : {},
                signal: AbortSignal.timeout(5_000),
            });
            if (!healthRes.ok) continue;
            const health = await healthRes.json();
            activeTurnCount = Number(health?.activeTurnCount ?? 0);
            if (activeTurnCount !== lastLogged) {
                lastLogged = activeTurnCount;
                const remainingSec = Math.max(0, Math.ceil((deadline - Date.now()) / 1_000));
                process.stdout.write(
                    `[upgrade-harness-drain] Waiting for active turns... activeTurnCount=${activeTurnCount} (${remainingSec}s remaining)\n`,
                );
            }
            if (activeTurnCount === 0) {
                process.stdout.write(
                    `[upgrade-harness-drain] All active turns completed (activeTurnCount=0).\n`,
                );
                return { drained: true, activeTurnCount: 0 };
            }
        } catch {
            // Transient poll error; retry until deadline
        }
    }

    if (force) {
        process.stderr.write(
            `[upgrade-harness-drain] Timeout (${timeoutSec}s) reached with activeTurnCount=${activeTurnCount}; continuing due to --force.\n`,
        );
        return { drained: false, activeTurnCount };
    }
    throw new Error(
        `Timed out after ${timeoutSec}s waiting for Harness daemon to drain (activeTurnCount=${activeTurnCount}). Re-run with --force to proceed anyway.`,
    );
}

export async function upgradeHarnessWithDrain(options = {}) {
    const stateDir = resolve(options.stateDir ?? defaultStateDir());
    const timeoutSec = options.timeoutSec ?? DEFAULT_TIMEOUT_SEC;
    const force = options.force === true;
    const skipBuild = options.skipBuild === true;
    const devshellBin = options.devshellBin ?? "devshell";

    const daemon = await readRunningDaemon(stateDir);
    if (daemon) {
        await waitForDrain(daemon, timeoutSec, force);
    } else {
        process.stdout.write(
            `[upgrade-harness-drain] No running Harness daemon detected in ${stateDir}; skipping drain.\n`,
        );
    }

    process.stdout.write("[upgrade-harness-drain] Packaging Harness extension bundle...\n");
    const packaged = await packageHarnessExtension({
        outputDirectory: options.outputDirectory,
        skipBuild,
    });
    process.stdout.write(`[upgrade-harness-drain] Packaged: ${packaged.extensionAsset}\n`);

    // Remove any hot-reload pointer so the newly packaged extension bundle's WebUI dist takes effect.
    await rm(join(stateDir, "web-dist.current"), { force: true }).catch(() => undefined);

    process.stdout.write("[upgrade-harness-drain] Running devshell extension update...\n");
    runCommand(
        devshellBin,
        ["extension", "update", packaged.extensionAsset],
        "devshell extension update",
    );

    process.stdout.write("[upgrade-harness-drain] Running devshell extension reload harness...\n");
    runCommand(
        devshellBin,
        ["extension", "reload", "harness"],
        "devshell extension reload harness",
    );

    process.stdout.write("[upgrade-harness-drain] Upgrade complete.\n");
    return packaged;
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const args = process.argv.slice(2);
    if (args.includes("-h") || args.includes("--help")) {
        process.stdout.write(
            [
                "Usage: node scripts/upgrade-harness-drain.mjs [options]",
                "",
                "Drains active turns on the running Harness daemon, waits until activeTurnCount === 0,",
                "packages the Harness extension, and runs devshell extension update + reload.",
                "",
                "Options:",
                `  --timeout <sec>     Max seconds to wait for active turns (default: ${DEFAULT_TIMEOUT_SEC})`,
                "  --force             Proceed with upgrade even if drain timeout expires",
                "  --data-dir <dir>    Harness daemon state directory",
                "  --output-dir <dir>  Output directory for packaged .dsext asset",
                "  --no-build          Skip workspace package rebuild during packaging",
                "  --devshell <bin>    Path to devshell CLI executable (default: devshell)",
            ].join("\n") + "\n",
        );
        process.exit(0);
    }
    const timeoutRaw = readOption(args, "--timeout");
    const timeoutSec =
        timeoutRaw !== undefined ? Number.parseInt(timeoutRaw, 10) : DEFAULT_TIMEOUT_SEC;
    if (!Number.isFinite(timeoutSec) || timeoutSec < 0) {
        throw new Error(`Invalid --timeout value: ${String(timeoutRaw)}`);
    }
    await upgradeHarnessWithDrain({
        stateDir: readOption(args, "--data-dir"),
        outputDirectory: readOption(args, "--output-dir"),
        devshellBin: readOption(args, "--devshell"),
        timeoutSec,
        force: args.includes("--force"),
        skipBuild: args.includes("--no-build"),
    });
}
