import { highlightCode } from "@earendil-works/pi-coding-agent";

import type { JsonValue } from "@portable-devshell/shared";

import type {
    PiThemeLike,
    PiToolRenderContextLike,
    PiToolRenderResultLike,
    PiToolRenderResultOptionsLike,
} from "./Types.js";
import {
    asRecord,
    clearComponent,
    clipHead,
    formatBytes,
    joinCall,
    numberField,
    setText,
    stringArrayField,
    stringField,
    style,
    textContentLines,
} from "./Utils.js";

export function formatReadCall(
    record: Record<string, unknown>,
    theme?: PiThemeLike,
): string {
    const title = style(theme, "toolTitle", "read", true);
    const files = record.files;
    if (Array.isArray(files)) {
        const requests = files
            .map(asRecord)
            .filter(
                (entry): entry is Record<string, unknown> =>
                    entry !== undefined,
            );
        if (requests.length === 1)
            return formatReadRequest(title, requests[0]!, theme);
        const paths = requests
            .map((entry) => stringField(entry, "path"))
            .filter((value): value is string => value !== undefined);
        const preview =
            paths.length <= 3
                ? paths.join(", ")
                : `${paths.slice(0, 3).join(", ")} +${paths.length - 3}`;
        return joinCall(
            title,
            [`${requests.length} files`, preview || undefined],
            theme,
        );
    }
    return formatReadRequest(title, record, theme);
}

export function formatGrepCall(
    record: Record<string, unknown>,
    theme?: PiThemeLike,
): string {
    const title = style(theme, "toolTitle", "grep", true);
    const pattern = stringField(record, "pattern");
    const paths = stringArrayField(record, "paths");
    const syntax = stringField(record, "syntax");
    const outputMode = stringField(record, "outputMode");
    const patternDisplay =
        pattern === undefined
            ? undefined
            : syntax === "literal"
              ? JSON.stringify(pattern)
              : `/${pattern}/`;
    return joinCall(
        title,
        [
            patternDisplay,
            paths.length === 0 ? "in ." : `in ${paths.join(", ")}`,
            outputMode === undefined || outputMode === "content"
                ? undefined
                : `mode ${outputMode}`,
            numberField(record, "context") === undefined
                ? undefined
                : `context ${numberField(record, "context")}`,
        ],
        theme,
    );
}

export function formatGlobCall(
    record: Record<string, unknown>,
    theme?: PiThemeLike,
): string {
    const title = style(theme, "toolTitle", "glob", true);
    if (typeof record.cursor === "string")
        return joinCall(title, ["next page"], theme);
    const paths = stringArrayField(record, "patterns");
    const type = stringField(record, "type");
    return joinCall(
        title,
        [
            paths.length === 0 ? "." : paths.join(", "),
            type === undefined || type === "any" ? undefined : type,
        ],
        theme,
    );
}

export function renderFileReadComponent(
    result: PiToolRenderResultLike,
    options: PiToolRenderResultOptionsLike,
    theme: PiThemeLike,
    context: PiToolRenderContextLike,
) {
    const sections = fileReadSections(result.details, context.args);
    if (
        !options.expanded &&
        !sections.some(
            (section) =>
                section.metadata !== undefined ||
                section.error !== undefined ||
                section.images.length > 0,
        )
    ) {
        return clearComponent(context.lastComponent);
    }
    const rendered: string[] = [];
    for (const [index, section] of sections.entries()) {
        if (index > 0) rendered.push("");
        if (section.error !== undefined) {
            rendered.push(
                style(
                    theme,
                    "warning",
                    renderReadErrorRow(section.path, section.error),
                ),
            );
            continue;
        }
        if (section.metadata !== undefined) {
            rendered.push(renderMetadataRow(section.path, section.metadata));
            continue;
        }
        if (section.images.length > 0 && (!options.expanded || section.content.length === 0)) {
            rendered.push(...renderImageRows(section.path, section.images));
            if (!options.expanded) continue;
        }
        if (!options.expanded) continue;
        if (sections.length > 1 && section.path !== undefined) {
            rendered.push(
                `${style(theme, "toolTitle", "read", true)} ${style(theme, "accent", section.path)}`,
            );
        }
        if (section.content.length > 0) {
            rendered.push(
                ...highlightNumberedContent(
                    section.content,
                    section.language,
                    theme,
                ),
            );
            if (section.images.length > 0) {
                rendered.push(...renderImageRows(section.path, section.images));
            }
        }
        rendered.push(...renderReadWarnings(section, theme));
    }
    return setText(
        context.lastComponent,
        rendered.length === 0
            ? textContentLines(result).join("\n")
            : `\n${rendered.join("\n")}`,
    );
}

