import type { IncomingMessage, ServerResponse } from "node:http";

import { HARNESS_PROTOCOL_VERSION } from "@portable-devshell/harness-contracts";
import type * as C from "@portable-devshell/harness-contracts";
import { compactObj, isRecord } from "@portable-devshell/harness-driver-core";

import type { HarnessOrchestrator } from "../../Orchestrator.js";
import type { TerminalSessionManager } from "../../services/TerminalSessionManager.js";
import {
    errInfo,
    headerStr,
    readBodyOr400,
    runApi,
    sanitizePrefix,
    stripBasePrefix,
    writeErr,
    writeJson,
} from "../HttpUtils.js";
import type { StaticAssetServer } from "../StaticAssets.js";

import {
    SAFE_ATT_ID,
    handleAttachmentDownload,
    handleAttachmentUpload,
    verifyAttToken,
} from "./AttachmentRoutes.js";
import { handleThreadSub, handleThreadVcs } from "./ThreadRoutes.js";

export interface ApiRouterContext {
    readonly orch: HarnessOrchestrator;
    readonly terminals: TerminalSessionManager;
    readonly staticAssets?: StaticAssetServer;
    readonly basePath?: string;
    readonly dataDir: string;
    readonly gatewayToken?: string;
    readonly serverVersion: string;
    readonly startedAt: number;
    parseUrl(req: IncomingMessage): URL;
    isAuthorized(req: IncomingMessage, url: URL): boolean;
}

export async function handleHttpRequest(
    ctx: ApiRouterContext,
    req: IncomingMessage,
    res: ServerResponse,
): Promise<void> {
    const url = ctx.parseUrl(req);
    const method = req.method ?? "GET";
    const route = stripBasePrefix(url.pathname, ctx.basePath);
    if (route === "/mcp/bridge") return await ctx.orch.bridge.handleHttpRequest(req, res);
    if (method === "GET" && route === "/api/health") {
        const latestSeq = ctx.orch.store.latestSeq;
        return writeJson(res, 200, {
            ok: true,
            version: ctx.serverVersion,
            protocolVersion: HARNESS_PROTOCOL_VERSION,
            eventLogId: ctx.orch.store.eventLogId,
            seq: latestSeq,
            latestSeq,
            controlConnected: ctx.orch.isControlConnected(),
            pid: process.pid,
            uptimeMs: Date.now() - ctx.startedAt,
        });
    }
    if (method === "POST" && route.startsWith("/api/") && !route.startsWith("/api/callbacks/")) {
        const ct = headerStr(req, "content-type") ?? "";
        const isJson = /^application\/json(?:\s*;|$)/iu.test(ct);
        const isRawAttachment =
            route === "/api/attachments" &&
            Boolean(ct) &&
            !/^(?:application\/x-www-form-urlencoded|multipart\/form-data|text\/plain)(?:\s*;|$)/iu.test(
                ct,
            );
        if (!isJson && !isRawAttachment) {
            return writeErr(
                res,
                415,
                "unsupported_media_type",
                route === "/api/attachments"
                    ? "Content-Type must be application/json or a binary media type."
                    : "Content-Type must be application/json.",
            );
        }
    }
    if ((method === "POST" || method === "GET") && route.startsWith("/api/callbacks/"))
        return await handleCallback(ctx, req, res, url, method, route);
    if (method === "POST" && route.startsWith("/api/webhooks/"))
        return await handleWebhook(ctx, req, res, route);
    if (route.startsWith("/api/")) return await handleApi(ctx, req, res, url, method, route);
    if ((method === "GET" || method === "HEAD") && ctx.staticAssets) {
        const fwdPrefix = sanitizePrefix(headerStr(req, "x-forwarded-prefix"));
        if (route === "/") {
            const fwdUri = headerStr(req, "x-forwarded-uri") ?? headerStr(req, "x-original-url");
            const redirectBase =
                fwdPrefix && fwdUri && new URL(fwdUri, "http://localhost").pathname === fwdPrefix
                    ? fwdPrefix
                    : !fwdPrefix &&
                        [
                            ...(ctx.basePath ? [ctx.basePath.replace(/\/+$/u, "")] : []),
                            "/web/extensions/harness",
                        ].some((p) => p && url.pathname === p)
                      ? url.pathname
                      : undefined;
            if (redirectBase) {
                res.writeHead(302, {
                    location: `${redirectBase}/${url.search}`,
                    "cache-control": "no-cache",
                });
                res.end();
                return;
            }
        }
        if (await ctx.staticAssets.serve(req, route, method === "HEAD", res, fwdPrefix)) return;
    }
    writeErr(res, 404, "not_found", `Not found: ${route}`);
}

