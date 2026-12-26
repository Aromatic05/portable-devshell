import { mkdir, rm } from "node:fs/promises";
import { relative, resolve } from "node:path";
import { WireDecoder, decodeMessage, encodeMessage } from "./Wire.mjs";
import { WebFetchCache } from "./Cache.mjs";
import { runCachedFetch, runFetch, runStageRenderedHtml } from "./Fetch.mjs";
import { SearchCircuitBreaker, runSearch } from "./Search.mjs";
import { runRepo } from "./Repo.mjs";
import { assertSafeUrl } from "./Ssrf.mjs";

const workDir = process.argv[2];
if (!workDir) throw new Error("Web helper working directory is required.");

const send = (bytes) =>
    new Promise((resolve, reject) => {
        process.stdout.write(bytes, (error) => (error ? reject(error) : resolve()));
    });

const decoder = new WireDecoder();
const cache = new WebFetchCache(workDir);
const breaker = new SearchCircuitBreaker();
const inflight = new Map();
let closed = false;

function stop() {
    closed = true;
    for (const controller of inflight.values()) {
        controller.abort(new Error("Web helper shutting down."));
    }
    inflight.clear();
    process.stdin.destroy();
}

process.on("SIGTERM", stop);
process.on("SIGINT", stop);

async function dispatch({ id, op, args }) {
    const controller = new AbortController();
    inflight.set(id, controller);
    try {
        let result;
        switch (op) {
            case "probe":
                await mkdir(workDir, { recursive: true });
                result = {
                    node: process.version,
                    platform: process.platform,
                    arch: process.arch,
                    capabilities: ["check-url", "fetch", "search", "repo", "stage-rendered-html"],
                };
                break;
            case "check-url":
                await assertSafeUrl(args?.url, {
                    allowPrivateHosts: Array.isArray(args?.allowPrivateHosts)
                        ? args.allowPrivateHosts
                        : [],
                });
                result = { ok: true };
                break;
            case "fetch":
                result = await runFetch(workDir, cache, args, { signal: controller.signal });
                break;
            case "fetch-cache-get":
                result = await runCachedFetch(workDir, cache, args);
                break;
            case "stage-rendered-html":
                result = await runStageRenderedHtml(workDir, cache, args);
                break;
            case "search":
                result = await runSearch(workDir, args, { breaker, signal: controller.signal });
                break;
            case "repo":
                result = await runRepo(workDir, args, { signal: controller.signal });
                break;
            case "staging-cleanup": {
                const target = typeof args?.stagingPath === "string" ? args.stagingPath : "";
                const stagingRoot = resolve(workDir, "staging");
                const resolvedTarget = target ? resolve(target) : "";
                const rel = resolvedTarget ? relative(stagingRoot, resolvedTarget) : "";
                if (
                    !rel ||
                    rel === "." ||
                    rel.startsWith("..") ||
                    rel.includes("..\\") ||
                    rel.includes("../")
                ) {
                    throw new Error(
                        "staging-cleanup path must reside inside the staging directory.",
                    );
                }
                await rm(resolvedTarget, { force: true, recursive: true });
                result = { cleaned: true };
                break;
            }
            case "cache-clear":
                await cache.clear();
                breaker.reset();
                result = { cleared: true };
                break;
            case "close":
                result = null;
                closed = true;
                break;
            default:
                throw new Error(`Unknown web helper operation: ${String(op)}`);
        }
        await send(encodeMessage({ id, result }));
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        if (!closed) {
            await send(encodeMessage({ id, error: message })).catch(() => {});
        }
    } finally {
        inflight.delete(id);
    }
}

try {
    for await (const chunk of process.stdin) {
        for (const record of decoder.push(chunk)) {
            const request = decodeMessage(record);
            if (request.op === "cancel") {
                const targetId = request.args?.id;
                const controller = inflight.get(targetId);
                if (controller) {
                    controller.abort(new Error("Web helper request cancelled."));
                }
                continue;
            }
            if (request.op === "close") {
                await dispatch(request);
                break;
            }
            void dispatch(request);
        }
        if (closed) break;
    }
} finally {
    stop();
}
