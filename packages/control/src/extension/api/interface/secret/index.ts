import type { ExtensionJsonValue } from "@portable-devshell/extension";
import {
    secretRewriteInterfaceOperation,
    type SecretRewriteValue,
} from "@portable-devshell/extension/secret";
import type {
    ToolCallRewriteContext,
    ToolCallRewriteInvocation,
} from "@portable-devshell/extension/toolcall";
import {
    createRemoteError,
    controlErrorCodes,
    type ControlConfig,
} from "@portable-devshell/shared";

import type { ContextSecretStoreApi, PersistentSecretStoreApi } from "../../../../secret/Api.js";

const PASSIVE_MASK_MIN_UTF8_LENGTH = 6;
const PASSIVE_MASK_MIN_BASE64_LENGTH = 8;
const SECRET_PREFIX = `$` + `{SECRET:`;
const SECRET_B64_PREFIX = `$` + `{SECRET_B64:`;

export class ToolCallSecretRewrite {
    readonly #config?: () => ControlConfig;
    readonly #persistentSecrets?: PersistentSecretStoreApi;
    readonly #secrets?: ContextSecretStoreApi;

    constructor(
        config?: () => ControlConfig,
        secrets?: ContextSecretStoreApi,
        persistentSecrets?: PersistentSecretStoreApi,
    ) {
        this.#config = config;
        this.#secrets = secrets;
        this.#persistentSecrets = persistentSecrets;
    }

    scope(extensionId: string | undefined) {
        const used = new Map<string, { entry: SecretRewriteValue; fromContext: boolean }>();
        return Object.freeze({
            context: (
                input: ToolCallRewriteInvocation,
                signal: AbortSignal,
            ): ToolCallRewriteContext =>
                Object.freeze({
                    signal,
                    requestInterface: async (
                        operation: string,
                        requestInput?: ExtensionJsonValue,
                    ): Promise<ExtensionJsonValue | undefined> => {
                        if (
                            extensionId !== "secret" ||
                            operation !== secretRewriteInterfaceOperation
                        ) {
                            throw new TypeError(
                                `Unsupported ToolCall rewrite interface operation for Extension ${extensionId ?? "unknown"}: ${operation}.`,
                            );
                        }
                        const v2 = isV2Request(requestInput);
                        const instanceName = input.value.context.instance;
                        const ctxId = input.value.context.ctxId;
                        const environment =
                            this.#config === undefined
                                ? undefined
                                : this.#environment(instanceName, input.direction === "outbound");
                        if (environment === undefined && this.#secrets === undefined) {
                            throw new Error("ToolCall Secret rewrite interface is unavailable.");
                        }
                        if (input.direction === "inbound") {
                            return this.#handleInbound(
                                input.value.payload,
                                requestInput,
                                ctxId,
                                instanceName,
                                environment,
                                used,
                                v2,
                            );
                        }
                        if (requestInput !== undefined && !v2) {
                            throw new TypeError("outbound Secret rewrite does not accept input.");
                        }
                        return this.#handleOutbound(ctxId, instanceName, environment, used, v2);
                    },
                }),
        });
    }

    #handleInbound(
        payload: ExtensionJsonValue,
        requestInput: ExtensionJsonValue | undefined,
        ctxId: string | undefined,
        instanceName: string,
        environment: Readonly<Record<string, string>> | undefined,
        used: Map<string, { entry: SecretRewriteValue; fromContext: boolean }>,
        v2: boolean,
    ): ExtensionJsonValue {
        const selected = new Map<string, SecretRewriteValue>();
        const onceToConsume: string[] = [];
        let hasUnresolved = false;
        for (const name of readRequestedNames(requestInput)) {
            if (!payloadContainsUnescapedReference(payload, name)) {
                throw new TypeError(
                    `Secret ${name} is not present in the current ToolCall payload.`,
                );
            }
            const fromContext =
                ctxId === undefined
                    ? undefined
                    : this.#secrets?.resolveForRewrite(ctxId, name, instanceName);
            if (fromContext !== undefined) {
                const entry: SecretRewriteValue = Object.freeze({
                    base64: fromContext.base64,
                    ...(fromContext.utf8 === undefined ? {} : { utf8: fromContext.utf8 }),
                });
                used.set(name, { entry, fromContext: true });
                selected.set(name, entry);
                if (
                    fromContext.utf8 === undefined &&
                    payloadContainsUnescapedReference(payload, name, true)
                ) {
                    hasUnresolved = true;
                }
                if (fromContext.once) onceToConsume.push(name);
                continue;
            }
            const fromEnv = environment?.[name];
            if (fromEnv === undefined) {
                hasUnresolved = true;
                continue;
            }
            const entry: SecretRewriteValue = Object.freeze({
                base64: Buffer.from(fromEnv, "utf8").toString("base64"),
                utf8: fromEnv,
            });
            used.set(name, { entry, fromContext: false });
            selected.set(name, entry);
        }
        if (ctxId !== undefined && !hasUnresolved) {
            for (const name of onceToConsume) this.#secrets?.consumeOnce(ctxId, name);
        }
        return formatSecretMap(selected, v2);
    }

    #handleOutbound(
        ctxId: string | undefined,
        instanceName: string,
        environment: Readonly<Record<string, string>> | undefined,
        used: Map<string, { entry: SecretRewriteValue; fromContext: boolean }>,
        v2: boolean,
    ): ExtensionJsonValue {
        const merged = new Map<string, SecretRewriteValue>();
        let redactedIndex = 0;
        const addRedacted = (entry: SecretRewriteValue): void => {
            let maskName: string;
            do {
                maskName = `REDACTED_${redactedIndex++}`;
            } while (merged.has(maskName));
            merged.set(maskName, entry);
        };
        for (const [name, record] of used) {
            merged.set(name, record.entry);
        }
        for (const [name, record] of used) {
            if (record.fromContext) continue;
            const liveEnv = environment?.[name];
            if (liveEnv !== undefined && liveEnv !== record.entry.utf8) {
                addRedacted({
                    base64: Buffer.from(liveEnv, "utf8").toString("base64"),
                    utf8: liveEnv,
                });
            }
        }
        if (ctxId !== undefined && this.#secrets !== undefined) {
            for (const active of this.#secrets.listActiveForMasking(ctxId, instanceName)) {
                if (merged.has(active.key)) continue;
                const filtered = filterMaskEntry(active);
                if (filtered !== undefined) merged.set(active.key, filtered);
            }
        }
        if (this.#persistentSecrets !== undefined) {
            for (const entry of this.#persistentSecrets.listActiveForMasking()) {
                const filtered = filterMaskEntry(entry);
                if (filtered === undefined) continue;
                // Never leak key names for model-hidden or user-only persistent secrets.
                if (entry.metadata.visibility === "model-blind" && !merged.has(entry.key)) {
                    merged.set(entry.key, filtered);
                } else {
                    addRedacted(filtered);
                }
            }
        }
        return formatSecretMap(merged, v2);
    }

    #environment(instanceName: string, allowMissing = false): Readonly<Record<string, string>> {
        const config = this.#config?.();
        if (config === undefined) {
            throw new Error("ToolCall Secret rewrite interface is unavailable.");
        }
        const instance = config.instances.find((candidate) => candidate.name === instanceName);
        if (instance === undefined) {
            if (allowMissing) return Object.freeze({});
            throw createRemoteError({
                code: controlErrorCodes.instanceNotFound,
                details: { instance: instanceName },
                message: `Instance ${instanceName} was not found or is disabled.`,
                retryable: false,
            });
        }
        return Object.freeze({ ...(instance.env ?? {}) });
    }
}

