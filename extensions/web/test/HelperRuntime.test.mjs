import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, it } from "node:test";

import { WebFetchCache } from "../runtime/Cache.mjs";
import { normalizeFetchTargets, runFetch } from "../runtime/Fetch.mjs";
import { parseHtmlToMarkdown, parsePdfToMarkdown } from "../runtime/Parse.mjs";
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
        const dir = tempDirs.pop();
        await rm(dir, { force: true, recursive: true }).catch(() => undefined);
    }
});

/** Build a valid single-page PDF containing the given ASCII text. */
function buildMinimalPdf(text) {
    const escaped = text.replace(/[()\\]/g, "\\$&");
    const stream = `BT /F1 14 Tf 50 720 Td (${escaped}) Tj ET`;
    const objects = [
        "1 0 obj << /Type /Catalog /Pages 2 0 R >> endobj",
        "2 0 obj << /Type /Pages /Kids [3 0 R] /Count 1 >> endobj",
        "3 0 obj << /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >> endobj",
        `4 0 obj << /Length ${Buffer.byteLength(stream, "ascii")} >> stream\n${stream}\nendstream endobj`,
        "5 0 obj << /Type /Font /Subtype /Type1 /BaseFont /Helvetica >> endobj",
    ];
    let pdf = "%PDF-1.4\n";
    const offsets = [];
    for (const obj of objects) {
        offsets.push(Buffer.byteLength(pdf, "ascii"));
        pdf += `${obj}\n`;
    }
    const xrefOffset = Buffer.byteLength(pdf, "ascii");
    pdf += `xref\n0 ${objects.length + 1}\n`;
    pdf += "0000000000 65535 f \n";
    for (const offset of offsets) {
        pdf += `${String(offset).padStart(10, "0")} 00000 n \n`;
    }
    pdf += `trailer << /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;
    return new Uint8Array(Buffer.from(pdf, "ascii"));
}

function publicLookup() {
    return async () => [{ address: "93.184.216.34", family: 4 }];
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

        await assert.rejects(() => assertSafeUrl("file:///etc/passwd"), /non-HTTP\(S\)/u);
        await assert.rejects(() => assertSafeUrl("https://user:pass@example.com/"), /credentials/u);
        await assert.rejects(() => assertSafeUrl("http://metadata.google.internal/"), /metadata/u);
        await assert.rejects(() => assertSafeUrl("http://metadata.google.internal./"), /metadata/u);
        await assert.rejects(
            () => assertSafeUrl("http://169.254.169.254/latest/meta-data/"),
            /private or reserved/u,
        );
        await assert.rejects(() => assertSafeUrl("http://localhost:8080/"), /localhost/u);
        await assert.rejects(() => assertSafeUrl("http://localhost.:8080/"), /localhost/u);
        await assert.rejects(() => assertSafeUrl("http://sub.localhost./"), /localhost/u);
        await assert.rejects(
            () =>
                assertSafeUrl("https://rebind.example/", {
                    lookup: async () => [{ address: "10.0.0.4", family: 4 }],
                }),
            /private or reserved IP 10\.0\.0\.4/u,
        );

        const allowed = await assertSafeUrl("http://127.0.0.1:8080/ok", {
            allowPrivateHosts: ["127.0.0.1"],
        });
        assert.equal(allowed.url.hostname, "127.0.0.1");

        // Allowlisted localhost resolves via lookup (supports IPv6-only ::1 servers)
        const allowedLocalhostV6 = await assertSafeUrl("http://localhost.:8080/ok", {
            allowPrivateHosts: ["localhost"],
            lookup: async () => [{ address: "::1", family: 6 }],
        });
        assert.deepEqual(allowedLocalhostV6.resolvedIps, ["::1"]);
    });

    it("re-checks SSRF on redirects and enforces byte budget", async () => {
        await assert.rejects(
            () =>
                safeFetch("https://public.example/start", {
                    lookup: publicLookup(),
                    fetch: async () =>
                        new Response("", {
                            headers: { location: "http://169.254.169.254/latest/meta-data/" },
                            status: 302,
                        }),
                }),
            /private or reserved IP/u,
        );

        await assert.rejects(
            () =>
                safeFetch("https://public.example/huge", {
                    lookup: publicLookup(),
                    maxBytes: 100,
                    fetch: async () => new Response("x".repeat(500), { status: 200 }),
                }),
            /byte budget/u,
        );
    });

    it("strips sensitive headers on cross-origin redirects and pins DNS for real HTTP requests", async () => {
        const seenRequests = [];
        const res = await safeFetch("https://origin-a.example/start", {
            headers: {
                authorization: "Bearer secret-token",
                cookie: "sid=secret",
                "proxy-authorization": "Basic abc",
                "x-api-key": "exa-secret",
                "x-custom": "keep-me",
                "x-subscription-token": "brave-secret",
            },
            lookup: publicLookup(),
            fetch: async (url, init) => {
                seenRequests.push({ headers: init?.headers ?? {}, url });
                if (url === "https://origin-a.example/start") {
                    return new Response("", {
                        headers: { location: "https://origin-b.example/final" },
                        status: 302,
                    });
                }
                return new Response("ok", { status: 200 });
            },
        });
        assert.equal(res.status, 200);
        assert.equal(seenRequests.length, 2);
        assert.equal(seenRequests[0].headers.authorization, "Bearer secret-token");
        assert.equal(seenRequests[1].headers.authorization, undefined);
        assert.equal(seenRequests[1].headers.cookie, undefined);
        assert.equal(seenRequests[1].headers["proxy-authorization"], undefined);
        assert.equal(seenRequests[1].headers["x-api-key"], undefined);
        assert.equal(seenRequests[1].headers["x-subscription-token"], undefined);
        assert.equal(seenRequests[1].headers["x-custom"], "keep-me");

        // Real DNS-pinned HTTP fetch: synthetic hostname never resolvable in real DNS
        // resolves ONLY through our lookup callback to 127.0.0.1.
        const server = createServer((req, res) => {
            res.writeHead(200, { "content-type": "text/plain" });
            res.end(`host=${req.headers.host};cl=${req.headers["content-length"] ?? ""}`);
        });
        await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
        const port = server.address().port;
        try {
            let lookupCalls = 0;
            const pinned = await safeFetch(`http://pinned-test.invalid:${port}/hello`, {
                allowPrivateHosts: ["pinned-test.invalid"],
                body: '{"ok":true}',
                method: "POST",
                lookup: async () => {
                    lookupCalls += 1;
                    return [{ address: "127.0.0.1", family: 4 }];
                },
            });
            assert.equal(pinned.status, 200);
            assert.equal(lookupCalls, 1);
            assert.equal(
                new TextDecoder().decode(pinned.bytes),
                `host=pinned-test.invalid:${port};cl=11`,
            );
        } finally {
            await new Promise((resolve) => server.close(() => resolve()));
        }
    });

    it("passes EXA_API_KEY via x-api-key header instead of URL query string", async () => {
        const workDir = await mkdtemp(join(tmpdir(), "devshell-web-exa-"));
        tempDirs.push(workDir);
        const exaSecret = "EXA_SECRET_HEADER_ONLY_123";
        let capturedUrl = "";
        let capturedHeaders = {};
        const fakeFetch = async (url, init) => {
            capturedUrl = url;
            capturedHeaders = init?.headers ?? {};
            return new Response(
                JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    result: {
                        content: [
                            {
                                type: "text",
                                text: "Title: Example\nURL: https://example.com/a\nText: Hello",
                            },
                        ],
                    },
                }),
                { headers: { "content-type": "application/json" }, status: 200 },
            );
        };
        const result = await runSearch(
            workDir,
            { backend: "exa", query: "hello", secrets: { EXA_API_KEY: exaSecret } },
            { fetch: fakeFetch, lookup: publicLookup() },
        );
        assert.equal(result.results.length, 1);
        assert.equal(capturedUrl.includes(exaSecret), false);
        assert.equal(capturedUrl.includes("exaApiKey"), false);
        assert.equal(capturedHeaders["x-api-key"], exaSecret);
    });
});

