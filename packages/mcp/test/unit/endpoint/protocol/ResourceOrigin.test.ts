import assert from "node:assert/strict";
import type { IncomingMessage } from "node:http";
import test from "node:test";

import {
    buildLocalBindOrigins,
    resolveResourceOriginCandidates,
    selectResourceUrlForRequest,
} from "../../../../src/protocol/ResourceOrigin.ts";

function fakeRequest(options: {
    encrypted?: boolean;
    headers?: IncomingMessage["headers"];
    remoteAddress?: string;
}): IncomingMessage {
    return {
        headers: options.headers ?? {},
        socket: {
            ...(options.encrypted === undefined ? {} : { encrypted: options.encrypted }),
            ...(options.remoteAddress === undefined
                ? {}
                : { remoteAddress: options.remoteAddress }),
        },
    } as unknown as IncomingMessage;
}

test("buildLocalBindOrigins returns bound HTTP origins only for explicit non-zero ports", () => {
    assert.deepEqual(buildLocalBindOrigins("127.0.0.1", 0), []);
    assert.deepEqual(buildLocalBindOrigins("127.0.0.1", 17890), [
        "http://127.0.0.1:17890",
        "http://localhost:17890",
    ]);
    assert.deepEqual(buildLocalBindOrigins("localhost", 17890), [
        "http://localhost:17890",
        "http://127.0.0.1:17890",
    ]);
    assert.deepEqual(buildLocalBindOrigins("::1", 17890), [
        "http://[::1]:17890",
        "http://localhost:17890",
    ]);
    assert.deepEqual(buildLocalBindOrigins("0.0.0.0", 17890), [
        "http://127.0.0.1:17890",
        "http://localhost:17890",
    ]);
    assert.deepEqual(buildLocalBindOrigins("::", 17890), [
        "http://127.0.0.1:17890",
        "http://[::1]:17890",
        "http://localhost:17890",
    ]);
    assert.deepEqual(buildLocalBindOrigins("10.50.250.105", 17890), [
        "http://10.50.250.105:17890",
    ]);
});

test("resolveResourceOriginCandidates preserves public path prefix and deduplicates origins", () => {
    const candidates = resolveResourceOriginCandidates({
        additionalBaseUrls: [
            "https://dev.example.com",
            "https://alt.example.com",
            "http://10.50.250.105:17890",
        ],
        localBindOrigins: [
            "http://127.0.0.1:17890",
            "http://localhost:17890",
        ],
        path: "/demo/mcp/agy-session",
        publicBaseUrl: "https://dev.example.com/prefix",
    });

    assert.deepEqual(
        candidates.map((entry) => ({
            href: entry.url.href,
            loopbackOnly: entry.loopbackOnly,
        })),
        [
            {
                href: "https://dev.example.com/prefix/demo/mcp/agy-session",
                loopbackOnly: false,
            },
            {
                href: "https://alt.example.com/prefix/demo/mcp/agy-session",
                loopbackOnly: false,
            },
            {
                href: "http://10.50.250.105:17890/prefix/demo/mcp/agy-session",
                loopbackOnly: false,
            },
            {
                href: "http://127.0.0.1:17890/prefix/demo/mcp/agy-session",
                loopbackOnly: true,
            },
            {
                href: "http://localhost:17890/prefix/demo/mcp/agy-session",
                loopbackOnly: true,
            },
        ],
    );
});

test("selectResourceUrlForRequest matches trusted local/public origins and rejects spoofed or proxied loopback", () => {
    const candidates = resolveResourceOriginCandidates({
        additionalBaseUrls: ["https://alt.example.com"],
        localBindOrigins: ["http://127.0.0.1:17890", "http://localhost:17890"],
        path: "/demo/mcp/agy-session",
        publicBaseUrl: "https://dev.example.com",
    });

    assert.equal(
        selectResourceUrlForRequest(
            fakeRequest({
                headers: { host: "127.0.0.1:17890" },
                remoteAddress: "127.0.0.1",
            }),
            candidates,
            true,
        ).href,
        "http://127.0.0.1:17890/demo/mcp/agy-session",
    );

    assert.equal(
        selectResourceUrlForRequest(
            fakeRequest({
                headers: { host: "localhost:17890" },
                remoteAddress: "::ffff:127.0.0.1",
            }),
            candidates,
            true,
        ).href,
        "http://localhost:17890/demo/mcp/agy-session",
    );

    assert.equal(
        selectResourceUrlForRequest(
            fakeRequest({
                headers: {
                    host: "dev.example.com",
                    "x-forwarded-for": "203.0.113.10",
                    "x-forwarded-proto": "https",
                },
                remoteAddress: "127.0.0.1",
            }),
            candidates,
            true,
        ).href,
        "https://dev.example.com/demo/mcp/agy-session",
    );

    assert.equal(
        selectResourceUrlForRequest(
            fakeRequest({
                headers: {
                    forwarded: 'for=203.0.113.10;proto=https;host="alt.example.com"',
                    host: "127.0.0.1:17890",
                },
                remoteAddress: "127.0.0.1",
            }),
            candidates,
            true,
        ).href,
        "https://alt.example.com/demo/mcp/agy-session",
    );

    // Proxied request that forgot to rewrite Host must never bind to loopback alias
    assert.equal(
        selectResourceUrlForRequest(
            fakeRequest({
                headers: {
                    host: "127.0.0.1:17890",
                    "x-forwarded-for": "203.0.113.10",
                },
                remoteAddress: "127.0.0.1",
            }),
            candidates,
            true,
        ).href,
        "https://dev.example.com/demo/mcp/agy-session",
    );

    // Remote TCP peer spoofing Host: 127.0.0.1:17890 must fall back to canonical
    assert.equal(
        selectResourceUrlForRequest(
            fakeRequest({
                headers: { host: "127.0.0.1:17890" },
                remoteAddress: "203.0.113.10",
            }),
            candidates,
            false,
        ).href,
        "https://dev.example.com/demo/mcp/agy-session",
    );

    // Unknown Host must fall back to canonical
    assert.equal(
        selectResourceUrlForRequest(
            fakeRequest({
                headers: { host: "evil.example.test" },
                remoteAddress: "127.0.0.1",
            }),
            candidates,
            true,
        ).href,
        "https://dev.example.com/demo/mcp/agy-session",
    );
});