async function handleCallback(
    ctx: ApiRouterContext,
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    method: string,
    route: string,
): Promise<void> {
    const callbackId = decodeURIComponent(route.slice("/api/callbacks/".length)).trim();
    if (!callbackId) return writeErr(res, 404, "callback.not_found", "Missing callbackId.");
    const bearer = /^Bearer\s+(.+)$/iu.exec(headerStr(req, "authorization") ?? "")?.[1]?.trim();
    const secret =
        headerStr(req, "x-harness-secret") ??
        bearer ??
        (url.searchParams.get("secret")?.trim() || undefined);
    let payload: C.JsonValue;
    if (method === "GET") {
        const q: Record<string, string> = {};
        for (const [k, v] of url.searchParams.entries()) if (k !== "secret") q[k] = v;
        payload = Object.keys(q).length ? { query: q } : {};
    } else {
        const r = await readBodyOr400(req, res);
        if (!r.ok) return;
        payload = r.body as C.JsonValue;
    }
    const out = ctx.orch.eventKernel.publishCallback(callbackId, payload, secret);
    if (out.unauthorized)
        return writeErr(res, 401, "unauthorized", "Invalid or missing callback secret.");
    writeJson(res, 200, {
        ok: true,
        callbackId: out.callbackId,
        matchedTriggers: out.matchedTriggers,
        matchedWaiters: out.matchedWaiters,
    });
}

async function handleWebhook(
    ctx: ApiRouterContext,
    req: IncomingMessage,
    res: ServerResponse,
    route: string,
): Promise<void> {
    const channelId = decodeURIComponent(route.slice("/api/webhooks/".length));
    if (!channelId) return writeErr(res, 404, "not_found", "Missing channelId.");
    const r = await readBodyOr400(req, res);
    if (!r.ok) return;
    const headers: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(req.headers))
        headers[k.toLowerCase()] = Array.isArray(v) ? v[0] : v;
    try {
        writeJson(res, 200, {
            ok: true,
            result: await ctx.orch.channels.handleInboundWebhook(
                channelId,
                r.body as C.JsonValue,
                headers,
            ),
        });
    } catch (err) {
        writeJson(res, 403, { ok: false, ...errInfo(err) });
    }
}

