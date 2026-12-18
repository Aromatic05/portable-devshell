import type { JsonValue } from "../types/Json.js";

export interface JsonFormatLimits {
    depth: number;
    formattedLength: number;
    nodes: number;
    stringLength: number;
}

const JSON_DETAIL_LIMITS: JsonFormatLimits = Object.freeze({
    depth: 32,
    formattedLength: 200_000,
    nodes: 1_000,
    stringLength: 100_000,
});

const JSON_SEARCH_LIMITS: JsonFormatLimits = Object.freeze({
    depth: 8,
    formattedLength: 16_384,
    nodes: 100,
    stringLength: 4_096,
});

const TRUNCATION = "… [truncated]";

class BoundedFormatWriter {
    readonly #parts: string[] = [];
    #length = 0;
    #remainingNodes: number;
    #stopped = false;

    constructor(private readonly limits: JsonFormatLimits) {
        this.#remainingNodes = limits.nodes;
    }

    write(value: JsonValue, depth: number, label: string | undefined): void {
        if (this.#stopped) return;
        if (this.#remainingNodes <= 0) return this.stop(depth, "node budget");
        this.#remainingNodes -= 1;
        const indent = "  ".repeat(Math.min(depth, this.limits.depth));
        const prefix = label === undefined ? "" : `${indent}${label}:`;
        if (depth >= this.limits.depth) {
            this.append(`${prefix}${label === undefined ? "" : " "}${TRUNCATION} (max depth)`);
            return;
        }
        if (typeof value === "string") {
            const limited =
                value.length <= this.limits.stringLength
                    ? value
                    : `${value.slice(0, Math.max(0, this.limits.stringLength - TRUNCATION.length))}${TRUNCATION}`;
            const lines = limited.split(/\r?\n/u);
            if (lines.length === 1) {
                this.append(`${prefix}${label === undefined ? "" : " "}${limited}`);
                return;
            }
            this.append(prefix);
            for (const line of lines) if (!this.append(`${indent}  ${line}`)) return;
            return;
        }
        if (value === null || typeof value === "boolean" || typeof value === "number") {
            this.append(`${prefix}${label === undefined ? "" : " "}${String(value)}`);
            return;
        }
        this.append(prefix);
        const entries = Array.isArray(value)
            ? value.map((entry, index) => [`[${index}]`, entry] as const)
            : Object.entries(value);
        for (const [key, entry] of entries) {
            if (this.#stopped || this.#remainingNodes <= 0)
                return this.stop(depth + 1, "node budget");
            this.write(entry, depth + 1, key);
        }
    }

    result(): string {
        return this.#parts.join("\n");
    }

    private append(line: string): boolean {
        if (this.#stopped) return false;
        const separator = this.#parts.length === 0 ? 0 : 1;
        const available = this.limits.formattedLength - this.#length - separator;
        if (available <= 0) {
            this.#stopped = true;
            return false;
        }
        const output =
            line.length <= available
                ? line
                : TRUNCATION.length <= available
                  ? `${line.slice(0, Math.max(0, available - TRUNCATION.length))}${TRUNCATION}`
                  : TRUNCATION.slice(0, available);
        this.#parts.push(output);
        this.#length += separator + output.length;
        if (output !== line) this.#stopped = true;
        return !this.#stopped;
    }

    private stop(depth: number, reason: string): void {
        if (this.#stopped) return;
        this.append(`${"  ".repeat(Math.min(depth, this.limits.depth))}${TRUNCATION} (${reason})`);
        this.#stopped = true;
    }
}

export const Format = Object.freeze({
    jsonDetailLimits: JSON_DETAIL_LIMITS,
    jsonSearchLimits: JSON_SEARCH_LIMITS,
    bytes(value: number | undefined, unavailable = "Unavailable"): string {
        if (value === undefined || !Number.isFinite(value) || value < 0) return unavailable;
        const units = ["B", "KiB", "MiB", "GiB", "TiB"];
        const unit = Math.min(
            Math.floor(Math.log(Math.max(value, 1)) / Math.log(1024)),
            units.length - 1,
        );
        const amount = value / 1024 ** unit;
        const digits = amount >= 100 || unit === 0 ? 0 : amount >= 10 ? 1 : 2;
        return `${amount.toFixed(digits).replace(/\.0+$/u, "")} ${units[unit]}`;
    },
    clamp(value: number, min: number, max: number): number {
        return Math.min(Math.max(value, min), max);
    },
    dedupeStrings(values: readonly string[]): string[] {
        return [...new Set(values)];
    },
    duration(seconds: number | undefined, unavailable = "Unavailable"): string {
        if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return unavailable;
        if (seconds < 60) return `${Math.floor(seconds)}s`;
        if (seconds < 3_600) return `${Math.floor(seconds / 60)}m`;
        if (seconds < 86_400)
            return `${Math.floor(seconds / 3_600)}h ${Math.floor((seconds % 3_600) / 60)}m`;
        return `${Math.floor(seconds / 86_400)}d ${Math.floor((seconds % 86_400) / 3_600)}h`;
    },
    earlier(left: string | undefined, right: string | undefined): string {
        if (left === undefined) return right ?? "";
        if (right === undefined) return left;
        return left.localeCompare(right) <= 0 ? left : right;
    },
    json(value: JsonValue, limits: JsonFormatLimits = JSON_DETAIL_LIMITS): string {
        const writer = new BoundedFormatWriter(limits);
        writer.write(value, 0, undefined);
        return writer.result();
    },
    jsonSummary(value: JsonValue, maxLength = 80): string {
        const normalized = Format.json(value, {
            ...JSON_SEARCH_LIMITS,
            formattedLength: Math.max(maxLength * 4, 512),
        })
            .replace(/\s+/gu, " ")
            .trim();
        return normalized.length <= maxLength
            ? normalized
            : `${normalized.slice(0, Math.max(0, maxLength - 1))}…`;
    },
    later(left: string | undefined, right: string | undefined): string {
        if (left === undefined) return right ?? "";
        if (right === undefined) return left;
        return left.localeCompare(right) >= 0 ? left : right;
    },
    parseJsonFallback(value: string | undefined): JsonValue {
        if (value === undefined || value.length === 0) return "-";
        try {
            return JSON.parse(value) as JsonValue;
        } catch {
            return value;
        }
    },
    percent(value: number | undefined, unavailable = "Unavailable"): string {
        if (value === undefined || !Number.isFinite(value) || value < 0) return unavailable;
        return `${value % 1 === 0 ? value : value.toFixed(1)}%`;
    },
    quoteArg(value: string): string {
        return `'${value.replaceAll("'", "'\\''")}'`;
    },
    relativeTime(value: string, now = Date.now()): string {
        const timestamp = Date.parse(value);
        if (Number.isNaN(timestamp)) return "Unknown time";
        const seconds = Math.max(0, Math.floor((now - timestamp) / 1_000));
        if (seconds < 60) return "just now";
        if (seconds < 3_600) return `${Math.floor(seconds / 60)}m ago`;
        if (seconds < 86_400) return `${Math.floor(seconds / 3_600)}h ago`;
        return `${Math.floor(seconds / 86_400)}d ago`;
    },
    shortId(id: string, length = 8): string {
        return id.length <= length ? id : id.slice(0, length);
    },
    workspaceName(workspace: string | undefined): string {
        if (workspace === undefined || workspace.length === 0) return "-";
        const normalized = workspace.replace(/[\\/]+$/u, "");
        if (normalized.length === 0) return workspace;
        return normalized.split(/[\\/]/u).at(-1) || workspace;
    },
});
