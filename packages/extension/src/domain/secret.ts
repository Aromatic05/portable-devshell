import type { ExtensionJsonValue } from "../ExtensionCore.js";
import type { ToolCallRewriteContext } from "./toolcall.js";

export type SecretPersistence = "ephemeral" | "persistent";
export type SecretScopeKind = "context" | "extension" | "instance" | "control";
export type SecretVisibility = "model-hidden" | "model-blind" | "user-only";

export interface ExtensionSecretMetadata {
    readonly bytes: number;
    readonly createdAtMs: number;
    readonly expiresAtMs?: number;
    readonly key: string;
    readonly persistence: SecretPersistence;
    readonly scope: string;
    readonly updatedAtMs: number;
    readonly visibility: SecretVisibility;
}

export interface ExtensionSecretValue {
    readonly base64: string;
    readonly key: string;
    readonly metadata: ExtensionSecretMetadata;
    readonly utf8?: string;
}

/**
 * Host-owned persistent Secret capability scoped strictly to the calling
 * Extension's own `extension:<self>` namespace. Read-only for Extension code;
 * never exposes `user-only` secrets, other Extensions' namespaces, or Context
 * secrets.
 */
export interface ExtensionSecretCapability {
    get(key: string): Promise<ExtensionSecretValue | undefined>;
    has(key: string): Promise<boolean>;
    list(): Promise<readonly ExtensionSecretMetadata[]>;
}

/**
 * Builtin Secret's ToolCall rewrite interface. It is invocation-scoped Host
 * state, not a manifest capability or a separately registrable Extension Point.
 */
export const secretRewriteInterfaceOperation = "secret.environment";

export interface SecretRewriteValue {
    readonly base64: string;
    readonly utf8?: string;
}

export async function readSecretEnvironment(
    context: Pick<ToolCallRewriteContext, "requestInterface">,
    names?: readonly string[],
): Promise<Readonly<Record<string, string>>> {
    const request: ExtensionJsonValue | undefined =
        names === undefined ? undefined : { names: [...new Set(names)] };
    const value = await context.requestInterface(
        secretRewriteInterfaceOperation,
        request,
    );
    if (!isRecord(value))
        throw new TypeError(
            "Secret rewrite interface returned an invalid environment.",
        );
    const environment: Record<string, string> = {};
    for (const [name, entry] of Object.entries(value)) {
        if (typeof entry !== "string")
            throw new TypeError(
                `Secret rewrite environment value ${name} must be a string.`,
            );
        environment[name] = entry;
    }
    return Object.freeze(environment);
}

export async function readSecretValues(
    context: Pick<ToolCallRewriteContext, "requestInterface">,
    names?: readonly string[],
): Promise<Readonly<Record<string, SecretRewriteValue>>> {
    const request: ExtensionJsonValue | undefined =
        names === undefined ? undefined : { names: [...new Set(names)] };
    const value = await context.requestInterface(
        secretRewriteInterfaceOperation,
        request,
    );
    if (!isRecord(value))
        throw new TypeError(
            "Secret rewrite interface returned an invalid secret map.",
        );
    const values: Record<string, SecretRewriteValue> = {};
    for (const [name, entry] of Object.entries(value)) {
        if (typeof entry === "string") {
            values[name] = Object.freeze({
                base64: Buffer.from(entry, "utf8").toString("base64"),
                utf8: entry,
            });
            continue;
        }
        if (!isRecord(entry) || typeof entry.base64 !== "string") {
            throw new TypeError(
                `Secret rewrite entry ${name} must include a base64 string.`,
            );
        }
        if (entry.utf8 !== undefined && typeof entry.utf8 !== "string") {
            throw new TypeError(
                `Secret rewrite entry ${name} utf8 field must be a string.`,
            );
        }
        values[name] = Object.freeze({
            base64: entry.base64,
            ...(entry.utf8 === undefined ? {} : { utf8: entry.utf8 }),
        });
    }
    return Object.freeze(values);
}

function isRecord(
    value: ExtensionJsonValue | undefined,
): value is Record<string, ExtensionJsonValue> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
