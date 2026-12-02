import {
    createServer,
    type IncomingMessage,
    type Server as HttpServer,
    type ServerResponse,
} from "node:http";

import { toNodeHandler } from "@modelcontextprotocol/node";
import {
    createMcpHandler,
    InMemoryServerEventBus,
    type Server,
} from "@modelcontextprotocol/server";
import { StdioServerTransport } from "@modelcontextprotocol/server/stdio";

const MAX_BODY_BYTES = 16 * 1024 * 1024;

export interface ExplicitMcpShimServerFactory {
    createDownstreamServer(): Server;
}

export interface ExplicitMcpShimHandle {
    close(): Promise<void>;
}

export interface ExplicitMcpShimHttpHandle extends ExplicitMcpShimHandle {
    readonly host: string;
    readonly path: string;
    readonly port: number;
    readonly url: string;
}

export async function startExplicitMcpShimStdio(
    shim: ExplicitMcpShimServerFactory,
): Promise<ExplicitMcpShimHandle> {
    const server = shim.createDownstreamServer();
    const transport = new StdioServerTransport();
    await server.connect(transport);
    let closed = false;
    return {
        async close() {
            if (closed) return;
            closed = true;
            await server.close();
        },
    };
}

export async function startExplicitMcpShimHttp(
    shim: ExplicitMcpShimServerFactory,
    options: { host?: string; path?: string; port?: number } = {},
): Promise<ExplicitMcpShimHttpHandle> {
    const host = options.host ?? "127.0.0.1";
    const requestBaseOrigin = `http://${formatHostForUrl(host)}`;
    const requestedPort = options.port ?? 0;
    const path = normalizeRoutePath(options.path ?? "/mcp");
    let allowedHostnames = buildAllowedHostnames(host);
    const bus = new InMemoryServerEventBus();
    const nodeHandler = toNodeHandler(
        createMcpHandler(() => shim.createDownstreamServer(), {
            bus,
            keepAliveMs: 15_000,
            legacy: "stateless",
            responseMode: "auto",
        }),
    );

    const http = createServer((request, response) => {
        if (!isAllowedHostHeader(request.headers.host, allowedHostnames)) {
            response.writeHead(403, {
                "content-type": "application/json; charset=utf-8",
            });
            response.end(JSON.stringify({ error: "Forbidden host header" }));
            return;
        }
        if (!isAllowedOriginHeader(request.headers.origin, allowedHostnames)) {
            response.writeHead(403, {
                "content-type": "application/json; charset=utf-8",
            });
            response.end(JSON.stringify({ error: "Forbidden origin header" }));
            return;
        }
        let pathname: string;
        try {
            pathname = new URL(
                request.url ?? "/",
                requestBaseOrigin,
            ).pathname;
        } catch {
            response.writeHead(400, {
                "content-type": "application/json; charset=utf-8",
            });
            response.end(JSON.stringify({ error: "Invalid request URL" }));
            return;
        }
        if (pathname !== path) {
            response.writeHead(404, {
                "content-type": "application/json; charset=utf-8",
            });
            response.end(JSON.stringify({ error: "Not found" }));
            return;
        }
        void dispatchHttpRequest(nodeHandler, request, response).catch(
            (error: unknown) => {
                if (response.destroyed) return;
                if (response.headersSent) {
                    response.end();
                    return;
                }
                const status =
                    error instanceof HttpInputError ? error.statusCode : 500;
                response.writeHead(status, {
                    "content-type": "application/json; charset=utf-8",
                });
                response.end(
                    JSON.stringify({
                        error:
                            error instanceof Error
                                ? error.message
                                : String(error),
                    }),
                );
            },
        );
    });

    await listen(http, requestedPort, host);
    const address = http.address();
    if (address === null || typeof address === "string") {
        await closeHttpServer(http);
        throw new Error(
            "DevShell MCP shim HTTP server did not obtain a TCP port.",
        );
    }
    allowedHostnames = buildAllowedHostnames(host, address.address);
    const urlHost =
        address.family === "IPv6" ? `[${address.address}]` : address.address;
    let closed = false;
    return {
        host: address.address,
        path,
        port: address.port,
        url: `http://${urlHost}:${address.port}${path}`,
        async close() {
            if (closed) return;
            closed = true;
            await closeHttpServer(http);
        },
    };
}

export class HttpInputError extends Error {
    constructor(
        readonly statusCode: 400 | 413,
        message: string,
    ) {
        super(message);
    }
}

