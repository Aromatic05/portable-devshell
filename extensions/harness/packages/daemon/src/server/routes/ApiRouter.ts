import type { IncomingMessage, ServerResponse } from "node:http";

import { HARNESS_PROTOCOL_VERSION } from "@portable-devshell/harness-contracts";
import type * as C from "@portable-devshell/harness-contracts";
import { compactObj, isRecord } from "@portable-devshell/harness-driver-core";
import type { HarnessOrchestrator } from "../../orchestrator/Orchestrator.js";
import type { TerminalSessionManager } from "../../services/TerminalSessionManager.js";
import * as H from "../HttpUtils.js";
import type { StaticAssetServer } from "../StaticAssets.js";
import * as Att from "./AttachmentRoutes.js";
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
    const route = H.stripBasePrefix(url.pathname, ctx.basePath);
    if (route === "/mcp/bridge") return await ctx.orch.bridge.handleHttpRequest(req, res);
    if (method === "GET" && route === "/api/health") {
        const latestSeq = ctx.orch.store.latestSeq;
        return H.writeJson(res, 200, {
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
        const ct = H.headerStr(req, "content-type") ?? "";
        const okJson = /^application\/json(?:\s*;|$)/iu.test(ct);
        const okRawAtt =
            route === "/api/attachments" &&
            Boolean(ct) &&
            !/^(?:application\/x-www-form-urlencoded|multipart\/form-data|text\/plain)(?:\s*;|$)/iu.test(
                ct,
            );
        if (!okJson && !okRawAtt)
            return H.writeErr(
                res,
                415,
                "unsupported_media_type",
                route === "/api/attachments"
                    ? "Content-Type must be application/json or a binary media type."
                    : "Content-Type must be application/json.",
            );
    }
    if ((method === "POST" || method === "GET") && route.startsWith("/api/callbacks/"))
        return await handleCallback(ctx, req, res, url, method, route);
    if (method === "POST" && route.startsWith("/api/webhooks/"))
        return await handleWebhook(ctx, req, res, route);
    if (route.startsWith("/api/")) return await handleApi(ctx, req, res, url, method, route);
    if ((method === "GET" || method === "HEAD") && ctx.staticAssets) {
        const fwdPrefix = H.sanitizePrefix(H.headerStr(req, "x-forwarded-prefix"));
        if (route === "/") {
            const fwdUri =
                H.headerStr(req, "x-forwarded-uri") ?? H.headerStr(req, "x-original-url");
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
    H.writeErr(res, 404, "not_found", `Not found: ${route}`);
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
    if (!callbackId) return H.writeErr(res, 404, "callback.not_found", "Missing callbackId.");
    const bearer = /^Bearer\s+(.+)$/iu.exec(H.headerStr(req, "authorization") ?? "")?.[1]?.trim();
    const secret =
        H.headerStr(req, "x-harness-secret") ??
        bearer ??
        (url.searchParams.get("secret")?.trim() || undefined);
    let payload: C.JsonValue;
    if (method === "GET") {
        const q: Record<string, string> = {};
        for (const [k, v] of url.searchParams.entries()) if (k !== "secret") q[k] = v;
        payload = Object.keys(q).length ? { query: q } : {};
    } else {
        const r = await H.readBodyOr400(req, res);
        if (!r.ok) return;
        payload = r.body as C.JsonValue;
    }
    const out = ctx.orch.eventKernel.publishCallback(callbackId, payload, secret);
    if (out.unauthorized)
        return H.writeErr(res, 401, "unauthorized", "Invalid or missing callback secret.");
    H.writeJson(res, 200, {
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
    if (!channelId) return H.writeErr(res, 404, "not_found", "Missing channelId.");
    const r = await H.readBodyOr400(req, res);
    if (!r.ok) return;
    const headers: Record<string, string | undefined> = {};
    for (const [k, v] of Object.entries(req.headers))
        headers[k.toLowerCase()] = Array.isArray(v) ? v[0] : v;
    try {
        H.writeJson(res, 200, {
            ok: true,
            result: await ctx.orch.channels.handleInboundWebhook(
                channelId,
                r.body as C.JsonValue,
                headers,
            ),
        });
    } catch (err) {
        H.writeJson(res, 403, { ok: false, ...H.errInfo(err) });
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
    const qp = (k: string) => url.searchParams.get(k);
    const isAttGet = method === "GET" && route.startsWith("/api/attachments/");
    const attId = isAttGet
        ? decodeURIComponent(route.slice("/api/attachments/".length))
        : undefined;
    const attTok = qp("att")?.trim();
    const authed = isAttGet
        ? Boolean(
              attId &&
              Att.SAFE_ATT_ID.test(attId) &&
              (ctx.isAuthorized(req, url) ||
                  (attTok && Att.verifyAttToken(ctx.gatewayToken, attId, attTok))),
          )
        : ctx.isAuthorized(req, url);
    if (!authed) return H.writeErr(res, 401, "unauthorized", "Unauthorized");
    const ae = H.headerStr(req, "accept-encoding");
    const { orch } = ctx;
    if (method === "GET" && route === "/api/shell")
        return H.writeJson(res, 200, await orch.getShellSnapshot(), ae);
    if (method === "GET" && route === "/api/bots")
        return H.writeJson(
            res,
            200,
            {
                bots: orch.channels.listBotStatuses(),
                botAdapters: orch.channels.listAdapterDescriptors(),
            },
            ae,
        );
    if (method === "GET" && route === "/api/fs/dirs")
        return await H.runApi(
            res,
            () =>
                orch.browseDirectory({
                    includeHidden: qp("includeHidden") === "true" || qp("includeHidden") === "1",
                    ...compactObj({
                        instance: qp("instance") ?? undefined,
                        path: qp("path") ?? undefined,
                    }),
                }),
            400,
            ae,
        );
    if (method === "GET" && route === "/api/threads/search") {
        const lim = Number.parseInt(qp("limit") ?? "", 10);
        return H.writeJson(
            res,
            200,
            {
                threads: orch.store.searchThreads(
                    qp("q") ?? "",
                    compactObj({
                        projectId: qp("projectId") || undefined,
                        sid: qp("sid") || undefined,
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
    if (vcsM) return await handleThreadVcs(orch, req, res, decodeURIComponent(vcsM[1]!), vcsM[2]!);
    const subM =
        /^\/api\/threads\/([^/]+)\/(files|file|exec|vcs|diff|items|ports|activity|transcript-export)$/u.exec(
            route,
        );
    if (subM)
        return await handleThreadSub(
            orch,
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
        const detail = await orch.getThreadDetail(tid);
        return detail
            ? H.writeJson(res, 200, detail, ae)
            : H.writeErr(res, 404, "thread.not_found", `Thread "${tid}" not found.`);
    }
    if (method === "POST" && route === "/api/attachments")
        return await Att.handleAttachmentUpload(req, res, url, ctx.dataDir, ctx.gatewayToken);
    if (isAttGet && attId) return await Att.handleAttachmentDownload(res, ctx.dataDir, attId);
    if (method === "GET" && route === "/api/memories") {
        const sp = qp("scope");
        const scope =
            sp === "global" || sp === "project" || sp === "thread"
                ? (sp as C.MemoryScope)
                : undefined;
        const lim = Number.parseInt(qp("limit") ?? "", 10);
        return H.writeJson(
            res,
            200,
            {
                memories: orch.store.searchMemories({
                    includeInherited: true,
                    ...compactObj({
                        scope,
                        projectId: qp("projectId") ?? undefined,
                        threadId: qp("threadId") ?? undefined,
                        query: qp("q") || undefined,
                        limit: Number.isFinite(lim) ? Math.min(Math.max(1, lim), 200) : undefined,
                    }),
                }),
            },
            ae,
        );
    }
    if (method === "GET" && route === "/api/prompts/preview") {
        const driverId = qp("driverId")?.trim();
        if (!driverId)
            return H.writeErr(
                res,
                400,
                "invalid_request",
                "Missing required 'driverId' query parameter.",
            );
        return await H.runApi(
            res,
            () =>
                orch.getPromptPreview(
                    compactObj({
                        driverInstanceId: driverId,
                        projectId: qp("projectId")?.trim() || undefined,
                    }) as {
                        driverInstanceId: string;
                        projectId?: string;
                    },
                ),
            400,
            ae,
        );
    }
    if (method === "POST" && route === "/api/commands") {
        const r = await H.readBodyOr400(req, res);
        if (!r.ok) return;
        if (!isRecord(r.body) || typeof r.body.type !== "string")
            return H.writeErr(
                res,
                400,
                "invalid_command",
                "Command body must be a JSON object with a string 'type'.",
            );
        return await H.runApi(res, async () => ({
            ok: true,
            result: await orch.handleCommand(r.body as unknown as C.HarnessCommand),
        }));
    }
    H.writeErr(res, 404, "not_found", `Unknown API route: ${route}`);
}
