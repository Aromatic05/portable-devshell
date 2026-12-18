import { safeFetch } from "./Ssrf.mjs";
import { stageRepoArtifact } from "./Staging.mjs";

const DEEPWIKI_MCP_ENDPOINT = "https://mcp.deepwiki.com/mcp";
const GITHUB_API_BASE = "https://api.github.com";
const DEFAULT_INLINE_LIMIT_BYTES = 24 * 1024;

export function parseRepoSlug(rawRepo) {
    if (typeof rawRepo !== "string" || !rawRepo.trim()) {
        throw new Error("repo requires an owner/name or GitHub URL.");
    }
    const trimmed = rawRepo
        .trim()
        .replace(/\.git$/i, "")
        .replace(/\/+$/, "");
    const ghUrl = /^https?:\/\/(?:www\.)?github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)/i.exec(
        trimmed,
    );
    const slug = ghUrl ? `${ghUrl[1]}/${ghUrl[2]}` : trimmed;
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(slug)) {
        throw new Error(`Invalid GitHub repository identifier: ${rawRepo}`);
    }
    return slug;
}

export async function runRepo(workDir, args, options = {}) {
    const repo = parseRepoSlug(args?.repo);
    const mode = typeof args?.mode === "string" ? args.mode : args?.question ? "ask" : "structure";
    if (!["ask", "structure", "contents"].includes(mode)) {
        throw new Error(`Unsupported repo mode: ${mode}. Expected ask, structure, or contents.`);
    }
    const question = typeof args?.question === "string" ? args.question.trim() : "";
    if (mode === "ask" && !question) {
        throw new Error('repo mode "ask" requires a non-empty question.');
    }
    const secrets = args?.secrets && typeof args.secrets === "object" ? args.secrets : {};
    const githubToken =
        typeof secrets.GITHUB_TOKEN === "string" && secrets.GITHUB_TOKEN.trim()
            ? secrets.GITHUB_TOKEN.trim()
            : undefined;
    const allowPrivateHosts = Array.isArray(args?.allowPrivateHosts) ? args.allowPrivateHosts : [];
    const preferGithub = args?.backend === "github";
    const maxInlineBytes = Number.isSafeInteger(args?.maxInlineBytes)
        ? Math.max(1024, args.maxInlineBytes)
        : DEFAULT_INLINE_LIMIT_BYTES;

    let result;
    const attempts = [];

    if (!preferGithub) {
        try {
            result = await queryDeepWiki({
                allowPrivateHosts,
                fetch: options.fetch,
                lookup: options.lookup,
                mode,
                question,
                repo,
                signal: options.signal,
            });
            attempts.push({ backend: "deepwiki", ok: true });
        } catch (error) {
            attempts.push({
                backend: "deepwiki",
                ok: false,
                reason: error instanceof Error ? error.message : String(error),
            });
            if (args?.backend === "deepwiki") throw error;
        }
    }

    if (!result) {
        result = await queryGitHubApi({
            allowPrivateHosts,
            fetch: options.fetch,
            githubToken,
            lookup: options.lookup,
            mode,
            question,
            repo,
            signal: options.signal,
        });
        attempts.push({ backend: "github", ok: true });
    }

    const answerBytes = Buffer.byteLength(result.answer, "utf8");
    const shouldStage = args?.asArtifact === true || answerBytes > maxInlineBytes;
    if (shouldStage) {
        const staged = await stageRepoArtifact(workDir, {
            repo,
            mode,
            question: question || undefined,
            backend: result.backend,
            fetchedAt: new Date().toISOString(),
            references: result.references,
            answer: result.answer,
        });
        return {
            repo,
            mode,
            backend: result.backend,
            attempts,
            references: result.references,
            preview: result.answer.slice(0, 1200),
            overflowed: true,
            stagingPath: staged.stagingPath,
            files: staged.files,
        };
    }

    return {
        repo,
        mode,
        backend: result.backend,
        attempts,
        answer: result.answer,
        references: result.references,
        overflowed: false,
    };
}

