export const SESSION_ID_ALPHABET = "0123456789abcdefghjkmnpqrstvwxyz";
export const SESSION_ID_MIN_LENGTH = 6;
export const SESSION_ID_MAX_LENGTH = 12;

export const SESSION_ID_PATTERN = /^[0-9a-hjkmnp-tv-z]{6,12}$/u;
export const AGENT_SEGMENT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
export const MAIN_AGENT_NAME = "main";
export const RESERVED_AGENT_NAMES: ReadonlySet<string> = new Set(["self", "parent"]);

export interface ParsedAgentPath {
    readonly sid: string;
    readonly segments: readonly string[];
    readonly isMain: boolean;
    readonly parentPath?: string;
    readonly name: string;
}

export function isSessionId(value: string): boolean {
    return SESSION_ID_PATTERN.test(value);
}

export function isAgentSegment(value: string): boolean {
    return AGENT_SEGMENT_PATTERN.test(value);
}

export function generateSessionId(length = 8): string {
    if (
        !Number.isInteger(length) ||
        length < SESSION_ID_MIN_LENGTH ||
        length > SESSION_ID_MAX_LENGTH
    ) {
        throw new RangeError(
            `Session ID length must be an integer between ${SESSION_ID_MIN_LENGTH} and ${SESSION_ID_MAX_LENGTH}.`,
        );
    }

    const bytes = new Uint8Array(length);
    const cryptoApi = globalThis.crypto;
    if (cryptoApi && typeof cryptoApi.getRandomValues === "function") {
        cryptoApi.getRandomValues(bytes);
    } else {
        for (let i = 0; i < length; i += 1) {
            bytes[i] = Math.floor(Math.random() * 256);
        }
    }

    let id = "";
    for (let i = 0; i < length; i += 1) {
        id += SESSION_ID_ALPHABET[bytes[i] & 31];
    }
    return id;
}

export function createMainAgentPath(sid: string): string {
    if (!isSessionId(sid)) {
        throw new Error(
            `Invalid session ID "${sid}". Expected 6-12 lowercase Crockford Base32 characters.`,
        );
    }
    return `/${sid}/${MAIN_AGENT_NAME}`;
}

export function parseAgentPath(path: string): ParsedAgentPath {
    if (typeof path !== "string" || path.length === 0 || path !== path.trim()) {
        throw new Error(`Invalid agent path: "${path}".`);
    }
    if (!path.startsWith("/") || path.endsWith("/")) {
        throw new Error(`Agent path must start with "/" and not end with "/": "${path}".`);
    }

    const parts = path.slice(1).split("/");
    if (parts.length < 2) {
        throw new Error(`Agent path must be formatted as "/<sid>/main[/...]": "${path}".`);
    }

    const [sid, ...segments] = parts;
    if (!isSessionId(sid)) {
        throw new Error(`Invalid session ID in agent path: "${path}".`);
    }
    if (segments[0] !== MAIN_AGENT_NAME) {
        throw new Error(`Agent path must be rooted at "/${sid}/${MAIN_AGENT_NAME}": "${path}".`);
    }
    for (const segment of segments) {
        if (!isAgentSegment(segment)) {
            throw new Error(`Invalid agent segment "${segment}" in path: "${path}".`);
        }
    }

    const isMain = segments.length === 1;
    const name = segments[segments.length - 1];
    if (isMain) {
        return {
            sid,
            segments,
            isMain: true,
            name,
        };
    }

    return {
        sid,
        segments,
        isMain: false,
        parentPath: `/${sid}/${segments.slice(0, -1).join("/")}`,
        name,
    };
}

export function createChildAgentPath(parentPath: string, name: string): string {
    parseAgentPath(parentPath);
    if (!isAgentSegment(name)) {
        throw new Error(
            `Invalid child agent name "${name}". Must start with an alphanumeric character and contain only letters, digits, '.', '_' or '-'.`,
        );
    }
    if (RESERVED_AGENT_NAMES.has(name)) {
        throw new Error(
            `Child agent name "${name}" is reserved because it shadows relative agent references.`,
        );
    }
    return `${parentPath}/${name}`;
}

export function resolveAgentReference(ref: string, callerPath: string): string {
    const caller = parseAgentPath(callerPath);
    const trimmed = ref.trim();
    if (trimmed.length === 0) {
        throw new Error("Agent reference is required.");
    }

    if (trimmed === "self" || trimmed === ".") {
        return callerPath;
    }

    if (trimmed === "parent" || trimmed === "..") {
        if (!caller.parentPath) {
            throw new Error(`Agent "${callerPath}" has no parent.`);
        }
        return caller.parentPath;
    }

    if (trimmed.startsWith("/")) {
        parseAgentPath(trimmed);
        return trimmed;
    }

    const parts = trimmed.split("/");
    for (const part of parts) {
        if (part === ".." || part === ".") {
            throw new Error(
                `Path traversal segment "${part}" is not allowed in agent reference "${ref}".`,
            );
        }
        if (!isAgentSegment(part)) {
            throw new Error(`Invalid agent segment "${part}" in reference "${ref}".`);
        }
    }

    return `${callerPath}/${parts.join("/")}`;
}

export function isPathWithinSession(path: string, sid: string): boolean {
    if (!isSessionId(sid)) {
        return false;
    }
    try {
        return parseAgentPath(path).sid === sid;
    } catch {
        return false;
    }
}

export function isDescendantPath(candidate: string, ancestor: string): boolean {
    try {
        parseAgentPath(candidate);
        parseAgentPath(ancestor);
    } catch {
        return false;
    }
    return candidate.startsWith(`${ancestor}/`);
}
