import { HARNESS_PROTOCOL_VERSION } from "@portable-devshell/harness-contracts";
import type * as C from "@portable-devshell/harness-contracts";
import { compactObj } from "@portable-devshell/harness-driver-core";
import { Hono } from "hono";
import { z } from "zod";

import type { HarnessOrchestrator } from "../../orchestrator/Orchestrator.js";
import type { TerminalSessionManager } from "../../services/TerminalSessionManager.js";
import * as H from "../HttpUtils.js";
import { WebDistForbiddenError, type StaticAssetServer } from "../StaticAssets.js";
import * as Att from "./AttachmentRoutes.js";
import { createThreadRoutes } from "./ThreadRoutes.js";

export interface ApiRouterContext {
    readonly orch: HarnessOrchestrator;
    readonly terminals: TerminalSessionManager;
    readonly staticAssets?: StaticAssetServer;
    readonly basePath?: string;
    readonly dataDir: string;
    readonly gatewayToken?: string;
    readonly serverVersion: string;
    readonly startedAt: number;
    isAuthorized(req: Request, url: URL): boolean;
    reloadWebDist?(webDistDir?: string): Promise<string>;
}

const CORS_SAFELISTED_CT_RE =
    /^(?:application\/x-www-form-urlencoded|multipart\/form-data|text\/plain)(?:\s*;|$)/iu;
const commandBodySchema = z
    .object({
        type: z.string({ error: "Command body must be a JSON object with a string 'type'." }),
    })
    .passthrough();
const reloadWebDistBodySchema = z.object({
    webDistDir: z
        .string({ error: 'Field "webDistDir" must be a non-empty string.' })
        .trim()
        .min(1, 'Field "webDistDir" must be a non-empty string.')
        .optional(),
});

