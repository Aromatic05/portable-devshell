#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { resolvePnpmCommand } from "./PnpmCommand.mjs";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const webDistSource = resolve(repoRoot, "extensions/harness/packages/web/dist");
const KEEP_HOT_DIRS = 3;

function defaultStateDir(env = process.env) {
    if (env.DEVSHELL_HARNESS_DATA_DIR?.trim()) return resolve(env.DEVSHELL_HARNESS_DATA_DIR.trim());
    const base = env.PORTABLE_DEVSHELL_HOME?.trim() || join(homedir(), ".devshell");
    return resolve(base, "control", "extensions", "state", "harness");
}

function formatTimestamp(date = new Date()) {
    const pad = (n, len = 2) => String(n).padStart(len, "0");
    return [
        date.getUTCFullYear(),
        pad(date.getUTCMonth() + 1),
        pad(date.getUTCDate()),
        "-",
        pad(date.getUTCHours()),
        pad(date.getUTCMinutes()),
        pad(date.getUTCSeconds()),
        "-",
        pad(date.getUTCMilliseconds(), 3),
        "-",
        randomBytes(3).toString("hex"),
    ].join("");
}

function buildWebUi() {
    const pnpm = resolvePnpmCommand();
    const res = spawnSync(
        pnpm.command,
        [...pnpm.args, "--filter", "@portable-devshell/harness-web", "build"],
        { cwd: repoRoot, env: process.env, stdio: "inherit" },
    );
    if (res.error !== undefined || res.status !== 0) {
        throw new Error(
            `Building @portable-devshell/harness-web failed (exit ${res.status ?? "unknown"}).`,
            { cause: res.error },
        );
    }
}

async function writeAtomicText(filePath, content) {
    const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    await writeFile(tmpPath, content, { encoding: "utf8", mode: 0o600 });
    await rename(tmpPath, filePath);
}

async function pruneOldHotDirs(hotRoot, keepCount, activeDir) {
    let entries;
    try {
        entries = await readdir(hotRoot, { withFileTypes: true });
    } catch {
        return [];
    }
    const dirs = [];
    for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        const fullPath = resolve(hotRoot, entry.name);
        const info = await stat(fullPath).catch(() => undefined);
        if (info) dirs.push({ fullPath, mtimeMs: info.mtimeMs, name: entry.name });
    }
    dirs.sort((a, b) => b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name));
    const removed = [];
    let kept = 0;
    for (const item of dirs) {
        if (item.fullPath === activeDir) {
            kept += 1;
            continue;
        }
        if (kept < keepCount) {
            kept += 1;
            continue;
        }
        await rm(item.fullPath, { force: true, recursive: true }).catch(() => undefined);
        removed.push(item.fullPath);
    }
    return removed;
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

export async function hotReloadHarnessWeb(options = {}) {
    const totalStart = Date.now();
    const stateDir = resolve(options.stateDir ?? defaultStateDir());
    const skipBuild = options.skipBuild === true;

    const buildStart = Date.now();
    if (!skipBuild) buildWebUi();
    const buildMs = Date.now() - buildStart;

    if (!existsSync(join(webDistSource, "index.html"))) {
        throw new Error(`Built WebUI dist missing index.html at ${webDistSource}`);
    }

    const stageStart = Date.now();
    const hotRoot = join(stateDir, "web-dist-hot");
    const stagedDir = resolve(hotRoot, formatTimestamp());
    await mkdir(hotRoot, { recursive: true });
    await cp(webDistSource, stagedDir, { recursive: true });
    if (!existsSync(join(stagedDir, "index.html"))) {
        throw new Error(`Staged WebUI dist missing index.html at ${stagedDir}`);
    }
    const pointerPath = join(stateDir, "web-dist.current");
    await writeAtomicText(pointerPath, `${stagedDir}\n`);
    const stageMs = Date.now() - stageStart;

    const runtimePath = join(stateDir, "runtime.json");
    let runtime;
    try {
        runtime = JSON.parse(await readFile(runtimePath, "utf8"));
    } catch (err) {
        throw new Error(
            `Could not read running Harness daemon state at ${runtimePath}. Pointer updated to ${stagedDir}.`,
            { cause: err },
        );
    }

    const host = typeof runtime.host === "string" && runtime.host ? runtime.host : "127.0.0.1";
    const port = runtime.port;
    const baseUrl =
        typeof runtime.url === "string" && runtime.url
            ? runtime.url.replace(/\/+$/u, "")
            : `http://${host.includes(":") ? `[${host}]` : host}:${port}`;
    const token = typeof runtime.token === "string" && runtime.token ? runtime.token : undefined;

    const reloadStart = Date.now();
    const headers = {
        "content-type": "application/json",
        ...(token ? { "x-devshell-gateway-token": token } : {}),
    };
    const response = await fetch(`${baseUrl}/api/admin/reload-web-dist`, {
        method: "POST",
        headers,
        body: JSON.stringify({ webDistDir: stagedDir }),
        signal: AbortSignal.timeout(10_000),
    });
    const bodyText = await response.text();
    let bodyJson;
    try {
        bodyJson = bodyText ? JSON.parse(bodyText) : {};
    } catch {
        bodyJson = { raw: bodyText };
    }
    if (!response.ok || bodyJson?.ok !== true) {
        throw new Error(
            `POST ${baseUrl}/api/admin/reload-web-dist failed (HTTP ${response.status}): ${bodyText}`,
        );
    }
    const reloadMs = Date.now() - reloadStart;

    const pruned = await pruneOldHotDirs(hotRoot, KEEP_HOT_DIRS, stagedDir);
    const totalMs = Date.now() - totalStart;

    return {
        pid: runtime.pid,
        url: baseUrl,
        webDistDir: bodyJson.webDistDir ?? stagedDir,
        pointerPath,
        prunedCount: pruned.length,
        timings: { buildMs, stageMs, reloadMs, totalMs },
    };
}

if (process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href) {
    const args = process.argv.slice(2);
    if (args.includes("-h") || args.includes("--help")) {
        process.stdout.write(
            [
                "Usage: node scripts/hot-reload-harness-web.mjs [--data-dir <dir>] [--no-build]",
                "",
                "Builds @portable-devshell/harness-web, stages dist/ into a versioned directory,",
                "updates web-dist.current, and hot-swaps the running Harness daemon with zero interruption.",
            ].join("\n") + "\n",
        );
        process.exit(0);
    }
    const result = await hotReloadHarnessWeb({
        stateDir: readOption(args, "--data-dir"),
        skipBuild: args.includes("--no-build"),
    });
    process.stdout.write(
        [
            "Harness WebUI hot-swapped with ZERO daemon interruption",
            `  Daemon PID:   ${result.pid ?? "unknown"} (unchanged, active turns & WS preserved)`,
            `  WebUI Dir:    ${result.webDistDir}`,
            `  Pointer:      ${result.pointerPath}`,
            `  Pruned Old:   ${result.prunedCount} (keeping last ${KEEP_HOT_DIRS})`,
            `  Timings:      build=${result.timings.buildMs}ms stage=${result.timings.stageMs}ms reload=${result.timings.reloadMs}ms total=${result.timings.totalMs}ms`,
        ].join("\n") + "\n",
    );
}
