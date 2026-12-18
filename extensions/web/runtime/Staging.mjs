import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function stageFetchArtifact(workDir, record) {
    const stagingPath = join(workDir, "staging", `web-fetch-${randomUUID()}`);
    await mkdir(stagingPath, { recursive: true });

    const files = ["index.md", "meta.json", "content.md"];
    let sourceRelPath;
    if (record.sourceBytes && record.sourceFilename) {
        const sourceDir = join(stagingPath, "source");
        await mkdir(sourceDir, { recursive: true });
        const safeName = record.sourceFilename.replace(/[^A-Za-z0-9._-]/g, "_");
        sourceRelPath = `source/${safeName}`;
        await writeFile(join(sourceDir, safeName), record.sourceBytes);
        files.push(sourceRelPath);
    }

    const meta = {
        kind: "web-fetch",
        url: record.url,
        finalUrl: record.finalUrl,
        status: record.status,
        contentType: record.contentType,
        title: record.title,
        ...(record.byline ? { byline: record.byline } : {}),
        ...(record.siteName ? { siteName: record.siteName } : {}),
        ...(record.excerpt ? { excerpt: record.excerpt } : {}),
        parser: record.parser,
        ...(record.pageCount !== undefined ? { pageCount: record.pageCount } : {}),
        fetchedAt: record.fetchedAt,
        redirects: record.redirects,
        needsBrowser: record.needsBrowser,
        ...(record.needsBrowserReason ? { needsBrowserReason: record.needsBrowserReason } : {}),
        renderedByBrowser: record.renderedByBrowser === true,
        cached: record.cached === true,
        markdownBytes: Buffer.byteLength(record.markdown, "utf8"),
        sourceBytes: record.sourceBytes ? record.sourceBytes.byteLength : 0,
        outline: record.outline,
        files,
    };

    const indexLines = [
        `# ${record.title}`,
        "",
        `- **URL**: ${record.finalUrl}`,
        ...(record.finalUrl !== record.url ? [`- **Requested URL**: ${record.url}`] : []),
        `- **Status**: ${record.status}`,
        `- **Content-Type**: ${record.contentType}`,
        `- **Parser**: ${record.parser}${record.renderedByBrowser ? " (browser-rendered)" : ""}`,
        `- **Fetched At**: ${record.fetchedAt}`,
        ...(record.pageCount !== undefined ? [`- **Pages**: ${record.pageCount}`] : []),
        ...(record.cached ? ["- **Cache**: hit"] : []),
        ...(record.needsBrowser
            ? [
                  `- **Needs Browser**: true (${record.needsBrowserReason ?? "JS-heavy page detected"})`,
              ]
            : []),
        "",
        "## Files",
        "",
        "- `index.md` — Structured overview and outline",
        "- `meta.json` — Machine-readable fetch metadata",
        "- `content.md` — Extracted Markdown content",
        ...(sourceRelPath ? [`- \`${sourceRelPath}\` — Unmodified original source payload`] : []),
    ];

    if (record.outline.length > 0) {
        indexLines.push("", "## Outline", "");
        for (const item of record.outline.slice(0, 40)) {
            const indent = "  ".repeat(Math.max(0, item.level - 1));
            indexLines.push(`${indent}- ${item.text}`);
        }
    }

    const indexMarkdown = `${indexLines.join("\n")}\n`;
    await writeFile(join(stagingPath, "index.md"), indexMarkdown, "utf8");
    await writeFile(join(stagingPath, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`, "utf8");
    await writeFile(join(stagingPath, "content.md"), `${record.markdown}\n`, "utf8");

    return {
        stagingPath,
        meta,
        files,
    };
}

export async function stageSearchArtifact(workDir, record) {
    const stagingPath = join(workDir, "staging", `web-search-${randomUUID()}`);
    await mkdir(stagingPath, { recursive: true });

    const files = ["index.md", "meta.json", "results.json", "results.md"];
    const meta = {
        kind: "web-search",
        query: record.query,
        backend: record.backend,
        fetchedAt: record.fetchedAt,
        resultCount: record.results.length,
        attempts: record.attempts,
        files,
    };

    const indexLines = [
        `# Web Search: ${record.query}`,
        "",
        `- **Backend**: ${record.backend}`,
        `- **Results**: ${record.results.length}`,
        `- **Fetched At**: ${record.fetchedAt}`,
        "",
        "## Files",
        "",
        "- `index.md` — Search summary and ranked result table",
        "- `meta.json` — Machine-readable search metadata and backend attempts",
        "- `results.json` — Normalized JSON results array",
        "- `results.md` — Full readable result listings with snippets",
        "",
        "## Top Results",
        "",
    ];

    if (record.results.length === 0) {
        indexLines.push("_No results returned._");
    } else {
        for (const item of record.results) {
            indexLines.push(`${item.rank}. [${item.title}](${item.url}) — \`${item.domain}\``);
            if (item.snippet) {
                indexLines.push(`   ${item.snippet.replace(/\s+/g, " ").slice(0, 240)}`);
            }
        }
    }

    const resultsMdLines = [
        `# Search Results: ${record.query}`,
        "",
        ...record.results.flatMap((item) => [
            `## ${item.rank}. ${item.title}`,
            "",
            `- **URL**: ${item.url}`,
            `- **Domain**: ${item.domain}`,
            `- **Source**: ${item.source}`,
            ...(item.publishedAt ? [`- **Published**: ${item.publishedAt}`] : []),
            "",
            item.snippet || "_(no snippet)_",
            "",
        ]),
    ];

    await writeFile(join(stagingPath, "index.md"), `${indexLines.join("\n")}\n`, "utf8");
    await writeFile(join(stagingPath, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`, "utf8");
    await writeFile(
        join(stagingPath, "results.json"),
        `${JSON.stringify(record.results, null, 2)}\n`,
        "utf8",
    );
    await writeFile(join(stagingPath, "results.md"), `${resultsMdLines.join("\n")}\n`, "utf8");

    return {
        stagingPath,
        meta,
        files,
    };
}

export async function stageRepoArtifact(workDir, record) {
    const stagingPath = join(workDir, "staging", `web-repo-${randomUUID()}`);
    await mkdir(stagingPath, { recursive: true });

    const files = ["index.md", "meta.json", "content.md"];
    const meta = {
        kind: "web-repo",
        repo: record.repo,
        mode: record.mode,
        ...(record.question ? { question: record.question } : {}),
        backend: record.backend,
        fetchedAt: record.fetchedAt,
        references: record.references,
        files,
    };

    const indexLines = [
        `# Repo Research: ${record.repo}`,
        "",
        `- **Mode**: ${record.mode}`,
        `- **Backend**: ${record.backend}`,
        `- **Fetched At**: ${record.fetchedAt}`,
        ...(record.question ? [`- **Question**: ${record.question}`] : []),
        "",
        "## Files",
        "",
        "- `index.md` — Repository research summary and references",
        "- `meta.json` — Machine-readable metadata",
        "- `content.md` — Full answer / documentation content",
    ];
    if (record.references.length > 0) {
        indexLines.push("", "## References", "");
        for (const ref of record.references) {
            indexLines.push(`- ${ref}`);
        }
    }

    await writeFile(join(stagingPath, "index.md"), `${indexLines.join("\n")}\n`, "utf8");
    await writeFile(join(stagingPath, "meta.json"), `${JSON.stringify(meta, null, 2)}\n`, "utf8");
    await writeFile(join(stagingPath, "content.md"), `${record.answer}\n`, "utf8");

    return {
        stagingPath,
        meta,
        files,
    };
}