export function createApiApp(ctx: ApiRouterContext): Hono {
    const { orch } = ctx;
    const app = new Hono({
        getPath: (req) => H.stripBasePrefix(new URL(req.url).pathname, ctx.basePath),
    });
    app.onError((err, c) => H.jsonRes(c, { ok: false, ...H.errInfo(err) }, 500));
    app.all("/mcp/bridge", (c) => orch.bridge.handleWebRequest(c.req.raw));

    app.get("/api/health", (c) => {
        const latestSeq = orch.store.latestSeq;
        return H.jsonRes(c, {
            ok: true,
            version: ctx.serverVersion,
            protocolVersion: HARNESS_PROTOCOL_VERSION,
            eventLogId: orch.store.eventLogId,
            seq: latestSeq,
            latestSeq,
            controlConnected: orch.isControlConnected(),
            draining: orch.isDraining(),
            activeTurnCount: orch.getActiveTurnCount(),
            pid: process.pid,
            uptimeMs: Date.now() - ctx.startedAt,
        });
    });

    app.use("/api/*", async (c, next) => {
        if (c.req.method === "POST" && !c.req.path.startsWith("/api/callbacks/")) {
            const ct = c.req.header("content-type")?.trim() ?? "";
            const okJson = /^application\/json(?:\s*;|$)/iu.test(ct);
            const okAtt =
                c.req.path === "/api/attachments" && Boolean(ct) && !CORS_SAFELISTED_CT_RE.test(ct);
            if (!okJson && !okAtt) {
                return H.httpErr(
                    c,
                    415,
                    "unsupported_media_type",
                    c.req.path === "/api/attachments"
                        ? "Content-Type must be application/json or a binary media type."
                        : "Content-Type must be application/json.",
                );
            }
        }
        return await next();
    });

    app.on(["GET", "POST"], "/api/callbacks/:callbackId{.*}", async (c) => {
        const callbackId = (c.req.param("callbackId") ?? "").trim();
        if (!callbackId) return H.httpErr(c, 404, "callback.not_found", "Missing callbackId.");
        const bearer = /^Bearer\s+(.+)$/iu
            .exec(c.req.header("authorization")?.trim() ?? "")?.[1]
            ?.trim();
        const secret =
            c.req.header("x-harness-secret")?.trim() ||
            bearer ||
            c.req.query("secret")?.trim() ||
            undefined;
        let payload: C.JsonValue;
        if (c.req.method === "GET") {
            const q = Object.fromEntries(
                [...new URL(c.req.url).searchParams.entries()].filter(([k]) => k !== "secret"),
            );
            payload = Object.keys(q).length ? { query: q } : {};
        } else {
            const r = await H.readJsonOr400(c);
            if (!r.ok) return r.response;
            payload = r.body as C.JsonValue;
        }
        const out = orch.eventKernel.publishCallback(callbackId, payload, secret);
        return out.unauthorized
            ? H.httpErr(c, 401, "unauthorized", "Invalid or missing callback secret.")
            : H.jsonRes(c, {
                  ok: true,
                  callbackId: out.callbackId,
                  matchedTriggers: out.matchedTriggers,
                  matchedWaiters: out.matchedWaiters,
              });
    });

    app.post("/api/webhooks/:channelId{.*}", async (c) => {
        const channelId = c.req.param("channelId");
        if (!channelId) return H.httpErr(c, 404, "not_found", "Missing channelId.");
        const r = await H.readJsonOr400(c);
        if (!r.ok) return r.response;
        const headers: Record<string, string | undefined> = {};
        c.req.raw.headers.forEach((v, k) => (headers[k.toLowerCase()] = v));
        try {
            return H.jsonRes(c, {
                ok: true,
                result: await orch.channels.handleInboundWebhook(
                    channelId,
                    r.body as C.JsonValue,
                    headers,
                ),
            });
        } catch (err) {
            return H.jsonRes(c, { ok: false, ...H.errInfo(err) }, 403);
        }
    });

    app.use("/api/*", async (c, next) => {
        const url = new URL(c.req.url);
        const isAttGet = c.req.method === "GET" && c.req.path.startsWith("/api/attachments/");
        let attId: string | undefined;
        if (isAttGet) {
            try {
                attId = decodeURIComponent(c.req.path.slice("/api/attachments/".length));
            } catch (err) {
                if (err instanceof URIError)
                    return H.httpErr(c, 400, "invalid_request", "Malformed attachment identifier.");
                throw err;
            }
        }
        const attTok = c.req.query("att")?.trim();
        const authed = isAttGet
            ? Boolean(
                  attId &&
                  Att.SAFE_ATT_ID.test(attId) &&
                  (ctx.isAuthorized(c.req.raw, url) ||
                      (attTok && Att.verifyAttToken(ctx.gatewayToken, attId, attTok))),
              )
            : ctx.isAuthorized(c.req.raw, url);
        return authed ? await next() : H.httpErr(c, 401, "unauthorized", "Unauthorized");
    });

    app.get("/api/shell", async (c) => H.jsonRes(c, await orch.getShellSnapshot()));
    app.get("/api/bots", (c) =>
        H.jsonRes(c, {
            bots: orch.channels.listBotStatuses(),
            botAdapters: orch.channels.listAdapterDescriptors(),
        }),
    );
    app.get("/api/fs/dirs", (c) =>
        H.runApi(c, () =>
            orch.browseDirectory({
                includeHidden:
                    c.req.query("includeHidden") === "true" || c.req.query("includeHidden") === "1",
                ...compactObj({ instance: c.req.query("instance"), path: c.req.query("path") }),
            }),
        ),
    );
    app.route("/api/threads", createThreadRoutes(orch, ctx.terminals, ctx.dataDir));
    app.post("/api/attachments", (c) =>
        Att.handleAttachmentUpload(c, ctx.dataDir, ctx.gatewayToken),
    );
    app.get("/api/attachments/:id", (c) =>
        Att.handleAttachmentDownload(c, ctx.dataDir, c.req.param("id")),
    );
    app.get("/api/memories", (c) => {
        const sp = c.req.query("scope");
        const scope =
            sp === "global" || sp === "project" || sp === "thread"
                ? (sp as C.MemoryScope)
                : undefined;
        const lim = Number.parseInt(c.req.query("limit") ?? "", 10);
        return H.jsonRes(c, {
            memories: orch.store.searchMemories({
                includeInherited: true,
                ...compactObj({
                    scope,
                    projectId: c.req.query("projectId"),
                    threadId: c.req.query("threadId"),
                    query: c.req.query("q") || undefined,
                    limit: Number.isFinite(lim) ? Math.min(Math.max(1, lim), 200) : undefined,
                }),
            }),
        });
    });
    app.get("/api/prompts/preview", (c) => {
        const driverId = c.req.query("driverId")?.trim();
        if (!driverId)
            return H.httpErr(
                c,
                400,
                "invalid_request",
                "Missing required 'driverId' query parameter.",
            );
        return H.runApi(c, () =>
            orch.getPromptPreview(
                compactObj({
                    driverInstanceId: driverId,
                    projectId: c.req.query("projectId")?.trim() || undefined,
                }) as { driverInstanceId: string; projectId?: string },
            ),
        );
    });
    app.post("/api/admin/reload-web-dist", async (c) => {
        const parsed = await H.parseBody(
            c,
            reloadWebDistBodySchema,
            "invalid_request",
            "Request body must be a JSON object.",
        );
        if (!parsed.ok) return parsed.response;
        if (!ctx.reloadWebDist) {
            return H.httpErr(
                c,
                400,
                "web_dist_unavailable",
                "Static WebUI asset server is not enabled on this daemon.",
            );
        }
        try {
            const webDistDir = await ctx.reloadWebDist(parsed.data.webDistDir);
            return H.jsonRes(c, { ok: true, webDistDir });
        } catch (err) {
            if (err instanceof WebDistForbiddenError) {
                return H.httpErr(c, 403, err.code, err.message);
            }
            return H.httpErr(c, 400, "invalid_web_dist", H.errInfo(err).message);
        }
    });
    app.post("/api/admin/drain", async (c) => {
        const status = await orch.beginDrain();
        return H.jsonRes(c, { ok: true, ...status });
    });
    app.post("/api/commands", async (c) => {
        const parsed = await H.parseBody(
            c,
            commandBodySchema,
            "invalid_command",
            "Command body must be a JSON object with a string 'type'.",
        );
        return parsed.ok
            ? await H.runApi(c, async () => ({
                  ok: true,
                  result: await orch.handleCommand(parsed.data as unknown as C.HarnessCommand),
              }))
            : parsed.response;
    });
    app.all("/api/*", (c) => H.httpErr(c, 404, "not_found", `Unknown API route: ${c.req.path}`));

    if (ctx.staticAssets) {
        const assets = ctx.staticAssets;
        const knownBases = [
            ...(ctx.basePath ? [ctx.basePath.replace(/\/+$/u, "")] : []),
            "/web/extensions/harness",
        ];
        app.on(["GET", "HEAD"], "*", async (c) => {
            const fwdPrefix = H.sanitizePrefix(c.req.header("x-forwarded-prefix")?.trim());
            if (c.req.path === "/") {
                const url = new URL(c.req.url);
                const fwdUri =
                    c.req.header("x-forwarded-uri")?.trim() ||
                    c.req.header("x-original-url")?.trim();
                const redirectBase =
                    fwdPrefix &&
                    fwdUri &&
                    new URL(fwdUri, "http://localhost").pathname === fwdPrefix
                        ? fwdPrefix
                        : !fwdPrefix && knownBases.some((p) => p && url.pathname === p)
                          ? url.pathname
                          : undefined;
                if (redirectBase)
                    return new Response(null, {
                        status: 302,
                        headers: {
                            location: `${redirectBase}/${url.search}`,
                            "cache-control": "no-cache",
                        },
                    });
            }
            return (
                (await assets.serve(c.req.raw, c.req.path, c.req.method === "HEAD", fwdPrefix)) ??
                H.httpErr(c, 404, "not_found", `Not found: ${c.req.path}`)
            );
        });
    }
    app.notFound((c) => H.httpErr(c, 404, "not_found", `Not found: ${c.req.path}`));
    return app;
}