export function renderFileRead(
    value: JsonValue | undefined,
    expanded: boolean,
): string[] {
    const sections = fileReadSections(value);
    if (
        !expanded &&
        !sections.some(
            (section) =>
                section.metadata !== undefined ||
                section.error !== undefined ||
                section.images.length > 0,
        )
    )
        return [];
    const lines: string[] = [];
    for (const [index, section] of sections.entries()) {
        if (index > 0) lines.push("");
        if (section.error !== undefined) {
            lines.push(renderReadErrorRow(section.path, section.error));
            continue;
        }
        if (section.metadata !== undefined) {
            lines.push(renderMetadataRow(section.path, section.metadata));
            continue;
        }
        if (section.images.length > 0 && (!expanded || section.content.length === 0)) {
            lines.push(...renderImageRows(section.path, section.images));
            if (!expanded) continue;
        }
        if (!expanded) continue;
        if (sections.length > 1 && section.path !== undefined)
            lines.push(`read ${section.path}`);
        if (section.content.length > 0) {
            lines.push(...section.content.split("\n"));
            if (section.images.length > 0) {
                lines.push(...renderImageRows(section.path, section.images));
            }
        }
        if (section.nextSelector !== undefined)
            lines.push(`[More available: selector ${section.nextSelector}]`);
        else if (section.truncated) lines.push("[Truncated]");
        if (section.parseStatus === "partial") lines.push("[Partial parse]");
    }
    return lines;
}

export function renderFileGrep(
    value: JsonValue | undefined,
    expanded: boolean,
): string[] {
    const record = asRecord(value);
    if (record === undefined || !Array.isArray(record.files)) return [];
    const lines: string[] = [];
    for (const entry of record.files) {
        const file = asRecord(entry);
        if (file === undefined) continue;
        const path = stringField(file, "path");
        const content = stringField(file, "content");
        const matchCount = numberField(file, "matchCount");
        if (path !== undefined) {
            lines.push(
                content === undefined && matchCount !== undefined
                    ? `${path} (${matchCount})`
                    : path,
            );
        }
        if (content !== undefined)
            lines.push(...content.split("\n").map((line) => `  ${line}`));
        if (file.truncated === true) {
            const nextLine = numberField(file, "nextLine");
            lines.push(
                `  [More matches${nextLine === undefined ? "" : ` from line ${nextLine}`}]`,
            );
        }
    }
    if (typeof record.nextCursor === "string")
        lines.push("[More results available: continue with next cursor]");
    return clipHead(lines, expanded ? 160 : 15);
}

export function renderFileGlob(
    value: JsonValue | undefined,
    expanded: boolean,
): string[] {
    const record = asRecord(value);
    if (record === undefined || !Array.isArray(record.entries)) return [];
    const lines = record.entries
        .map(asRecord)
        .filter(
            (entry): entry is Record<string, unknown> => entry !== undefined,
        )
        .map((entry) => {
            const path = stringField(entry, "path") ?? "?";
            return stringField(entry, "type") === "directory" &&
                !path.endsWith("/")
                ? `${path}/`
                : path;
        });
    if (typeof record.nextCursor === "string")
        lines.push("[More results available: continue with next cursor]");
    return clipHead(lines, expanded ? 160 : 20);
}

export function renderFileSummaryComponent(
    toolName: "file_glob" | "file_grep",
    result: PiToolRenderResultLike,
    options: PiToolRenderResultOptionsLike,
    theme: PiThemeLike,
    context: PiToolRenderContextLike,
) {
    const lines =
        toolName === "file_glob"
            ? renderFileGlob(result.details, options.expanded)
            : renderFileGrep(result.details, options.expanded);
    return setText(
        context.lastComponent,
        lines
            .map((line) =>
                style(
                    theme,
                    line.trimStart().startsWith("[") ? "warning" : "toolOutput",
                    line,
                ),
            )
            .join("\n"),
    );
}

function formatReadRequest(
    title: string,
    record: Record<string, unknown>,
    theme?: PiThemeLike,
): string {
    const path = stringField(record, "path");
    const selector = stringField(record, "selector");
    const view = stringField(record, "view");
    return joinCall(
        title,
        [
            path === undefined
                ? undefined
                : `${path}${selector === undefined ? "" : style(theme, "warning", `:${selector}`)}`,
            view === undefined || view === "auto" || view === "content"
                ? undefined
                : view,
        ],
        theme,
    );
}

interface FileReadSection {
    content: string;
    error?: Record<string, unknown>;
    images: Record<string, unknown>[];
    language?: string;
    metadata?: Record<string, unknown>;
    nextSelector?: string;
    parseStatus?: string;
    path?: string;
    truncated: boolean;
}

