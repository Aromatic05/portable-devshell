import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { access, mkdir, mkdtemp, readFile, rm, utimes } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, it } from "node:test";

import { WebFetchCache } from "../runtime/Cache.mjs";
import {
    normalizeFetchTargets,
    runCachedFetch,
    runFetch,
    runStageRenderedHtml,
} from "../runtime/Fetch.mjs";
import { decodeBytes, parseHtmlToMarkdown, parsePdfToMarkdown } from "../runtime/Parse.mjs";
import { parseRepoSlug, runRepo } from "../runtime/Repo.mjs";
import {
    parseBingRssXml,
    parseDuckDuckGoHtml,
    parseExaMcpPayload,
    runSearch,
    SearchCircuitBreaker,
} from "../runtime/Search.mjs";
import { assertSafeUrl, isPrivateOrReservedIp, safeFetch } from "../runtime/Ssrf.mjs";
import { WebSession } from "../dist/Session.js";

const tempDirs = [];
afterEach(async () => {
    while (tempDirs.length > 0) {
        await rm(tempDirs.pop(), { force: true, recursive: true }).catch(() => undefined);
    }
});

const mkWorkDir = async (prefix) => {
    const dir = await mkdtemp(join(tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
};

const publicLookup = () => async () => [{ address: "93.184.216.34", family: 4 }];
const jsonRes = (body, status = 200) =>
    new Response(JSON.stringify(body), { headers: { "content-type": "application/json" }, status });

function buildMinimalPdf(text) {
    const stream = `BT /F1 14 Tf 50 720 Td (${text.replace(/[()\\]/g, "\\$&")}) Tj ET`;
    const objects = [
        "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
        "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
        "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj",
        `4 0 obj << /Length ${Buffer.byteLength(stream, "ascii")} >> stream\n${stream}\nendstream endobj`,
        "5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj",
    ];
    let pdf = "%PDF-1.4\n";
    const offsets = objects.map((obj) => {
        const off = Buffer.byteLength(pdf, "ascii");
        pdf += `${obj}\n`;
        return off;
    });
    const xref = Buffer.byteLength(pdf, "ascii");
    pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    for (const off of offsets) pdf += `${String(off).padStart(10, "0")} 00000 n \n`;
    pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return new Uint8Array(Buffer.from(pdf, "ascii"));
}

describe("SSRF guard and safeFetch", () => {
    it("blocks private IPs, IPv4-mapped IPv6, metadata hostnames, and non-HTTP schemes", async () => {
        for (const ip of [
            "127.0.0.1",
            "10.1.2.3",
            "172.16.0.1",
            "192.168.1.5",
            "169.254.169.254",
            "::1",
            "::127.0.0.1",
            "fe80::1",
            "fec0::1",
            "fc00::1",
            "100::1",
            "2001::1",
            "2001:db8::1",
            "2002:7f00:1::1",
            "64:ff9b::127.0.0.1",
            "64:ff9b:1::1",
            "::ffff:127.0.0.1",
            "::ffff:7f00:1",
            "::ffff:0:127.0.0.1",
        ]) {
            assert.equal(isPrivateOrReservedIp(ip), true, `expected ${ip} blocked`);
        }
        assert.equal(isPrivateOrReservedIp("93.184.216.34"), false);
        assert.equal(isPrivateOrReservedIp("2606:2800:220:1:248:1893:25c8:1946"), false);

        for (const [url, re, opts] of [
            ["file:///etc/passwd", /non-HTTP\(S\)/u],
            ["https://user:pass@example.com/", /credentials/u],
            ["http://metadata.google.internal/", /metadata/u],
            ["http://metadata.google.internal./", /metadata/u],
            ["http://169.254.169.254/latest/meta-data/", /private or reserved/u],
            ["http://localhost:8080/", /localhost/u],
            ["http://localhost.:8080/", /localhost/u],
            ["http://sub.localhost./", /localhost/u],
            [
                "https://rebind.example/",
                /private or reserved IP 10\.0\.0\.4/u,
                { lookup: async () => [{ address: "10.0.0.4", family: 4 }] },
            ],
        ]) {
            await assert.rejects(() => assertSafeUrl(url, opts), re);
        }

        const allowed = await assertSafeUrl("http://127.0.0.1:8080/ok", {
            allowPrivateHosts: ["127.0.0.1"],
        });
        assert.equal(allowed.url.hostname, "127.0.0.1");
        const allowedV6 = await assertSafeUrl("http://localhost.:8080/ok", {
            allowPrivateHosts: ["localhost"],
            lookup: async () => [{ address: "::1", family: 6 }],
        });
        assert.deepEqual(allowedV6.resolvedIps, ["::1"]);
    });

    it("re-checks SSRF on redirects and enforces byte budget", async () => {
        await assert.rejects(
            () =>
                safeFetch("https://public.example/start", {
                    fetch: async () =>
                        new Response("", {
                            headers: { location: "http://169.254.169.254/latest/meta-data/" },
                            status: 302,
                        }),
                    lookup: publicLookup(),
                }),
            /private or reserved IP/u,
        );
        await assert.rejects(
            () =>
                safeFetch("https://public.example/huge", {
                    fetch: async () => new Response("x".repeat(500), { status: 200 }),
                    lookup: publicLookup(),
                    maxBytes: 100,
                }),
            /byte budget/u,
        );
    });

    it("strips sensitive headers on cross-origin redirects and pins DNS for real HTTP requests", async () => {
        const seen = [];
        const res = await safeFetch("https://origin-a.example/start", {
            fetch: async (url, init) => {
                seen.push({ headers: init?.headers ?? {}, url });
                return url.includes("origin-a")
                    ? new Response("", {
                          headers: { location: "https://origin-b.example/final" },
                          status: 302,
                      })
                    : new Response("ok", { status: 200 });
            },
            headers: {
                authorization: "Bearer secret-token",
                cookie: "sid=secret",
                "proxy-authorization": "Basic abc",
                "x-api-key": "exa-secret",
                "x-custom": "keep-me",
                "x-subscription-token": "brave-secret",
            },
            lookup: publicLookup(),
        });
        assert.deepEqual(
            [res.status, seen.length, seen[0].headers.authorization],
            [200, 2, "Bearer secret-token"],
        );
        for (const h of [
            "authorization",
            "cookie",
            "proxy-authorization",
            "x-api-key",
            "x-subscription-token",
        ]) {
            assert.equal(seen[1].headers[h], undefined);
        }
        assert.equal(seen[1].headers["x-custom"], "keep-me");

        const server = createServer((req, res) => {
            res.writeHead(200, { "content-type": "text/plain" });
            res.end(`host=${req.headers.host};cl=${req.headers["content-length"] ?? ""}`);
        });
        await new Promise((r) => server.listen(0, "127.0.0.1", r));
        const port = server.address().port;
        try {
            let lookupCalls = 0;
            const pinned = await safeFetch(`http://pinned-test.invalid:${port}/hello`, {
                allowPrivateHosts: ["pinned-test.invalid"],
                body: '{"ok":true}',
                lookup: async () => {
                    lookupCalls += 1;
                    return [{ address: "127.0.0.1", family: 4 }];
                },
                method: "POST",
            });
            assert.deepEqual(
                [pinned.status, lookupCalls, new TextDecoder().decode(pinned.bytes)],
                [200, 1, `host=pinned-test.invalid:${port};cl=11`],
            );
        } finally {
            await new Promise((r) => server.close(() => r()));
        }
    });

    it("passes EXA_API_KEY via x-api-key header instead of URL query string", async () => {
        const workDir = await mkWorkDir("devshell-web-exa-");
        const exaSecret = "EXA_SECRET_HEADER_ONLY_123";
        let capturedUrl = "",
            capturedHeaders = {};
        const result = await runSearch(
            workDir,
            { backend: "exa", query: "hello", secrets: { EXA_API_KEY: exaSecret } },
            {
                fetch: async (url, init) => {
                    capturedUrl = url;
                    capturedHeaders = init?.headers ?? {};
                    return jsonRes({
                        id: 1,
                        jsonrpc: "2.0",
                        result: {
                            content: [
                                {
                                    text: "Title: Example\nURL: https://example.com/a\nText: Hello",
                                    type: "text",
                                },
                            ],
                        },
                    });
                },
                lookup: publicLookup(),
            },
        );
        assert.deepEqual(
            [
                result.results.length,
                capturedUrl.includes(exaSecret),
                capturedUrl.includes("exaApiKey"),
                capturedHeaders["x-api-key"],
            ],
            [1, false, false, exaSecret],
        );
    });
});

describe("HTML, PDF, and arXiv parsing + directory artifact staging", () => {
    it("extracts readable Markdown, heading outline, and detects JS-heavy SPA shells", () => {
        const parsed = parseHtmlToMarkdown(
            `<!doctype html><html><head><title>Landlock Guide</title></head><body><article><h1>Landlock Sandbox</h1><p>Landlock enables unprivileged sandboxing on Linux kernels with deterministic path rules.</p><h2>Path Rules</h2><p>Read-only roots restrict write operations safely.</p></article></body></html>`,
            "https://docs.example/landlock",
        );
        assert.deepEqual([parsed.title, parsed.needsBrowser], ["Landlock Guide", false]);
        assert.match(parsed.markdown, /Landlock enables unprivileged sandboxing/u);
        assert.ok(parsed.outline.some((h) => h.text === "Path Rules"));

        const spa = parseHtmlToMarkdown(
            `<!doctype html><html><head><title>App</title></head><body><div id="root"></div><noscript>Please enable JavaScript to run this app.</noscript><script src="/a.js"></script><script src="/b.js"></script></body></html>`,
            "https://spa.example/",
        );
        assert.equal(spa.needsBrowser, true);
        assert.ok(typeof spa.needsBrowserReason === "string" && spa.needsBrowserReason.length > 0);
    });

    it("extracts page-indexed Markdown from a real PDF and preserves original bytes in source/", async () => {
        const workDir = await mkWorkDir("devshell-web-pdf-");
        const pdfBytes = buildMinimalPdf("Hello Portable DevShell PDF");
        const direct = await parsePdfToMarkdown(pdfBytes, "https://papers.example/demo.pdf");
        assert.equal(direct.pageCount, 1);
        assert.match(direct.markdown, /## Page 1[\s\S]*Hello Portable DevShell PDF/u);

        const staged = await runFetch(
            workDir,
            new WebFetchCache(workDir),
            { url: "https://papers.example/demo.pdf" },
            {
                fetch: async () =>
                    new Response(pdfBytes, {
                        headers: { "content-type": "application/pdf" },
                        status: 200,
                    }),
                lookup: publicLookup(),
            },
        );
        assert.deepEqual(
            [
                staged.meta.parser,
                staged.meta.pageCount,
                staged.files.includes("source/original.pdf"),
            ],
            ["pdfjs-dist", 1, true],
        );
        assert.deepEqual(
            new Uint8Array(await readFile(join(staged.stagingPath, "source/original.pdf"))),
            pdfBytes,
        );
        assert.match(
            await readFile(join(staged.stagingPath, "index.md"), "utf8"),
            /source\/original\.pdf/u,
        );
    });

    it("normalizes arXiv URLs and uses URL cache cleanly", async () => {
        assert.deepEqual(normalizeFetchTargets("https://arxiv.org/abs/2301.00001"), [
            "https://arxiv.org/html/2301.00001",
            "https://arxiv.org/pdf/2301.00001.pdf",
            "https://arxiv.org/abs/2301.00001",
        ]);
        assert.deepEqual(normalizeFetchTargets("https://arxiv.org/abs/2301.00001", "pdf"), [
            "https://arxiv.org/pdf/2301.00001.pdf",
        ]);
        const workDir = await mkWorkDir("devshell-web-cache-");
        const cache = new WebFetchCache(workDir);
        let calls = 0;
        const fakeFetch = async (url) => {
            calls += 1;
            return url.includes("/html/")
                ? new Response("Not Found", { status: 404 })
                : new Response(buildMinimalPdf("Arxiv Fallback PDF"), {
                      headers: { "content-type": "application/pdf" },
                      status: 200,
                  });
        };
        const first = await runFetch(
            workDir,
            cache,
            { url: "https://arxiv.org/abs/2301.00001" },
            { fetch: fakeFetch, lookup: publicLookup() },
        );
        assert.deepEqual(
            [first.meta.cached, first.meta.finalUrl, calls],
            [false, "https://arxiv.org/pdf/2301.00001.pdf", 2],
        );
        const second = await runFetch(
            workDir,
            cache,
            { url: "https://arxiv.org/abs/2301.00001" },
            { fetch: fakeFetch, lookup: publicLookup() },
        );
        assert.deepEqual([second.meta.cached, calls], [true, 2]);
    });

    it("hits fetch:browser cache cleanly, writes cache atomically under concurrency, respects charset, and caps PDF pages", async () => {
        const workDir = await mkWorkDir("devshell-web-regressions-");
        const cache = new WebFetchCache(workDir);
        const url = "https://spa.example/app";

        await runStageRenderedHtml(workDir, cache, {
            finalUrl: url,
            html: "<html><head><title>Hydrated</title></head><body><article><h1>Hydrated</h1><p>Browser rendered body content for cache verification.</p></article></body></html>",
            status: 200,
            url,
        });

        let fetchCalls = 0;
        const fakeFetch = async () => {
            fetchCalls += 1;
            return new Response("<html><body><p>Static HTTP body</p></body></html>", {
                headers: { "content-type": "text/html; charset=utf-8" },
                status: 200,
            });
        };
        const autoHit = await runFetch(
            workDir,
            cache,
            { render: "auto", url },
            { fetch: fakeFetch, lookup: publicLookup() },
        );
        assert.deepEqual(
            [autoHit.meta.cached, autoHit.meta.renderedByBrowser, fetchCalls],
            [true, true, 0],
        );

        const browserHit = await runCachedFetch(workDir, cache, { url, variant: "fetch:browser" });
        assert.equal(browserHit?.meta.cached, true);
        assert.equal(browserHit?.meta.renderedByBrowser, true);

        const httpBypass = await runFetch(
            workDir,
            cache,
            { render: "http", url },
            { fetch: fakeFetch, lookup: publicLookup() },
        );
        assert.deepEqual([httpBypass.meta.renderedByBrowser, fetchCalls], [false, 1]);

        await Promise.all(
            Array.from({ length: 8 }, (_, i) =>
                cache.set("https://concurrent.example/", "fetch:auto", {
                    markdown: `content-${i}`,
                    meta: {
                        finalUrl: "https://concurrent.example/",
                        status: 200,
                        title: `T${i}`,
                        url: "https://concurrent.example/",
                    },
                    sourceBytes: Buffer.from(`raw-${i}`),
                    sourceFilename: "original.html",
                }),
            ),
        );
        const finalCached = await cache.get("https://concurrent.example/", "fetch:auto");
        assert.ok(finalCached !== undefined);
        assert.match(finalCached.markdown, /^content-\d$/u);

        const staleTemp = join(cache.cacheDir, ".tmp-orphaned-1");
        await mkdir(staleTemp, { recursive: true });
        const staleDate = new Date(Date.now() - 120_000);
        await utimes(staleTemp, staleDate, staleDate);
        await cache.set("https://reap.example/", "fetch:auto", {
            markdown: "fresh",
            meta: {
                finalUrl: "https://reap.example/",
                status: 200,
                title: "R",
                url: "https://reap.example/",
            },
            sourceBytes: Buffer.from("raw"),
            sourceFilename: "original.html",
        });
        await assert.rejects(access(staleTemp));

        const latin1Bytes = new Uint8Array([0x63, 0x61, 0x66, 0xe9]); // "café" in ISO-8859-1
        assert.equal(decodeBytes(latin1Bytes, "text/html; charset=iso-8859-1"), "café");
        assert.equal(
            decodeBytes(new TextEncoder().encode("utf8-ok"), "text/plain; charset=invalid-charset"),
            "utf8-ok",
        );

        const stream = "BT /F1 14 Tf 50 720 Td (Page text) Tj ET";
        const objs = [
            "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
            "2 0 obj << /Type /Pages /Kids [3 0 R 4 0 R 5 0 R] /Count 3 >> endobj",
            "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 6 0 R /Resources << /Font << /F1 7 0 R >> >> >> endobj",
            "4 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 6 0 R /Resources << /Font << /F1 7 0 R >> >> >> endobj",
            "5 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 6 0 R /Resources << /Font << /F1 7 0 R >> >> >> endobj",
            `6 0 obj << /Length ${Buffer.byteLength(stream, "ascii")} >> stream\n${stream}\nendstream endobj`,
            "7 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj",
        ];
        let pdf = "%PDF-1.4\n";
        const offsets = objs.map((o) => {
            const off = Buffer.byteLength(pdf, "ascii");
            pdf += `${o}\n`;
            return off;
        });
        const xref = Buffer.byteLength(pdf, "ascii");
        pdf += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n`;
        for (const off of offsets) pdf += `${String(off).padStart(10, "0")} 00000 n \n`;
        pdf += `trailer << /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
        const capped = await parsePdfToMarkdown(
            new Uint8Array(Buffer.from(pdf, "ascii")),
            "https://papers.example/three.pdf",
            { maxPages: 2 },
        );
        assert.equal(capped.pageCount, 3);
        assert.match(capped.markdown, /## Page 2/u);
        assert.doesNotMatch(capped.markdown, /## Page 3/u);
        assert.match(capped.markdown, /truncated after 2 of 3 pages/u);
    });
});

describe("Deterministic search fallback chain, circuit breaker, and repo research", () => {
    it("parses Exa MCP SSE, DuckDuckGo HTML, and Bing RSS payloads", () => {
        const exa = parseExaMcpPayload(
            `event: message\ndata: ${JSON.stringify({
                id: 1,
                jsonrpc: "2.0",
                result: {
                    content: [
                        {
                            text: "Title: Landlock Docs\nURL: https://docs.kernel.org/userspace-api/landlock.html\nText: Linux Landlock LSM documentation.",
                            type: "text",
                        },
                    ],
                },
            })}\n`,
        );
        const ddg = parseDuckDuckGoHtml(
            `<div class="result"><a class="result__a" href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fpage">Example Page</a><a class="result__snippet">Snippet text</a></div>`,
        );
        const bing = parseBingRssXml(
            `<rss><channel><item><title>Bing Result</title><link>https://bing-hit.example/a</link><description>Hello &amp; welcome</description></item></channel></rss>`,
        );
        assert.deepEqual(
            [exa.length, exa[0].url, ddg.length, ddg[0].url, bing.length, bing[0].snippet],
            [
                1,
                "https://docs.kernel.org/userspace-api/landlock.html",
                1,
                "https://example.org/page",
                1,
                "Hello & welcome",
            ],
        );
    });

    it("falls back through Brave -> Exa (429 circuit breaker) -> DDGS and never writes secrets to disk", async () => {
        const workDir = await mkWorkDir("devshell-web-search-");
        const breaker = new SearchCircuitBreaker();
        const secretToken = "SUPER_SECRET_BRAVE_KEY_999";
        const seenUrls = [];
        const fakeFetch = async (url, init) => {
            seenUrls.push(url);
            if (url.startsWith("https://api.search.brave.com/")) {
                assert.equal(init?.headers?.["x-subscription-token"], secretToken);
                return new Response("Forbidden", { status: 503 });
            }
            if (url.startsWith("https://mcp.exa.ai/"))
                return new Response("Too Many Requests", { status: 429 });
            if (url.startsWith("https://html.duckduckgo.com/")) {
                return new Response(
                    `<div class="result"><a class="result__a" href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fdocs.example%2Fguide">Guide</a><a class="result__snippet">Clean guide</a></div>`,
                    { headers: { "content-type": "text/html" }, status: 200 },
                );
            }
            return new Response("", { status: 404 });
        };

        const first = await runSearch(
            workDir,
            { query: "landlock", secrets: { BRAVE_API_KEY: secretToken } },
            { breaker, fetch: fakeFetch, lookup: publicLookup() },
        );
        assert.deepEqual(
            [first.meta.backend, first.results.length, breaker.isOpen("exa")],
            ["ddgs", 1, true],
        );
        for (const f of ["meta.json", "index.md"]) {
            assert.equal(
                (await readFile(join(first.stagingPath, f), "utf8")).includes(secretToken),
                false,
            );
        }

        seenUrls.length = 0;
        const second = await runSearch(
            workDir,
            { query: "landlock 2" },
            { breaker, fetch: fakeFetch, lookup: publicLookup() },
        );
        assert.deepEqual(
            [second.meta.backend, seenUrls.some((u) => u.includes("mcp.exa.ai"))],
            ["ddgs", false],
        );
    });

    it("researches repositories via DeepWiki and falls back to GitHub API with optional GITHUB_TOKEN", async () => {
        assert.equal(
            parseRepoSlug("https://github.com/Aromatic05/portable-devshell.git"),
            "Aromatic05/portable-devshell",
        );
        const workDir = await mkWorkDir("devshell-web-repo-");
        const ghToken = "ghp_test_token_123";
        const fakeFetch = async (url, init) => {
            if (url.startsWith("https://mcp.deepwiki.com/"))
                return new Response("Unavailable", { status: 503 });
            if (url === "https://api.github.com/repos/acme/demo") {
                assert.equal(init?.headers?.authorization, `Bearer ${ghToken}`);
                return jsonRes({
                    default_branch: "main",
                    description: "Demo repository",
                    full_name: "acme/demo",
                    html_url: "https://github.com/acme/demo",
                    language: "TypeScript",
                    stargazers_count: 42,
                });
            }
            if (url === "https://api.github.com/repos/acme/demo/contents") {
                return jsonRes([
                    { name: "README.md", type: "file" },
                    { name: "src", type: "dir" },
                ]);
            }
            if (url === "https://api.github.com/repos/acme/demo/readme") {
                return jsonRes({
                    content: Buffer.from("# Demo\n\nHello from README.").toString("base64"),
                    html_url: "https://github.com/acme/demo/blob/main/README.md",
                });
            }
            return jsonRes({});
        };

        const inline = await runRepo(
            workDir,
            { mode: "structure", repo: "acme/demo", secrets: { GITHUB_TOKEN: ghToken } },
            { fetch: fakeFetch, lookup: publicLookup() },
        );
        assert.deepEqual([inline.backend, inline.overflowed], ["github", false]);
        assert.match(inline.answer ?? "", /Hello from README/u);

        const asArtifact = await runRepo(
            workDir,
            {
                asArtifact: true,
                mode: "structure",
                repo: "acme/demo",
                secrets: { GITHUB_TOKEN: ghToken },
            },
            { fetch: fakeFetch, lookup: publicLookup() },
        );
        assert.equal(asArtifact.overflowed, true);
        assert.match(
            await readFile(join(asArtifact.stagingPath, "content.md"), "utf8"),
            /Demo repository/u,
        );
    });
});

describe("Real Worker Node helper subprocess over framed stdio", () => {
    it("probes and fetches a local allowlisted HTTP page into a real staging directory", async () => {
        const workDir = await mkWorkDir("devshell-web-proc-");
        const server = createServer((_req, res) => {
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            res.end(
                "<html><head><title>Local Fixture</title></head><body><article><h1>Fixture Heading</h1><p>This is a real end-to-end helper fetch test.</p></article></body></html>",
            );
        });
        await new Promise((r) => server.listen(0, "127.0.0.1", r));
        const port = server.address().port;
        const child = spawn(
            process.execPath,
            [fileURLToPath(new URL("../runtime/helper.mjs", import.meta.url)), workDir],
            {
                stdio: ["pipe", "pipe", "pipe"],
            },
        );
        const chunks = [],
            waiters = [];
        const push = (c) => (waiters.length ? waiters.shift()(c) : chunks.push(c));
        child.stdout.on("data", (buf) => push(new Uint8Array(buf)));
        child.stdout.on("end", () => push(undefined));
        const session = new WebSession(
            {
                close: async () => child.kill(),
                finish: async () => child.stdin.end(),
                read: async () =>
                    chunks.length ? chunks.shift() : new Promise((r) => waiters.push(r)),
                write: async (bytes) =>
                    new Promise((res, rej) =>
                        child.stdin.write(bytes, (e) => (e ? rej(e) : res())),
                    ),
            },
            () => {},
        );
        try {
            assert.ok((await session.request("probe")).capabilities.includes("fetch"));
            const fetched = await session.request("fetch", {
                allowPrivateHosts: ["127.0.0.1"],
                url: `http://127.0.0.1:${port}/article`,
            });
            assert.equal(fetched.meta.title, "Local Fixture");
            assert.match(
                await readFile(join(fetched.stagingPath, "content.md"), "utf8"),
                /real end-to-end helper fetch test/u,
            );
        } finally {
            await session.close();
            await new Promise((r) => server.close(() => r()));
        }
    });
});