async function queryDeepWiki(ctx) {
    const toolName =
        ctx.mode === "ask"
            ? "ask_question"
            : ctx.mode === "contents"
              ? "read_wiki_contents"
              : "read_wiki_structure";
    const toolArgs =
        ctx.mode === "ask"
            ? { repoName: ctx.repo, question: ctx.question }
            : { repoName: ctx.repo };

    const response = await safeFetch(DEEPWIKI_MCP_ENDPOINT, {
        allowPrivateHosts: ctx.allowPrivateHosts,
        body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: { name: toolName, arguments: toolArgs },
        }),
        fetch: ctx.fetch,
        headers: {
            accept: "application/json, text/event-stream",
            "content-type": "application/json",
        },
        lookup: ctx.lookup,
        maxBytes: 4 * 1024 * 1024,
        method: "POST",
        signal: ctx.signal,
        timeoutMs: 25_000,
    });
    if (response.status < 200 || response.status >= 300) {
        throw new Error(`DeepWiki returned HTTP ${response.status}`);
    }
    const raw = new TextDecoder().decode(response.bytes).trim();
    const envelope = parseMcpEnvelope(raw);
    if (envelope?.error) {
        throw new Error(String(envelope.error.message ?? JSON.stringify(envelope.error)));
    }
    if (envelope?.result?.isError) {
        const msg = (envelope.result.content ?? [])
            .map((b) => b?.text ?? "")
            .join(" ")
            .trim();
        throw new Error(msg || "DeepWiki reported an error.");
    }
    const answer = (Array.isArray(envelope?.result?.content) ? envelope.result.content : [])
        .filter((block) => block?.type === "text" && typeof block.text === "string")
        .map((block) => block.text)
        .join("\n\n")
        .trim();
    if (!answer) {
        throw new Error("DeepWiki returned an empty response.");
    }
    return {
        backend: "deepwiki",
        answer,
        references: [`https://deepwiki.com/${ctx.repo}`, `https://github.com/${ctx.repo}`],
    };
}

function parseMcpEnvelope(raw) {
    if (raw.startsWith("event:") || raw.startsWith("data:")) {
        const dataLines = raw
            .split(/\r?\n/u)
            .filter((line) => line.startsWith("data:"))
            .map((line) => line.slice(5).trim())
            .filter(Boolean);
        for (let i = dataLines.length - 1; i >= 0; i -= 1) {
            try {
                return JSON.parse(dataLines[i]);
            } catch {
                // Continue scanning.
            }
        }
    }
    return JSON.parse(raw);
}

async function queryGitHubApi(ctx) {
    const headers = {
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        ...(ctx.githubToken ? { authorization: `Bearer ${ctx.githubToken}` } : {}),
    };
    const fetchJson = async (path) => {
        const response = await safeFetch(`${GITHUB_API_BASE}${path}`, {
            allowPrivateHosts: ctx.allowPrivateHosts,
            fetch: ctx.fetch,
            headers,
            lookup: ctx.lookup,
            maxBytes: 4 * 1024 * 1024,
            signal: ctx.signal,
            timeoutMs: 15_000,
        });
        if (response.status < 200 || response.status >= 300) {
            throw new Error(`GitHub API ${path} returned HTTP ${response.status}`);
        }
        return JSON.parse(new TextDecoder().decode(response.bytes));
    };

    const meta = await fetchJson(`/repos/${ctx.repo}`);
    const defaultBranch = typeof meta.default_branch === "string" ? meta.default_branch : "main";
    const references = [meta.html_url ?? `https://github.com/${ctx.repo}`];
    const lines = [
        `# ${meta.full_name ?? ctx.repo}`,
        "",
        ...(meta.description ? [meta.description, ""] : []),
        `- **Default Branch**: ${defaultBranch}`,
        `- **Stars**: ${meta.stargazers_count ?? 0}`,
        ...(meta.language ? [`- **Primary Language**: ${meta.language}`] : []),
        ...(meta.license?.spdx_id ? [`- **License**: ${meta.license.spdx_id}`] : []),
    ];

    const rootTree = await fetchJson(`/repos/${ctx.repo}/contents`).catch(() => []);
    if (Array.isArray(rootTree) && rootTree.length > 0) {
        lines.push("", "## Top-Level Files", "");
        for (const item of rootTree.slice(0, 40)) {
            lines.push(`- \`${item.name}\` (${item.type})`);
        }
    }

    const readme = await fetchJson(`/repos/${ctx.repo}/readme`).catch(() => null);
    if (readme?.content) {
        const decoded = Buffer.from(String(readme.content).replace(/\s+/g, ""), "base64").toString(
            "utf8",
        );
        lines.push("", "## README", "", decoded.slice(0, 12_000));
        if (readme.html_url) references.push(readme.html_url);
    }

    if (ctx.mode === "ask" && ctx.question) {
        const searchQuery = encodeURIComponent(`${ctx.question} repo:${ctx.repo}`);
        const issues = await fetchJson(`/search/issues?q=${searchQuery}&per_page=5`).catch(
            () => null,
        );
        if (Array.isArray(issues?.items) && issues.items.length > 0) {
            lines.push("", `## Matching Issues / PRs for: ${ctx.question}`, "");
            for (const item of issues.items) {
                lines.push(`- [#${item.number} ${item.title}](${item.html_url}) (${item.state})`);
                if (item.html_url) references.push(item.html_url);
            }
        }
    }

    return {
        backend: "github",
        answer: lines.join("\n").trim(),
        references: [...new Set(references)],
    };
}