function fileReadSections(
    value: JsonValue | undefined,
    args?: unknown,
): FileReadSection[] {
    const record = asRecord(value);
    if (record === undefined) return [];
    if (Array.isArray(record.files)) {
        return record.files
            .map(asRecord)
            .filter(
                (entry): entry is Record<string, unknown> =>
                    entry !== undefined,
            )
            .map((entry) => ({
                content: stringField(entry, "content") ?? "",
                error: asRecord(entry.error),
                images: Array.isArray(entry.images)
                    ? entry.images
                          .map(asRecord)
                          .filter(
                              (img): img is Record<string, unknown> =>
                                  img !== undefined,
                          )
                    : [],
                language: stringField(entry, "language"),
                metadata: asRecord(entry.metadata),
                nextSelector: stringField(entry, "nextSelector"),
                parseStatus: stringField(entry, "parseStatus"),
                path: stringField(entry, "path"),
                truncated: entry.truncated === true,
            }));
    }
    const argRecord = asRecord(args);
    return [
        {
            content: stringField(record, "content") ?? "",
            error: asRecord(record.error),
            images: Array.isArray(record.images)
                ? record.images
                      .map(asRecord)
                      .filter(
                          (img): img is Record<string, unknown> =>
                              img !== undefined,
                      )
                : [],
            language: stringField(record, "language"),
            metadata: asRecord(record.metadata),
            nextSelector: stringField(record, "nextSelector"),
            parseStatus: stringField(record, "parseStatus"),
            path:
                argRecord === undefined
                    ? undefined
                    : stringField(argRecord, "path"),
            truncated: record.truncated === true,
        },
    ];
}

function renderImageRows(
    path: string | undefined,
    images: readonly Record<string, unknown>[],
): string[] {
    const displayPath = path ?? "?";
    return images.map((image) => {
        const mediaType = stringField(image, "mediaType") ?? "image";
        const width = numberField(image, "width");
        const height = numberField(image, "height");
        const bytes = numberField(image, "bytes");
        const page = numberField(image, "page");
        const label = stringField(image, "label");
        return [
            displayPath,
            page !== undefined ? `page ${page}` : label,
            mediaType,
            width !== undefined && height !== undefined
                ? `${width}x${height}`
                : undefined,
            bytes === undefined ? undefined : formatBytes(bytes),
            image.resized === true ? "resized" : undefined,
        ]
            .filter((item): item is string => item !== undefined)
            .join(" · ");
    });
}

function renderReadErrorRow(
    path: string | undefined,
    error: Record<string, unknown>,
): string {
    const code = stringField(error, "code") ?? "file.readFailed";
    const message = stringField(error, "message");
    return `${path ?? "?"} · ${code}${message === undefined ? "" : `: ${message}`}`;
}

function renderMetadataRow(
    path: string | undefined,
    metadata: Record<string, unknown>,
): string {
    const displayPath = path ?? "?";
    if (metadata.exists === false) return `${displayPath} · missing`;
    const type = stringField(metadata, "type") ?? "unknown";
    const target = stringField(metadata, "targetType");
    const size = numberField(metadata, "sizeBytes");
    const mode = numberField(metadata, "mode");
    const mediaType = stringField(metadata, "mediaType");
    const width = numberField(metadata, "width");
    const height = numberField(metadata, "height");
    const pageCount = numberField(metadata, "pageCount");
    return [
        displayPath,
        type === "symlink" && target !== undefined ? `symlink→${target}` : type,
        mediaType,
        width !== undefined && height !== undefined
            ? `${width}x${height}`
            : undefined,
        pageCount === undefined ? undefined : `${pageCount} pages`,
        size === undefined ? undefined : formatBytes(size),
        mode === undefined ? undefined : `0${mode.toString(8).slice(-3)}`,
    ]
        .filter((item): item is string => item !== undefined)
        .join(" · ");
}

function highlightNumberedContent(
    content: string,
    language: string | undefined,
    theme: PiThemeLike,
): string[] {
    if (content.length === 0) return [];
    const parsed = content.split("\n").map((line) => {
        const match = line.match(/^(\d+):(.*)$/u);
        return match === null
            ? { code: line, line: undefined }
            : { code: match[2]!, line: match[1]! };
    });
    const resolvedLanguage =
        language === undefined || language === "text" ? undefined : language;
    const highlighted =
        resolvedLanguage === undefined
            ? parsed.map((entry) =>
                  style(theme, "toolOutput", entry.code.replace(/\t/gu, "   ")),
              )
            : highlightCode(
                  parsed
                      .map((entry) => entry.code.replace(/\t/gu, "   "))
                      .join("\n"),
                  resolvedLanguage,
              );
    const width = Math.max(
        1,
        ...parsed.map((entry) => entry.line?.length ?? 0),
    );
    return highlighted.map((line, index) => {
        const lineNumber = parsed[index]?.line;
        return lineNumber === undefined
            ? line
            : `${style(theme, "muted", lineNumber.padStart(width, " "))} ${line}`;
    });
}

function renderReadWarnings(
    section: FileReadSection,
    theme: PiThemeLike,
): string[] {
    const lines: string[] = [];
    if (section.nextSelector !== undefined)
        lines.push(
            style(
                theme,
                "warning",
                `[More available: selector ${section.nextSelector}]`,
            ),
        );
    else if (section.truncated)
        lines.push(style(theme, "warning", "[Truncated]"));
    if (section.parseStatus === "partial")
        lines.push(style(theme, "warning", "[Partial parse]"));
    return lines;
}
