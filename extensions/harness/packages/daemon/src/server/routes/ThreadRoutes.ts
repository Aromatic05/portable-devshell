import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";

import type * as C from "@portable-devshell/harness-contracts";
import { compactObj, isRecord } from "@portable-devshell/harness-driver-core";

import type { HarnessOrchestrator } from "../../orchestrator/Orchestrator.js";
import { scanListeningPorts } from "../../services/HarnessOps.js";
import type { TerminalSessionManager } from "../../services/TerminalSessionManager.js";
import { headerStr, readBodyOr400, runApi, writeErr, writeJson } from "../HttpUtils.js";

const isStrArr = (v: unknown): v is string[] =>
    Array.isArray(v) && v.every((p) => typeof p === "string");
export async function handleThreadVcs(
    orch: HarnessOrchestrator,
    req: IncomingMessage,
    res: ServerResponse,
    threadId: string,
    action: string,
): Promise<void> {
    const bad = (msg: string) => writeErr(res, 400, "invalid_request", msg);
    const r = await readBodyOr400(req, res);
    if (!r.ok) return;
    if (!isRecord(r.body)) return bad("Request body must be a JSON object.");
    const b = r.body;
    if (action === "stage" || action === "unstage") {
        if (b.paths !== undefined && !isStrArr(b.paths))
            return bad('Field "paths" must be an array of strings.');
        return await runApi(res, () =>
            action === "stage"
                ? orch.stageThreadChanges(threadId, b.paths as string[] | undefined)
                : orch.unstageThreadChanges(threadId, b.paths as string[] | undefined),
        );
    }
    if (action === "discard") {
        if (!isStrArr(b.paths) || !b.paths.length)
            return bad('Field "paths" must be a non-empty array of strings.');
        return await runApi(res, () => orch.discardThreadChanges(threadId, b.paths as string[]));
    }
    if (action === "push" || action === "commit-message")
        return await runApi(res, () =>
            action === "push"
                ? orch.pushThreadChanges(threadId)
                : orch.generateThreadCommitMessage(threadId),
        );
    if (action === "pr") {
        if (typeof b.title !== "string" || !b.title.trim())
            return bad('Field "title" must be a non-empty string.');
        return await runApi(res, () =>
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
    return await runApi(res, () =>
        orch.commitThreadChanges(threadId, b.message as string, b.stageAll as boolean | undefined),
    );
}
export async function handleThreadSub(
    orch: HarnessOrchestrator,
    terminals: TerminalSessionManager,
    dataDir: string,
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    method: string,
    threadId: string,
    action: string,
): Promise<void> {
    const bad = (msg: string) => writeErr(res, 400, "invalid_request", msg);
    const qp = (k: string) => url.searchParams.get(k);
    const ae = headerStr(req, "accept-encoding");
    if (method === "GET" && action === "files") {
        const raw = Number.parseInt(qp("limit") ?? "100", 10);
        const limit = Math.min(Math.max(1, Number.isFinite(raw) ? raw : 100), 500);
        const inc = qp("includeDirs");
        return await runApi(
            res,
            async () => ({
                files: await orch.listThreadFiles(threadId, qp("q") ?? "", limit, {
                    includeDirs: inc === "true" || inc === "1",
                }),
            }),
            400,
            ae,
        );
    }
    if (method === "GET" && action === "file") {
        const p = qp("path");
        return p?.trim()
            ? await runApi(res, () => orch.readThreadFile(threadId, p), 400, ae)
            : bad("Missing required 'path' query parameter.");
    }
    if (method === "POST" && action === "exec") {
        const r = await readBodyOr400(req, res);
        if (!r.ok) return;
        if (!isRecord(r.body) || typeof r.body.command !== "string" || !r.body.command.trim())
            return bad("POST /exec requires a non-empty string 'command'.");
        const cmd = r.body.command;
        const ac = new AbortController();
        const onClose = () => {
            if (!res.writableEnded) ac.abort();
        };
        res.on("close", onClose);
        try {
            await runApi(res, () => orch.execThreadCommand(threadId, cmd, ac.signal));
        } finally {
            res.off("close", onClose);
        }
        return;
    }
    if (method === "POST" && action === "transcript-export") {
        const thread = orch.store.getThread(threadId);
        if (!thread)
            return writeErr(res, 404, "thread.not_found", `Thread "${threadId}" not found.`);
        const r = await readBodyOr400(req, res);
        if (!r.ok) return;
        const fmt = isRecord(r.body) && r.body.format !== undefined ? r.body.format : "jsonl";
        if (fmt !== "jsonl" && fmt !== "md")
            return bad("POST /transcript-export 'format' must be 'jsonl' or 'md'.");
        return await runApi(res, () => exportThreadTranscript(orch, dataDir, thread, fmt), 500, ae);
    }
    if (method === "GET" && (action === "items" || action === "ports" || action === "activity")) {
        if (!orch.store.getThread(threadId))
            return writeErr(res, 404, "thread.not_found", `Thread "${threadId}" not found.`);
        if (action === "ports")
            return await runApi(res, async () => ({
                ports: await scanListeningPorts(terminals.getThreadPids(threadId)),
            }));
        if (action === "activity")
            return await runApi(
                res,
                async () =>
                    await orch.getThreadActivity(
                        threadId,
                        await scanListeningPorts(terminals.getThreadPids(threadId)),
                        terminals.hasSession(threadId),
                    ),
                400,
                ae,
            );
        const intParam = (k: string) => {
            const n = Number.parseInt(qp(k) ?? "", 10);
            return Number.isFinite(n) ? n : undefined;
        };
        return writeJson(
            res,
            200,
            orch.store.listItemsPage(
                threadId,
                compactObj({ beforeSeq: intParam("beforeSeq"), limit: intParam("limit") }),
            ),
            ae,
        );
    }
    if (method === "GET" && action === "vcs")
        return await runApi(res, () => orch.getThreadVcsStatus(threadId), 400, ae);
    if (method === "GET" && action === "diff") {
        const iw = qp("ignoreWhitespace");
        return await runApi(
            res,
            async () => ({
                files: await orch.getThreadDiff(threadId, qp("baseRef") ?? undefined, {
                    ignoreWhitespace: iw === "1" || iw === "true",
                }),
            }),
            400,
            ae,
        );
    }
    writeErr(res, 404, "not_found", `Unknown route: ${action}`);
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
