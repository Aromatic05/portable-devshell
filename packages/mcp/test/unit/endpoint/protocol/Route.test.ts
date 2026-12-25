import assert from "node:assert/strict";
import test from "node:test";

import type { McpAuthConfig } from "../../../../src/oauth/Config.ts";
import type { McpOAuthProtectedResource } from "../../../../src/oauth/Route.ts";
import { McpEndpointBinding } from "../../../../src/protocol/Binding.ts";
import { McpProtocolRoute, type McpHostRouteEntry } from "../../../../src/protocol/Route.ts";
import type { McpHttpRoute } from "../../../../src/server/Api.ts";
import { createTestMcpEndpoint } from "../../../ContextRuntime.ts";

function makeEntry(
    name: string,
    path: string,
    auth: McpAuthConfig = { enabled: false, provider: "none" },
): McpHostRouteEntry {
    return {
        auth,
        binding: new McpEndpointBinding(createTestMcpEndpoint({ instanceName: name })),
        path,
    };
}

function recordingHttp() {
    const entries = new Map<symbol, string>();
    let failPath: string | undefined;
    const install = (path: string) => {
        if (path === failPath) throw new Error(`HTTP registration failed: ${path}`);
        const id = Symbol(path);
        entries.set(id, path);
        return () => {
            entries.delete(id);
        };
    };
    const http = {
        registerMiddleware: (path: string) => install(path),
        registerRawRoute: (_method: string, path: string) => install(path),
    } as unknown as McpHttpRoute;
    return {
        http,
        paths: () => [...entries.values()].sort(),
        reject: (path?: string) => {
            failPath = path;
        },
    };
}

test("Protocol replacement publishes and removes an entire instance route group", () => {
    const port = recordingHttp();
    const protocol = new McpProtocolRoute(port.http);
    const original = [makeEntry("demo", "/demo/mcp"), makeEntry("demo", "/demo/mcp/explicit")];
    protocol.register("demo", original);
    protocol.start();
    assert.deepEqual(port.paths(), ["/demo/mcp", "/demo/mcp/explicit"]);

    const replaced = [makeEntry("demo", "/demo/mcp"), makeEntry("demo", "/demo/mcp/agy-session")];
    port.reject("/demo/mcp/agy-session");
    assert.throws(() => protocol.register("demo", replaced), /HTTP registration failed/u);
    assert.deepEqual(protocol.list(), original);
    assert.deepEqual(port.paths(), ["/demo/mcp", "/demo/mcp/explicit"]);

    port.reject();
    protocol.register("demo", replaced);
    assert.deepEqual(protocol.list(), replaced);
    assert.deepEqual(port.paths(), ["/demo/mcp", "/demo/mcp/agy-session"]);

    assert.throws(
        () => protocol.register("other", [makeEntry("other", "/demo/mcp")]),
        /Duplicate MCP route/u,
    );
    assert.deepEqual(protocol.instanceNames(), ["demo"]);
    protocol.unregister("demo");
    assert.deepEqual(protocol.list(), []);
    assert.deepEqual(port.paths(), []);
});

test("Protocol startup rolls back every mounted route when a later mount fails", () => {
    const port = recordingHttp();
    const protocol = new McpProtocolRoute(port.http);
    protocol.register("first", [makeEntry("first", "/first")]);
    protocol.register("second", [makeEntry("second", "/second")]);
    port.reject("/second");
    assert.throws(() => protocol.start(), /HTTP registration failed/u);
    assert.deepEqual(port.paths(), []);
    assert.deepEqual(
        protocol.list().map((entry) => entry.path),
        ["/first", "/second"],
    );
    port.reject();
    protocol.start();
    assert.deepEqual(port.paths(), ["/first", "/second"]);
    protocol.stop();
    assert.deepEqual(port.paths(), []);
});