export async function readJsonBody(request: IncomingMessage): Promise<unknown> {
    const header = request.headers["content-length"];
    const encoded = Array.isArray(header) ? header[0] : header;
    if (
        encoded !== undefined &&
        /^\d+$/u.test(encoded) &&
        Number(encoded) > MAX_BODY_BYTES
    ) {
        request.resume();
        throw new HttpInputError(
            413,
            `Request body exceeds ${MAX_BODY_BYTES} bytes.`,
        );
    }
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const chunk of request) {
        const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        length += bytes.length;
        if (length > MAX_BODY_BYTES) {
            request.resume();
            throw new HttpInputError(
                413,
                `Request body exceeds ${MAX_BODY_BYTES} bytes.`,
            );
        }
        chunks.push(bytes);
    }
    if (chunks.length === 0) return {};
    try {
        return JSON.parse(Buffer.concat(chunks, length).toString("utf8"));
    } catch {
        throw new HttpInputError(400, "Request body must contain valid JSON.");
    }
}

function normalizeRoutePath(path: string): string {
    if (!path.startsWith("/") || path.startsWith("//")) {
        throw new TypeError(`Invalid MCP HTTP route path: ${path}`);
    }
    return path;
}

async function dispatchHttpRequest(
    nodeHandler: ReturnType<typeof toNodeHandler>,
    request: IncomingMessage,
    response: ServerResponse,
): Promise<void> {
    const method = (request.method ?? "GET").toUpperCase();
    if (method === "POST") {
        const body = await readJsonBody(request);
        await nodeHandler(request, response, body);
        return;
    }
    await nodeHandler(request, response);
}

async function listen(
    server: HttpServer,
    port: number,
    host: string,
): Promise<void> {
    await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => {
            server.off("listening", onListening);
            reject(error);
        };
        const onListening = () => {
            server.off("error", onError);
            resolve();
        };
        server.once("error", onError);
        server.once("listening", onListening);
        server.listen(port, host);
    });
}

async function closeHttpServer(server: HttpServer): Promise<void> {
    if (!server.listening) return;
    await new Promise<void>((resolve, reject) => {
        server.close((error) =>
            error === undefined ? resolve() : reject(error),
        );
    });
}

function formatHostForUrl(host: string): string {
    const trimmed = host.trim();
    if (trimmed.includes(":") && !trimmed.startsWith("[")) {
        return `[${trimmed}]`;
    }
    return trimmed;
}

function stripBrackets(hostname: string): string {
    const normalized = hostname.trim().toLowerCase();
    return normalized.startsWith("[") && normalized.endsWith("]")
        ? normalized.slice(1, -1)
        : normalized;
}

function isLoopbackHost(hostname: string): boolean {
    const normalized = stripBrackets(hostname);
    return (
        normalized === "127.0.0.1" ||
        normalized === "::1" ||
        normalized === "localhost"
    );
}

function buildAllowedHostnames(
    configuredHost: string,
    boundAddress?: string,
): ReadonlySet<string> | undefined {
    const normalizedConfigured = stripBrackets(configuredHost);
    const normalizedBound =
        boundAddress === undefined ? undefined : stripBrackets(boundAddress);
    // Wildcard binds allow any Host header; loopback/explicit binds restrict strictly.
    if (
        normalizedConfigured === "0.0.0.0" ||
        normalizedConfigured === "::" ||
        normalizedBound === "0.0.0.0" ||
        normalizedBound === "::"
    ) {
        return undefined;
    }
    const allowed = new Set<string>();
    for (const candidate of [normalizedConfigured, normalizedBound]) {
        if (candidate === undefined || candidate.length === 0) continue;
        allowed.add(candidate);
        if (isLoopbackHost(candidate)) {
            allowed.add("127.0.0.1");
            allowed.add("::1");
            allowed.add("localhost");
        }
    }
    return allowed;
}

function isAllowedHostHeader(
    rawHost: string | undefined,
    allowedHostnames: ReadonlySet<string> | undefined,
): boolean {
    if (allowedHostnames === undefined) return true;
    if (typeof rawHost !== "string" || rawHost.trim().length === 0) return false;
    try {
        const parsed = new URL(`http://${rawHost.trim()}`);
        return allowedHostnames.has(stripBrackets(parsed.hostname));
    } catch {
        return false;
    }
}

function isAllowedOriginHeader(
    rawOrigin: string | string[] | undefined,
    allowedHostnames: ReadonlySet<string> | undefined,
): boolean {
    const origin = Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin;
    if (origin === undefined || origin.trim().length === 0) return true;
    if (allowedHostnames === undefined) return true;
    try {
        const parsed = new URL(origin.trim());
        if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
            return false;
        }
        return allowedHostnames.has(stripBrackets(parsed.hostname));
    } catch {
        return false;
    }
}
