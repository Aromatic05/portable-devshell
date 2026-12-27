import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import type * as C from "@portable-devshell/harness-contracts";
import { compactObj, isRecord } from "@portable-devshell/harness-driver-core";
import { Hono, type Context } from "hono";

import type { HarnessOrchestrator } from "../../orchestrator/Orchestrator.js";
import { scanListeningPorts } from "../../services/HarnessOps.js";
import type { TerminalSessionManager } from "../../services/TerminalSessionManager.js";
import { httpErr, jsonRes, readJsonOr400, runApi } from "../HttpUtils.js";

const isStrArr = (v: unknown): v is string[] =>
    Array.isArray(v) && v.every((p) => typeof p === "string");
const VCS_ACTIONS = new Set([
    "stage",
    "unstage",
    "discard",
    "commit",
    "push",
    "pr",
    "commit-message",
]);
const intQ = (c: Context, k: string): number | undefined => {
    const n = Number.parseInt(c.req.query(k) ?? "", 10);
    return Number.isFinite(n) ? n : undefined;
};

export function createThreadRoutes(
    orch: HarnessOrchestrator,
    terminals: TerminalSessionManager,
    dataDir: string,
): Hono {
    const app = new Hono();
    const requireThread = (c: Context) => {
        const id = c.req.param("threadId") ?? "";
        const thread = orch.store.getThread(id);
        return thread
            ? { thread, id }
            : { res: httpErr(c, 404, "thread.not_found", `Thread "${id}" not found.`) };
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
        if (!VCS_ACTIONS.has(action))
            return httpErr(c, 404, "not_found", `Unknown VCS route: ${action}`);
        const bad = (msg: string) => httpErr(c, 400, "invalid_request", msg);
        const r = await readJsonOr400(c);
        if (!r.ok) return r.response;
        if (!isRecord(r.body)) return bad("Request body must be a JSON object.");
        const b = r.body;
        if (action === "stage" || action === "unstage") {
            if (b.paths !== undefined && !isStrArr(b.paths))
                return bad('Field "paths" must be an array of strings.');
            return runApi(c, () =>
                action === "stage"
                    ? orch.stageThreadChanges(threadId, b.paths as string[] | undefined)
                    : orch.unstageThreadChanges(threadId, b.paths as string[] | undefined),
            );
        }
        if (action === "discard") {
            if (!isStrArr(b.paths) || !b.paths.length)
                return bad('Field "paths" must be a non-empty array of strings.');
            return runApi(c, () => orch.discardThreadChanges(threadId, b.paths as string[]));
        }
        if (action === "push" || action === "commit-message")
            return runApi(c, () =>
                action === "push"
                    ? orch.pushThreadChanges(threadId)
                    : orch.generateThreadCommitMessage(threadId),
            );
        if (action === "pr") {
            if (typeof b.title !== "string" || !b.title.trim())
                return bad('Field "title" must be a non-empty string.');
            return runApi(c, () =>
                orch.createThreadPullRequest(
                    threadId,
                    compactObj({
                        title: b.title as string,
                        body: typeof b.body === "string" ? b.body : undefined,
                        base: typeof b.base === "string" ? b.base : undefined,
                        draft: typeof b.draft === "boolean" ? b.draft : undefined,
                    }) as { title: string; body?: string; base?: string; draft?: boolean },
                ),
            );
        }
        if (typeof b.message !== "string" || !b.message.trim())
            return bad('Field "message" must be a non-empty string.');
        if (b.stageAll !== undefined && typeof b.stageAll !== "boolean")
            return bad('Field "stageAll" must be a boolean.');
        return runApi(c, () =>
            orch.commitThreadChanges(
                threadId,
                b.message as string,
                b.stageAll as boolean | undefined,
            ),
        );
    });

    app.get("/:threadId/files", (c) =>
        runApi(c, async () => ({
            files: await orch.listThreadFiles(
                c.req.param("threadId"),
                c.req.query("q") ?? "",
                Math.min(Math.max(1, intQ(c, "limit") ?? 100), 500),
                {
                    includeDirs:
                        c.req.query("includeDirs") === "true" || c.req.query("includeDirs") === "1",
                },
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
        const r = await readJsonOr400(c);
        if (!r.ok) return r.response;
        if (!isRecord(r.body) || typeof r.body.command !== "string" || !r.body.command.trim())
            return httpErr(
                c,
                400,
                "invalid_request",
                "POST /exec requires a non-empty string 'command'.",
            );
        const cmd = r.body.command;
        return runApi(c, () =>
            orch.execThreadCommand(c.req.param("threadId"), cmd, c.req.raw.signal),
        );
    });
    app.post("/:threadId/transcript-export", async (c) => {
        const t = requireThread(c);
        if (t.res) return t.res;
        const r = await readJsonOr400(c);
        if (!r.ok) return r.response;
        const fmt = isRecord(r.body) && r.body.format !== undefined ? r.body.format : "jsonl";
        if (fmt !== "jsonl" && fmt !== "md")
            return httpErr(
                c,
                400,
                "invalid_request",
                "POST /transcript-export 'format' must be 'jsonl' or 'md'.",
            );
        return runApi(c, () => exportThreadTranscript(orch, dataDir, t.thread, fmt), 500);
    });
    app.get("/:threadId/items", (c) => {
        const t = requireThread(c);
        return t.res
            ? t.res
            : jsonRes(
                  c,
                  orch.store.listItemsPage(
                      t.id,
                      compactObj({ beforeSeq: intQ(c, "beforeSeq"), limit: intQ(c, "limit") }),
                  ),
              );
    });
    app.get("/:threadId/ports", (c) => {
        const t = requireThread(c);
        return t.res
            ? t.res
            : runApi(c, async () => ({
                  ports: await scanListeningPorts(terminals.getThreadPids(t.id)),
              }));
    });
    app.get("/:threadId/activity", (c) => {
        const t = requireThread(c);
        return t.res
            ? t.res
            : runApi(c, async () =>
                  orch.getThreadActivity(
                      t.id,
                      await scanListeningPorts(terminals.getThreadPids(t.id)),
                      terminals.hasSession(t.id),
                  ),
              );
    });
    app.get("/:threadId/vcs", (c) =>
        runApi(c, () => orch.getThreadVcsStatus(c.req.param("threadId"))),
    );
    app.get("/:threadId/diff", (c) => {
        const iw = c.req.query("ignoreWhitespace");
        return runApi(c, async () => ({
            files: await orch.getThreadDiff(c.req.param("threadId"), c.req.query("baseRef"), {
                ignoreWhitespace: iw === "1" || iw === "true",
            }),
        }));
    });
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
