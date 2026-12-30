import type { Thread } from "./domain/Core.js";

const CROCKFORD_ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";

const SID_PATTERN = /^[a-z0-9]{8}$/u;
const ROOT_HIDDEN_SEGMENT_PATTERN = /^\.(?:era|side|auto)-[1-9]\d*$/u;
const CHILD_SEGMENT_PATTERN = /^[a-z0-9][a-z0-9_-]{0,47}$/u;

export interface ParsedThreadPath {
    readonly sid: string;
    readonly rootSegment: string;
    readonly childSegments: readonly string[];
}

export function generateSid(randomBytes?: Uint8Array): string {
    const bytes =
        randomBytes ??
        (() => {
            const buf = new Uint8Array(8);
            if (typeof globalThis.crypto?.getRandomValues === "function") {
                globalThis.crypto.getRandomValues(buf);
            } else {
                for (let i = 0; i < 8; i++) buf[i] = Math.floor(Math.random() * 256);
            }
            return buf;
        })();
    let out = "";
    for (let i = 0; i < 8; i++) {
        out += CROCKFORD_ALPHABET[(bytes[i] ?? 0) & 31];
    }
    return out;
}

function isValidSid(sid: string): boolean {
    return SID_PATTERN.test(sid);
}

function isHiddenSegment(segment: string): boolean {
    return ROOT_HIDDEN_SEGMENT_PATTERN.test(segment);
}

function isValidRootSegment(segment: string): boolean {
    return segment === "main" || isHiddenSegment(segment);
}

function isValidChildSegment(segment: string): boolean {
    return CHILD_SEGMENT_PATTERN.test(segment);
}

export function slugifySegment(raw: string, fallback = "worker"): string {
    const cleaned = raw
        .trim()
        .toLowerCase()
        .replace(/[^a-z0-9_-]+/gu, "-")
        .replace(/^[-_.]+|[-_]+$/gu, "")
        .slice(0, 48);
    if (cleaned.length > 0 && isValidChildSegment(cleaned)) return cleaned;
    return isValidChildSegment(fallback) ? fallback : "worker";
}

function formatThreadPath(parsed: ParsedThreadPath): string {
    const parts = [parsed.sid, parsed.rootSegment, ...parsed.childSegments];
    return `/${parts.join("/")}`;
}

export function parseThreadPath(path: string): ParsedThreadPath | undefined {
    const trimmed = path.trim();
    if (!trimmed.startsWith("/")) return undefined;
    const rawParts = trimmed.slice(1).split("/");
    if (rawParts.length < 2) return undefined;
    const [sid, rootSegment, ...childSegments] = rawParts;
    if (!sid || !isValidSid(sid)) return undefined;
    if (!rootSegment || !isValidRootSegment(rootSegment)) return undefined;
    for (const seg of childSegments) {
        if (!isValidChildSegment(seg)) return undefined;
    }
    return { sid, rootSegment, childSegments };
}

export function resolveThreadPath(
    thread: Pick<Thread, "id" | "sessionId" | "parentThreadId" | "segment">,
    byId: ReadonlyMap<string, Pick<Thread, "id" | "sessionId" | "parentThreadId" | "segment">>,
): string {
    const chain: string[] = [];
    const seen = new Set<string>();
    let current: Pick<Thread, "id" | "sessionId" | "parentThreadId" | "segment"> = thread;
    while (true) {
        if (seen.has(current.id)) {
            throw new Error(`Cycle detected in thread ancestry at ${current.id}`);
        }
        if (current.sessionId !== thread.sessionId) {
            throw new Error(`Cross-session ancestry mismatch at ${current.id}`);
        }
        seen.add(current.id);
        chain.push(current.segment);
        if (!current.parentThreadId) break;
        const parent = byId.get(current.parentThreadId);
        if (!parent) {
            throw new Error(`Dangling parentThreadId ${current.parentThreadId} on ${current.id}`);
        }
        current = parent;
    }
    chain.reverse();
    return `/${thread.sessionId}/${chain.join("/")}`;
}

export function resolveRelativeAddress(currentPath: string, ref: string): string | undefined {
    const target = ref.trim();
    if (!target) return undefined;
    if (target.startsWith("/")) {
        const parsed = parseThreadPath(target);
        return parsed ? formatThreadPath(parsed) : undefined;
    }
    const base = parseThreadPath(currentPath);
    if (!base) return undefined;
    if (target === "." || target === "self") {
        return formatThreadPath(base);
    }
    if (target === "main") {
        return formatThreadPath({ sid: base.sid, rootSegment: "main", childSegments: [] });
    }
    if (target === "parent" || target === "..") {
        if (base.childSegments.length === 0) return undefined;
        return formatThreadPath({
            sid: base.sid,
            rootSegment: base.rootSegment,
            childSegments: base.childSegments.slice(0, -1),
        });
    }
    const segments = target.split("/");
    const nextChildren = [...base.childSegments];
    for (const seg of segments) {
        if (!seg) return undefined;
        if (seg === ".") continue;
        if (seg === "..") {
            if (nextChildren.length === 0) return undefined;
            nextChildren.pop();
            continue;
        }
        if (!isValidChildSegment(seg)) return undefined;
        nextChildren.push(seg);
    }
    return formatThreadPath({
        sid: base.sid,
        rootSegment: base.rootSegment,
        childSegments: nextChildren,
    });
}
