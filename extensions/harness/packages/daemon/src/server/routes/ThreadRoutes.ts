import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type * as C from "@portable-devshell/harness-contracts";
import { compactObj } from "@portable-devshell/harness-driver-core";
import { Hono, type Context } from "hono";
import { z } from "zod";

import type { HarnessOrchestrator } from "../../orchestrator/Orchestrator.js";
import { scanListeningPorts } from "../../services/HarnessOps.js";
import type { TerminalSessionManager } from "../../services/TerminalSessionManager.js";
import { httpErr, jsonRes, parseBody, runApi } from "../HttpUtils.js";

const neStr = (msg: string) => z.string({ error: msg }).refine((s) => s.trim().length > 0, msg);
const optPaths = z.object({
    paths: z.array(z.string(), { error: 'Field "paths" must be an array of strings.' }).optional(),
});
const emptyObj = z.object({});
type VcsActionSpec = readonly [
    z.ZodType,
    (o: HarnessOrchestrator, id: string, b: never) => Promise<unknown>,
];
const VCS_ACTIONS: Record<string, VcsActionSpec> = {
    stage: [optPaths, (o, id, b: { paths?: string[] }) => o.stageThreadChanges(id, b.paths)],
    unstage: [optPaths, (o, id, b: { paths?: string[] }) => o.unstageThreadChanges(id, b.paths)],
    discard: [
        z.object({
            paths: z
                .array(z.string(), { error: 'Field "paths" must be a non-empty array of strings.' })
                .min(1, 'Field "paths" must be a non-empty array of strings.'),
        }),
        (o, id, b: { paths: string[] }) => o.discardThreadChanges(id, b.paths),
    ],
    commit: [
        z.object({
            message: neStr('Field "message" must be a non-empty string.'),
            stageAll: z.boolean({ error: 'Field "stageAll" must be a boolean.' }).optional(),
        }),
        (o, id, b: { message: string; stageAll?: boolean }) =>
            o.commitThreadChanges(id, b.message, b.stageAll),
    ],
    push: [emptyObj, (o, id) => o.pushThreadChanges(id)],
    "commit-message": [emptyObj, (o, id) => o.generateThreadCommitMessage(id)],
    pr: [
        z.object({
            title: neStr('Field "title" must be a non-empty string.'),
            body: z.string().optional().catch(undefined),
            base: z.string().optional().catch(undefined),
            draft: z.boolean().optional().catch(undefined),
        }),
        (o, id, b: { title: string; body?: string; base?: string; draft?: boolean }) =>
            o.createThreadPullRequest(
                id,
                compactObj(b) as { title: string; body?: string; base?: string; draft?: boolean },
            ),
    ],
};
const execSchema = z.object({
    command: neStr("POST /exec requires a non-empty string 'command'."),
});
const exportSchema = z.object({
    format: z
        .enum(["jsonl", "md"], {
            error: "POST /transcript-export 'format' must be 'jsonl' or 'md'.",
        })
        .default("jsonl"),
});
const intQ = (c: Context, k: string): number | undefined => {
    const n = Number.parseInt(c.req.query(k) ?? "", 10);
    return Number.isFinite(n) ? n : undefined;
};
const PORTS_CACHE_TTL_MS = 3_000;
const MAX_PORTS_CACHE_ENTRIES = 128;

