import type { JsonValue } from "@portable-devshell/shared";

import type { DevshellPiTarget } from "./Target.js";

export type DevshellPiToolCall = (
    toolName: string,
    input: JsonValue,
    operationId: string,
) => Promise<JsonValue>;

export async function readCompleteTextFile(
    path: string,
    callTool: DevshellPiToolCall,
    operationPrefix = "pi-context-read",
): Promise<string> {
    let activeView: "content" | "raw" = "raw";
    let decodeMode: "numbered" | "raw" | undefined;
    const rawChunks: string[] = [];
    const numberedLines = new Map<number, string>();
    let selector: string | undefined;
    let page = 0;

    do {
        const currentPage = ++page;
        let file = await readFilePage(
            path,
            activeView,
            selector,
            callTool,
            `${operationPrefix}-${currentPage}`,
        );

        if (
            currentPage === 1 &&
            activeView === "raw" &&
            (file === undefined || file.error !== undefined)
        ) {
            activeView = "content";
            file = await readFilePage(
                path,
                activeView,
                selector,
                callTool,
                `${operationPrefix}-${currentPage}-fallback`,
            );
        }

        const content = typeof file?.content === "string" ? file.content : "";
        const resolvedView =
            file?.view === "raw" || file?.view === "content"
                ? file.view
                : undefined;

        if (decodeMode === undefined) {
            if (resolvedView === "raw") {
                decodeMode = "raw";
            } else if (resolvedView === "content" || activeView === "content") {
                decodeMode = "numbered";
            } else {
                decodeMode = isNumberedContentPayload(content)
                    ? "numbered"
                    : "raw";
            }
        }

        if (decodeMode === "raw") {
            if (content.length > 0 || rawChunks.length === 0) {
                rawChunks.push(content);
            }
        } else {
            appendNumberedLines(numberedLines, content, path);
        }

        const next =
            typeof file?.nextSelector === "string"
                ? file.nextSelector
                : undefined;
        selector =
            next !== undefined && /^\d+$/u.test(next) ? `${next}:raw` : next;
    } while (selector !== undefined);

    const text =
        decodeMode === "raw"
            ? rawChunks.join("\n")
            : [...numberedLines.entries()]
                  .sort(([left], [right]) => left - right)
                  .map(([, line]) => line)
                  .join("\n");
    return text.replace(/^\uFEFF/u, "");
}

async function readFilePage(
    path: string,
    view: "content" | "raw",
    selector: string | undefined,
    callTool: DevshellPiToolCall,
    operationId: string,
): Promise<Record<string, unknown> | undefined> {
    try {
        const result = asRecord(
            await callTool(
                "file_read",
                {
                    files: [
                        {
                            path,
                            view,
                            ...(selector === undefined ? {} : { selector }),
                        },
                    ],
                },
                operationId,
            ),
        );
        return Array.isArray(result?.files)
            ? asRecord(result.files[0])
            : undefined;
    } catch (error) {
        if (view === "raw") return undefined;
        throw error;
    }
}

function isNumberedContentPayload(content: string): boolean {
    const nonEmpty = content.split("\n").filter((line) => line.length > 0);
    if (nonEmpty.length === 0) return false;
    const first = /^(\d+):(.*)$/u.exec(nonEmpty[0]!);
    if (first === null || Number(first[1]) !== 1) return false;
    return nonEmpty.every((line) => /^\d+:/u.test(line));
}

function appendNumberedLines(
    lines: Map<number, string>,
    content: string,
    path: string,
): void {
    for (const line of content.split("\n")) {
        if (line.length === 0) continue;
        const match = /^(\d+):(.*)$/u.exec(line);
        if (match === null) {
            throw new Error(
                `file_read returned malformed context content for ${path}.`,
            );
        }
        lines.set(Number(match[1]), match[2] ?? "");
    }
}

export function normalizeResourcePath(path: string): string {
    const normalized = path.replaceAll("\\", "/");
    return normalized.startsWith("./")
        ? normalized
        : `./${normalized.replace(/^\/+/, "")}`;
}

export function resourceBasename(path: string): string {
    const normalized = path.replaceAll("\\", "/");
    return normalized.slice(normalized.lastIndexOf("/") + 1);
}

export function remoteProjectPath(
    target: DevshellPiTarget,
    path: string,
): string {
    const separator = remoteSeparator(target.workspace);
    const relative = normalizeResourcePath(path)
        .slice(2)
        .replaceAll("/", separator);
    const workspace = target.workspace.replace(/[\\/]+$/u, "");
    return workspace.length === 0
        ? `${separator}${relative}`
        : `${workspace}${separator}${relative}`;
}

export function remoteSeparator(workspace: string): "\\" | "/" {
    return workspace.includes("\\") && !workspace.includes("/") ? "\\" : "/";
}

export function remoteDirname(path: string): string {
    const separator = remoteSeparator(path);
    const index = path.lastIndexOf(separator);
    return index <= 0
        ? path.slice(0, Math.max(index, 1))
        : path.slice(0, index);
}

export function remoteBasename(path: string): string {
    const separator = remoteSeparator(path);
    return path.slice(path.lastIndexOf(separator) + 1);
}

export function remoteContextPath(
    target: DevshellPiTarget,
    name: string,
): string {
    const separator = remoteSeparator(target.workspace);
    const workspace = target.workspace.replace(/[\\/]+$/u, "");
    return `${target.instance}:${workspace}${separator}${name}`;
}

export function asRecord(
    value: unknown,
): Record<string, unknown> | undefined {
    return typeof value === "object" && value !== null && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
}