test("failed OAuth middleware or metadata registration releases the new Resource without dropping the old", () => {
    const port = recordingHttp();
    const resources = new Map<string, number>();
    const oauth = {
        registerResource(url: URL) {
            resources.set(url.href, (resources.get(url.href) ?? 0) + 1);
            return () => {
                const remaining = (resources.get(url.href) ?? 0) - 1;
                if (remaining > 0) resources.set(url.href, remaining);
                else resources.delete(url.href);
            };
        },
        protectedResourceMetadata() {
            return { authorization_servers: [] };
        },
        requestAuthHandler() {
            return (_req: unknown, _res: unknown, next: () => void) => next();
        },
    } as unknown as McpOAuthProtectedResource;
    const auth: McpAuthConfig = {
        enabled: true,
        provider: "oauth2",
        oauth2: { requiredScopes: ["mcp"], resourceName: "demo" },
    };
    const protocol = new McpProtocolRoute(port.http, {
        oauth,
        publicBaseUrl: "https://controller.example/old",
    });
    const original = makeEntry("demo", "/ok", auth);
    protocol.register("demo", [original]);
    protocol.start();
    assert.deepEqual([...resources.keys()], ["https://controller.example/old/ok"]);

    for (const failingPath of ["/.well-known/oauth-protected-resource/old/fail", "/old/fail"]) {
        port.reject(failingPath);
        assert.throws(
            () =>
                protocol.register("demo", [
                    makeEntry("demo", "/next", auth),
                    makeEntry("demo", "/fail", auth),
                ]),
            /HTTP registration failed/u,
        );
        assert.equal(protocol.list()[0]?.binding, original.binding);
        assert.deepEqual([...resources.keys()], ["https://controller.example/old/ok"]);
        assert.deepEqual(port.paths(), ["/.well-known/oauth-protected-resource/old/ok", "/old/ok"]);
    }
    protocol.stop();
    assert.deepEqual([...resources.keys()], []);
    assert.deepEqual(port.paths(), []);
});

test("Protocol registers and cleans up all trusted OAuth resource origins", () => {
    const port = recordingHttp();
    const resources = new Map<string, number>();
    const oauth = {
        registerResource(url: URL) {
            resources.set(url.href, (resources.get(url.href) ?? 0) + 1);
            return () => {
                const remaining = (resources.get(url.href) ?? 0) - 1;
                if (remaining > 0) resources.set(url.href, remaining);
                else resources.delete(url.href);
            };
        },
        protectedResourceMetadata(url: URL) {
            return { authorization_servers: ["https://dev.example.com"], resource: url.href };
        },
        requestAuthHandler() {
            return (_req: unknown, _res: unknown, next: () => void) => next();
        },
    } as unknown as McpOAuthProtectedResource;
    const auth: McpAuthConfig = {
        enabled: true,
        provider: "oauth2",
        oauth2: { requiredScopes: ["mcp"], resourceName: "demo" },
    };
    const protocol = new McpProtocolRoute(port.http, {
        additionalBaseUrls: ["https://alt.example.com"],
        localBindOrigins: ["http://127.0.0.1:17890", "http://localhost:17890"],
        oauth,
        publicBaseUrl: "https://dev.example.com",
        trustProxy: true,
    });
    protocol.register("demo", [makeEntry("demo", "/demo/mcp/agy-session", auth)]);
    protocol.start();
    assert.deepEqual(
        [...resources.keys()],
        [
            "https://dev.example.com/demo/mcp/agy-session",
            "https://alt.example.com/demo/mcp/agy-session",
            "http://127.0.0.1:17890/demo/mcp/agy-session",
            "http://localhost:17890/demo/mcp/agy-session",
        ],
    );

    protocol.stop();
    assert.deepEqual([...resources.keys()], []);
    assert.deepEqual(port.paths(), []);
});

test("Protocol route passes undefined body for GET and empty DELETE instead of coercing to {}", async () => {
    const received: Array<{ body: unknown; method: string | undefined }> = [];
    let handler: ((req: unknown, res: unknown, next: () => void) => void) | undefined;
    const http = {
        registerMiddleware: (
            _path: string,
            fn: (req: unknown, res: unknown, next: () => void) => void,
        ) => {
            handler = fn;
            return () => undefined;
        },
        registerRawRoute: () => () => undefined,
    } as unknown as McpHttpRoute;
    const protocol = new McpProtocolRoute(http);
    const binding = {
        instanceName: "demo",
        handleRequest: async (req: { method?: string }, res: { end(): void }, body?: unknown) => {
            received.push({ body, method: req.method });
            res.end();
        },
    } as unknown as McpEndpointBinding;
    protocol.register("demo", [{ binding, path: "/demo/mcp" }]);
    protocol.start();
    assert.ok(handler);

    for (const method of ["GET", "DELETE"] as const) {
        await new Promise<void>((resolve) => {
            const req = {
                headers: {},
                method,
                url: "/demo/mcp",
                async *[Symbol.asyncIterator]() {},
            };
            const res = {
                destroyed: false,
                headersSent: false,
                statusCode: 200,
                writableFinished: false,
                end() {
                    this.writableFinished = true;
                    resolve();
                },
                off() {
                    return this;
                },
                once() {
                    return this;
                },
            };
            handler!(req, res, () => resolve());
        });
    }
    assert.deepEqual(received, [
        { body: undefined, method: "GET" },
        { body: undefined, method: "DELETE" },
    ]);
    protocol.stop();
});