export function createThreadRoutes(
    orch: HarnessOrchestrator,
    terminals: TerminalSessionManager,
    dataDir: string,
): Hono {
    const app = new Hono();
    const portsCache = new Map<
        string,
        { readonly ports: readonly C.ListeningPortEntry[]; readonly expiresAt: number }
    >();
    const portsInFlight = new Map<string, Promise<C.ListeningPortEntry[]>>();
    const getThreadListeningPorts = async (threadId: string): Promise<C.ListeningPortEntry[]> => {
        if (!terminals.hasSession(threadId)) {
            portsCache.delete(threadId);
            return [];
        }
        const now = Date.now();
        const cached = portsCache.get(threadId);
        if (cached && now < cached.expiresAt) return [...cached.ports];
        const existing = portsInFlight.get(threadId);
        if (existing) return [...(await existing)];
        const task = (async (): Promise<C.ListeningPortEntry[]> => {
            const pids = terminals.getThreadPids(threadId);
            const ports = pids.length ? await scanListeningPorts(pids) : [];
            if (portsCache.size >= MAX_PORTS_CACHE_ENTRIES) {
                const firstKey = portsCache.keys().next().value;
                if (firstKey !== undefined) portsCache.delete(firstKey);
            }
            portsCache.set(threadId, { ports, expiresAt: Date.now() + PORTS_CACHE_TTL_MS });
            return ports;
        })().finally(() => {
            if (portsInFlight.get(threadId) === task) portsInFlight.delete(threadId);
        });
        portsInFlight.set(threadId, task);
        return [...(await task)];
    };
    const withThread = (c: Context, fn: (t: C.ThreadRecord) => Response | Promise<Response>) => {
        const id = c.req.param("threadId") ?? "";
        const t = orch.store.getThread(id);
        return t ? fn(t) : httpErr(c, 404, "thread.not_found", `Thread "${id}" not found.`);
    };
    app.get("/search", (c) =>
        jsonRes(c, {
            threads: orch.store.searchThreads(
                c.req.query("q") ?? "",
                compactObj({
                    projectId: c.req.query("projectId") || undefined,
                    sid: c.req.query("sid") || undefined,
                    limit: intQ(c, "limit"),
                }),
            ),
        }),
    );
    app.post("/:threadId/vcs/:action", async (c) => {
        const { threadId, action } = c.req.param();
        const spec = Object.hasOwn(VCS_ACTIONS, action) ? VCS_ACTIONS[action] : undefined;
        if (!spec) return httpErr(c, 404, "not_found", `Unknown VCS route: ${action}`);
        const p = await parseBody(c, spec[0]);
        return p.ok ? runApi(c, () => spec[1](orch, threadId, p.data as never)) : p.response;
    });
    app.get("/:threadId/files", (c) =>
        runApi(c, async () => ({
            files: await orch.listThreadFiles(
                c.req.param("threadId"),
                c.req.query("q") ?? "",
                Math.min(Math.max(1, intQ(c, "limit") ?? 100), 500),
                { includeDirs: /^(?:true|1)$/u.test(c.req.query("includeDirs") ?? "") },
            ),
        })),
    );
    app.get("/:threadId/file", (c) => {
        const p = c.req.query("path");
        return p?.trim()
            ? runApi(c, () => orch.readThreadFile(c.req.param("threadId"), p))
            : httpErr(c, 400, "invalid_request", "Missing required 'path' query parameter.");
    });
    app.post("/:threadId/exec", async (c) => {
        const p = await parseBody(
            c,
            execSchema,
            "invalid_request",
            "POST /exec requires a non-empty string 'command'.",
        );
        return p.ok
            ? runApi(c, () =>
                  orch.execThreadCommand(c.req.param("threadId"), p.data.command, c.req.raw.signal),
              )
            : p.response;
    });
    app.post("/:threadId/transcript-export", (c) =>
        withThread(c, async (t) => {
            const p = await parseBody(c, exportSchema);
            return p.ok
                ? runApi(c, () => exportThreadTranscript(orch, dataDir, t, p.data.format), 500)
                : p.response;
        }),
    );
    app.get("/:threadId/items/:itemId", (c) =>
        withThread(c, (t) => {
            const itemId = c.req.param("itemId") ?? "";
            const item = orch.store.getItem(itemId);
            if (!item || item.threadId !== t.id) {
                return httpErr(
                    c,
                    404,
                    "item.not_found",
                    `Item "${itemId}" not found on thread "${t.id}".`,
                );
            }
            return jsonRes(c, item);
        }),
    );
    app.get("/:threadId/items", (c) =>
        withThread(c, (t) =>
            jsonRes(
                c,
                orch.store.listItemsPage(
                    t.id,
                    compactObj({ beforeSeq: intQ(c, "beforeSeq"), limit: intQ(c, "limit") }),
                ),
            ),
        ),
    );
    app.get("/:threadId/ports", (c) =>
        withThread(c, (t) =>
            runApi(c, async () => ({
                ports: await getThreadListeningPorts(t.id),
            })),
        ),
    );
    app.get("/:threadId/activity", (c) =>
        withThread(c, (t) =>
            runApi(c, async () =>
                orch.getThreadActivity(
                    t.id,
                    await getThreadListeningPorts(t.id),
                    terminals.hasSession(t.id),
                ),
            ),
        ),
    );
    app.get("/:threadId/vcs", (c) =>
        runApi(c, () => orch.getThreadVcsStatus(c.req.param("threadId"))),
    );
    app.get("/:threadId/diff", (c) =>
        runApi(c, async () => ({
            files: await orch.getThreadDiff(c.req.param("threadId"), c.req.query("baseRef"), {
                ignoreWhitespace: /^(?:true|1)$/u.test(c.req.query("ignoreWhitespace") ?? ""),
            }),
        })),
    );
    app.get("/:threadId", async (c) => {
        const tid = c.req.param("threadId");
        const detail = await orch.getThreadDetail(tid);
        return detail
            ? jsonRes(c, detail)
            : httpErr(c, 404, "thread.not_found", `Thread "${tid}" not found.`);
    });
    return app;
}