async function handleApi(
    ctx: ApiRouterContext,
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    method: string,
    route: string,
): Promise<void> {
    const isAttGet = method === "GET" && route.startsWith("/api/attachments/");
    const attId = isAttGet
        ? decodeURIComponent(route.slice("/api/attachments/".length))
        : undefined;
    const authed = isAttGet
        ? Boolean(
              attId &&
              SAFE_ATT_ID.test(attId) &&
              (ctx.isAuthorized(req, url) ||
                  (url.searchParams.get("att")?.trim() &&
                      verifyAttToken(
                          ctx.gatewayToken,
                          attId,
                          url.searchParams.get("att")!.trim(),
                      ))),
          )
        : ctx.isAuthorized(req, url);
    if (!authed) return writeErr(res, 401, "unauthorized", "Unauthorized");
    const ae = headerStr(req, "accept-encoding");
    if (method === "GET" && route === "/api/shell")
        return writeJson(res, 200, await ctx.orch.getShellSnapshot(), ae);
    if (method === "GET" && route === "/api/bots")
        return writeJson(
            res,
            200,
            {
                bots: ctx.orch.channels.listBotStatuses(),
                botAdapters: ctx.orch.channels.listAdapterDescriptors(),
            },
            ae,
        );
    if (method === "GET" && route === "/api/fs/dirs") {
        const ih = url.searchParams.get("includeHidden");
        return await runApi(
            res,
            () =>
                ctx.orch.browseDirectory({
                    includeHidden: ih === "true" || ih === "1",
                    ...compactObj({
                        instance: url.searchParams.get("instance") ?? undefined,
                        path: url.searchParams.get("path") ?? undefined,
                    }),
                }),
            400,
            ae,
        );
    }
    if (method === "GET" && route === "/api/threads/search") {
        const lim = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
        return writeJson(
            res,
            200,
            {
                threads: ctx.orch.store.searchThreads(
                    url.searchParams.get("q") ?? "",
                    compactObj({
                        projectId: url.searchParams.get("projectId") || undefined,
                        sid: url.searchParams.get("sid") || undefined,
                        limit: Number.isFinite(lim) ? lim : undefined,
                    }),
                ),
            },
            ae,
        );
    }
    const vcsM =
        method === "POST"
            ? /^\/api\/threads\/([^/]+)\/vcs\/(stage|unstage|discard|commit|push|pr|commit-message)$/u.exec(
                  route,
              )
            : null;
    if (vcsM)
        return await handleThreadVcs(ctx.orch, req, res, decodeURIComponent(vcsM[1]!), vcsM[2]!);
    const subM =
        /^\/api\/threads\/([^/]+)\/(files|file|exec|vcs|diff|items|ports|activity|transcript-export)$/u.exec(
            route,
        );
    if (subM)
        return await handleThreadSub(
            ctx.orch,
            ctx.terminals,
            ctx.dataDir,
            req,
            res,
            url,
            method,
            decodeURIComponent(subM[1]!),
            subM[2]!,
        );
    if (method === "GET" && route.startsWith("/api/threads/")) {
        const tid = decodeURIComponent(route.slice("/api/threads/".length));
        const detail = await ctx.orch.getThreadDetail(tid);
        return detail
            ? writeJson(res, 200, detail, ae)
            : writeErr(res, 404, "thread.not_found", `Thread "${tid}" not found.`);
    }
    if (method === "POST" && route === "/api/attachments")
        return await handleAttachmentUpload(req, res, url, ctx.dataDir, ctx.gatewayToken);
    if (isAttGet && attId) return await handleAttachmentDownload(res, ctx.dataDir, attId);
    if (method === "GET" && route === "/api/memories") {
        const sp = url.searchParams.get("scope");
        const scope =
            sp === "global" || sp === "project" || sp === "thread"
                ? (sp as C.MemoryScope)
                : undefined;
        const rawLim = Number.parseInt(url.searchParams.get("limit") ?? "", 10);
        return writeJson(
            res,
            200,
            {
                memories: ctx.orch.store.searchMemories({
                    includeInherited: true,
                    ...compactObj({
                        scope,
                        projectId: url.searchParams.get("projectId") ?? undefined,
                        threadId: url.searchParams.get("threadId") ?? undefined,
                        query: url.searchParams.get("q") || undefined,
                        limit: Number.isFinite(rawLim)
                            ? Math.min(Math.max(1, rawLim), 200)
                            : undefined,
                    }),
                }),
            },
            ae,
        );
    }
    if (method === "GET" && route === "/api/prompts/preview") {
        const driverId = url.searchParams.get("driverId")?.trim();
        if (!driverId)
            return writeErr(
                res,
                400,
                "invalid_request",
                "Missing required 'driverId' query parameter.",
            );
        return await runApi(
            res,
            () =>
                ctx.orch.getPromptPreview(
                    compactObj({
                        driverInstanceId: driverId,
                        projectId: url.searchParams.get("projectId")?.trim() || undefined,
                    }) as { driverInstanceId: string; projectId?: string },
                ),
            400,
            ae,
        );
    }
    if (method === "POST" && route === "/api/commands") {
        const r = await readBodyOr400(req, res);
        if (!r.ok) return;
        if (!isRecord(r.body) || typeof r.body.type !== "string")
            return writeErr(
                res,
                400,
                "invalid_command",
                "Command body must be a JSON object with a string 'type'.",
            );
        return await runApi(res, async () => ({
            ok: true,
            result: await ctx.orch.handleCommand(r.body as unknown as C.HarnessCommand),
        }));
    }
    writeErr(res, 404, "not_found", `Unknown API route: ${route}`);
}