function filterMaskEntry(entry: {
    readonly base64: string;
    readonly utf8?: string;
}): SecretRewriteValue | undefined {
    const utf8 =
        entry.utf8 !== undefined && entry.utf8.length >= PASSIVE_MASK_MIN_UTF8_LENGTH
            ? entry.utf8
            : undefined;
    const base64 = entry.base64.length >= PASSIVE_MASK_MIN_BASE64_LENGTH ? entry.base64 : "";
    if (utf8 === undefined && base64.length === 0) return undefined;
    return { base64, ...(utf8 === undefined ? {} : { utf8 }) };
}

function formatSecretMap(
    entries: Map<string, SecretRewriteValue>,
    v2: boolean,
): ExtensionJsonValue {
    const out: Record<string, ExtensionJsonValue> = {};
    for (const [name, entry] of entries) {
        const value: ExtensionJsonValue | undefined = v2
            ? entry.utf8 === undefined
                ? { base64: entry.base64 }
                : { base64: entry.base64, utf8: entry.utf8 }
            : (entry.utf8 ?? (entry.base64.length > 0 ? { base64: entry.base64 } : undefined));
        if (value !== undefined)
            Object.defineProperty(out, name, {
                configurable: true,
                enumerable: true,
                value,
                writable: true,
            });
    }
    return Object.freeze(out);
}

function isV2Request(input: ExtensionJsonValue | undefined): boolean {
    return (
        typeof input === "object" &&
        input !== null &&
        !Array.isArray(input) &&
        input.format === "v2"
    );
}

function payloadContainsUnescapedReference(
    value: ExtensionJsonValue,
    name: string,
    utf8Only = false,
): boolean {
    const refs = utf8Only
        ? [`${SECRET_PREFIX}${name}}`]
        : [`${SECRET_PREFIX}${name}}`, `${SECRET_B64_PREFIX}${name}}`];
    const stack: ExtensionJsonValue[] = [value];
    while (stack.length > 0) {
        const current = stack.pop()!;
        if (typeof current === "string") {
            for (const ref of refs) {
                let offset = 0;
                while (offset < current.length) {
                    const index = current.indexOf(ref, offset);
                    if (index === -1) break;
                    let slashes = 0;
                    for (
                        let cursor = index - 1;
                        cursor >= 0 && current[cursor] === "\\";
                        cursor -= 1
                    )
                        slashes += 1;
                    if (slashes % 2 === 0) return true;
                    offset = index + ref.length;
                }
            }
            continue;
        }
        if (typeof current !== "object" || current === null) continue;
        stack.push(...(Array.isArray(current) ? current : Object.values(current)));
    }
    return false;
}

function readRequestedNames(input: ExtensionJsonValue | undefined): readonly string[] {
    if (typeof input !== "object" || input === null || Array.isArray(input)) {
        throw new TypeError("inbound Secret rewrite requires referenced secret names.");
    }
    const allowedKeys = new Set(["format", "names"]);
    if (Object.keys(input).some((key) => !allowedKeys.has(key)) || !Array.isArray(input.names)) {
        throw new TypeError("inbound Secret rewrite requires a names array.");
    }
    const names = new Set<string>();
    for (const entry of input.names) {
        if (typeof entry !== "string" || entry.length === 0) {
            throw new TypeError("inbound Secret rewrite names must be non-empty strings.");
        }
        names.add(entry);
    }
    return [...names];
}