export async function exportThreadTranscript(
    orch: HarnessOrchestrator,
    dataDir: string,
    thread: C.ThreadRecord,
    format: "jsonl" | "md",
): Promise<{
    path: string;
    format: "jsonl" | "md";
    turnCount: number;
    itemCount: number;
    bytes: number;
}> {
    const turns = orch.store.listTurns(thread.id);
    const items = orch.store.listItems(thread.id);
    const exportedAt = new Date().toISOString();
    let body: string;
    if (format === "jsonl") {
        body = `${[
            JSON.stringify({ type: "thread", exportedAt, thread }),
            ...turns.map((turn) => JSON.stringify({ type: "turn", turn })),
            ...items.map((item) => JSON.stringify({ type: "item", item })),
        ].join("\n")}\n`;
    } else {
        const out = [
            `# ${thread.title || thread.path}`,
            "",
            `- **Thread ID**: \`${thread.id}\``,
            `- **Path**: \`${thread.path}\``,
            `- **Driver**: \`${thread.driverKind}\`${thread.model ? ` (\`${thread.model}\`)` : ""}`,
            `- **Exported At**: ${exportedAt}`,
            "",
        ];
        for (const item of items) {
            if (item.kind === "user_message") out.push("## User", "", item.text, "");
            else if (item.kind === "assistant_message") out.push("## Assistant", "", item.text, "");
            else if (item.kind === "tool_call")
                out.push(`- Tool \`${item.toolName}\` (${item.status})`, "");
            else if (item.kind === "system_notice") out.push(`> ${item.text}`, "");
        }
        body = `${out.join("\n").trimEnd()}\n`;
    }
    const safeSeg = (v: string) => v.replace(/[^A-Za-z0-9_-]/gu, "_").slice(0, 64) || "thread";
    const dir = join(dataDir, "transcripts");
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const outPath = join(dir, `${safeSeg(thread.sid)}-${safeSeg(thread.id)}.${format}`);
    const tmpPath = `${outPath}.${randomUUID()}.tmp`;
    try {
        await writeFile(tmpPath, body, { encoding: "utf8", mode: 0o600, flag: "wx" });
        await rename(tmpPath, outPath);
    } finally {
        await rm(tmpPath, { force: true }).catch(() => {});
    }
    return {
        path: outPath,
        format,
        turnCount: turns.length,
        itemCount: items.length,
        bytes: Buffer.byteLength(body, "utf8"),
    };
}