describe("HTML, PDF, and arXiv parsing + directory artifact staging", () => {
    it("extracts readable Markdown, heading outline, and detects JS-heavy SPA shells", () => {
        const parsed = parseHtmlToMarkdown(
            `<!doctype html><html><head><title>Landlock Guide</title></head><body><article><h1>Landlock Sandbox</h1><p>Landlock enables unprivileged sandboxing on Linux kernels with deterministic path rules.</p><h2>Path Rules</h2><p>Read-only roots restrict write operations safely.</p></article></body></html>`,
            "https://docs.example/landlock",
        );
        assert.equal(parsed.title, "Landlock Guide");
        assert.equal(parsed.needsBrowser, false);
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
        const workDir = await mkdtemp(join(tmpdir(), "devshell-web-pdf-"));
        tempDirs.push(workDir);
        const pdfBytes = buildMinimalPdf("Hello Portable DevShell PDF");
        const direct = await parsePdfToMarkdown(pdfBytes, "https://papers.example/demo.pdf");
        assert.equal(direct.pageCount, 1);
        assert.match(direct.markdown, /## Page 1/u);
        assert.match(direct.markdown, /Hello Portable DevShell PDF/u);

        const cache = new WebFetchCache(workDir);
        const staged = await runFetch(
            workDir,
            cache,
            { url: "https://papers.example/demo.pdf" },
            {
                lookup: publicLookup(),
                fetch: async () =>
                    new Response(pdfBytes, {
                        headers: { "content-type": "application/pdf" },
                        status: 200,
                    }),
            },
        );
        assert.equal(staged.meta.parser, "pdfjs-dist");
        assert.equal(staged.meta.pageCount, 1);
        assert.ok(staged.files.includes("source/original.pdf"));
        const original = await readFile(join(staged.stagingPath, "source/original.pdf"));
        assert.deepEqual(new Uint8Array(original), pdfBytes);
        const indexMd = await readFile(join(staged.stagingPath, "index.md"), "utf8");
        assert.match(indexMd, /source\/original\.pdf/u);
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

        const workDir = await mkdtemp(join(tmpdir(), "devshell-web-cache-"));
        tempDirs.push(workDir);
        const cache = new WebFetchCache(workDir);
        let calls = 0;
        const fakeFetch = async (url) => {
            calls += 1;
            if (url.includes("/html/")) {
                return new Response("Not Found", { status: 404 });
            }
            return new Response(buildMinimalPdf("Arxiv Fallback PDF"), {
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
        assert.equal(first.meta.cached, false);
        assert.equal(first.meta.finalUrl, "https://arxiv.org/pdf/2301.00001.pdf");
        assert.equal(calls, 2);

        const second = await runFetch(
            workDir,
            cache,
            { url: "https://arxiv.org/abs/2301.00001" },
            { fetch: fakeFetch, lookup: publicLookup() },
        );
        assert.equal(second.meta.cached, true);
        assert.equal(calls, 2);
    });
});

describe("Deterministic search fallback chain, circuit breaker, and repo research", () => {
    it("parses Exa MCP SSE, DuckDuckGo HTML, and Bing RSS payloads", () => {
        const exa = parseExaMcpPayload(
            `event: message\ndata: ${JSON.stringify({
                jsonrpc: "2.0",
                id: 1,
                result: {
                    content: [
                        {
                            type: "text",
                            text: "Title: Landlock Docs\nURL: https://docs.kernel.org/userspace-api/landlock.html\nText: Linux Landlock LSM documentation.",
                        },
                    ],
                },
            })}\n`,
        );
        assert.equal(exa.length, 1);
        assert.equal(exa[0].url, "https://docs.kernel.org/userspace-api/landlock.html");

        const ddg = parseDuckDuckGoHtml(
            `<div class="result"><a class="result__a" href="https://duckduckgo.com/l/?uddg=https%3A%2F%2Fexample.org%2Fpage">Example Page</a><a class="result__snippet">Snippet text</a></div>`,
        );
        assert.equal(ddg.length, 1);
        assert.equal(ddg[0].url, "https://example.org/page");

        const bing = parseBingRssXml(
            `<rss><channel><item><title>Bing Result</title><link>https://bing-hit.example/a</link><description>Hello &amp; welcome</description></item></channel></rss>`,
        );
        assert.equal(bing.length, 1);
        assert.equal(bing[0].snippet, "Hello & welcome");
    });

    it("falls back through Brave -> Exa (429 circuit breaker) -> DDGS and never writes secrets to disk", async () => {
        const workDir = await mkdtemp(join(tmpdir(), "devshell-web-search-"));
        tempDirs.push(workDir);
        const breaker = new SearchCircuitBreaker();
        const secretToken = "SUPER_SECRET_BRAVE_KEY_999";
        const seenUrls = [];

        const fakeFetch = async (url, init) => {
            seenUrls.push(url);
            if (url.startsWith("https://api.search.brave.com/")) {
                assert.equal(init?.headers?.["x-subscription-token"], secretToken);
                return new Response("Forbidden", { status: 503 });
            }
            if (url.startsWith("https://mcp.exa.ai/")) {
                return new Response("Too Many Requests", { status: 429 });
            }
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
        assert.equal(first.meta.backend, "ddgs");
        assert.equal(first.results.length, 1);
        assert.equal(breaker.isOpen("exa"), true);

        const metaText = await readFile(join(first.stagingPath, "meta.json"), "utf8");
        const indexText = await readFile(join(first.stagingPath, "index.md"), "utf8");
        assert.equal(metaText.includes(secretToken), false);
        assert.equal(indexText.includes(secretToken), false);

        seenUrls.length = 0;
        const second = await runSearch(
            workDir,
            { query: "landlock 2" },
            { breaker, fetch: fakeFetch, lookup: publicLookup() },
        );
        assert.equal(second.meta.backend, "ddgs");
        assert.equal(
            seenUrls.some((u) => u.includes("mcp.exa.ai")),
            false,
        );
    });

    it("researches repositories via DeepWiki and falls back to GitHub API with optional GITHUB_TOKEN", async () => {
        assert.equal(
            parseRepoSlug("https://github.com/Aromatic05/portable-devshell.git"),
            "Aromatic05/portable-devshell",
        );
        const workDir = await mkdtemp(join(tmpdir(), "devshell-web-repo-"));
        tempDirs.push(workDir);
        const ghToken = "ghp_test_token_123";

        const fakeFetch = async (url, init) => {
            if (url.startsWith("https://mcp.deepwiki.com/")) {
                return new Response("Unavailable", { status: 503 });
            }
            if (url === "https://api.github.com/repos/acme/demo") {
                assert.equal(init?.headers?.authorization, `Bearer ${ghToken}`);
                return new Response(
                    JSON.stringify({
                        default_branch: "main",
                        description: "Demo repository",
                        full_name: "acme/demo",
                        html_url: "https://github.com/acme/demo",
                        language: "TypeScript",
                        stargazers_count: 42,
                    }),
                    { headers: { "content-type": "application/json" }, status: 200 },
                );
            }
            if (url === "https://api.github.com/repos/acme/demo/contents") {
                return new Response(
                    JSON.stringify([
                        { name: "README.md", type: "file" },
                        { name: "src", type: "dir" },
                    ]),
                    { headers: { "content-type": "application/json" }, status: 200 },
                );
            }
            if (url === "https://api.github.com/repos/acme/demo/readme") {
                return new Response(
                    JSON.stringify({
                        content: Buffer.from("# Demo\n\nHello from README.").toString("base64"),
                        html_url: "https://github.com/acme/demo/blob/main/README.md",
                    }),
                    { headers: { "content-type": "application/json" }, status: 200 },
                );
            }
            return new Response("{}", {
                headers: { "content-type": "application/json" },
                status: 200,
            });
        };

        const inline = await runRepo(
            workDir,
            { mode: "structure", repo: "acme/demo", secrets: { GITHUB_TOKEN: ghToken } },
            { fetch: fakeFetch, lookup: publicLookup() },
        );
        assert.equal(inline.backend, "github");
        assert.equal(inline.overflowed, false);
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
        assert.ok(typeof asArtifact.stagingPath === "string");
        const content = await readFile(join(asArtifact.stagingPath, "content.md"), "utf8");
        assert.match(content, /Demo repository/u);
    });
});

describe("Real Worker Node helper subprocess over framed stdio", () => {
    it("probes and fetches a local allowlisted HTTP page into a real staging directory", async () => {
        const workDir = await mkdtemp(join(tmpdir(), "devshell-web-proc-"));
        tempDirs.push(workDir);

        const server = createServer((_req, res) => {
            res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
            res.end(
                "<html><head><title>Local Fixture</title></head><body><article><h1>Fixture Heading</h1><p>This is a real end-to-end helper fetch test.</p></article></body></html>",
            );
        });
        await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
        const address = server.address();
        const port = typeof address === "object" && address ? address.port : 0;

        const helperPath = fileURLToPath(new URL("../runtime/helper.mjs", import.meta.url));
        const child = spawn(process.execPath, [helperPath, workDir], {
            stdio: ["pipe", "pipe", "pipe"],
        });

        const chunks = [];
        const waiters = [];
        const push = (chunk) => {
            const w = waiters.shift();
            if (w) w(chunk);
            else chunks.push(chunk);
        };
        child.stdout.on("data", (buf) => push(new Uint8Array(buf)));
        child.stdout.on("end", () => push(undefined));

        const proc = {
            async read() {
                if (chunks.length > 0) return chunks.shift();
                return await new Promise((resolve) => waiters.push(resolve));
            },
            async write(bytes) {
                await new Promise((resolve, reject) => {
                    child.stdin.write(bytes, (err) => (err ? reject(err) : resolve()));
                });
            },
            async finish() {
                child.stdin.end();
            },
            async close() {
                child.kill();
            },
        };

        const session = new WebSession(proc, () => {});
        try {
            const probe = await session.request("probe");
            assert.ok(probe.capabilities.includes("fetch"));

            const fetched = await session.request("fetch", {
                allowPrivateHosts: ["127.0.0.1"],
                url: `http://127.0.0.1:${port}/article`,
            });
            assert.equal(fetched.meta.title, "Local Fixture");
            const contentMd = await readFile(join(fetched.stagingPath, "content.md"), "utf8");
            assert.match(contentMd, /real end-to-end helper fetch test/u);
        } finally {
            await session.close();
            await new Promise((resolve) => server.close(() => resolve()));
        }
    });
});
