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

import type {
    ContextSecretStoreApi,
    PersistentSecretStoreApi,
} from "../../../../secret/Api.js";

const PASSIVE_MASK_MIN_UTF8_LENGTH = 6;
const PASSIVE_MASK_MIN_BASE64_LENGTH = 8;
const SECRET_PREFIX = `$` + `{SECRET:`;
const SECRET_B64_PREFIX = `$` + `{SECRET_B64:`;

export interface ToolCallSecretRewriteScope {
    context(
        input: ToolCallRewriteInvocation,
        signal: AbortSignal,
    ): ToolCallRewriteContext;
}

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

    scope(extensionId: string | undefined): ToolCallSecretRewriteScope {
        const used = new Map<
            string,
            { entry: SecretRewriteValue; fromContext: boolean }
        >();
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
                                : this.#environment(instanceName);
                        if (environment === undefined && this.#secrets === undefined) {
                            throw new Error(
                                "ToolCall Secret rewrite interface is unavailable.",
                            );
                        }
                        if (input.direction === "inbound") {
                            const names = readRequestedNames(requestInput);
                            const selectedV2: Record<string, ExtensionJsonValue> = {};
                            const selectedV1: Record<string, ExtensionJsonValue> = {};
                            const onceToConsume: string[] = [];
                            for (const name of names) {
                                if (
                                    !payloadContainsUnescapedReference(
                                        input.value.payload,
                                        name,
                                    )
                                ) {
                                    throw new TypeError(
                                        `Secret ${name} is not present in the current ToolCall payload.`,
                                    );
                                }
                                const fromContext =
                                    ctxId === undefined
                                        ? undefined
                                        : this.#secrets?.resolveForRewrite(
                                              ctxId,
                                              name,
                                              instanceName,
                                          );
                                if (fromContext !== undefined) {
                                    const entry: SecretRewriteValue = Object.freeze({
                                        base64: fromContext.base64,
                                        ...(fromContext.utf8 === undefined
                                            ? {}
                                            : { utf8: fromContext.utf8 }),
                                    });
                                    used.set(name, { entry, fromContext: true });
                                    selectedV2[name] = toJsonEntry(entry);
                                    if (entry.utf8 !== undefined) {
                                        selectedV1[name] = entry.utf8;
                                    } else {
                                        selectedV1[name] = { base64: entry.base64 };
                                    }
                                    if (fromContext.once) {
                                        onceToConsume.push(name);
                                    }
                                    continue;
                                }
                                const fromEnv = environment?.[name];
                                if (fromEnv === undefined) continue;
                                const entry: SecretRewriteValue = Object.freeze({
                                    base64: Buffer.from(fromEnv, "utf8").toString("base64"),
                                    utf8: fromEnv,
                                });
                                used.set(name, { entry, fromContext: false });
                                selectedV2[name] = toJsonEntry(entry);
                                selectedV1[name] = fromEnv;
                            }
                            if (ctxId !== undefined) {
                                for (const name of onceToConsume) {
                                    this.#secrets?.consumeOnce(ctxId, name);
                                }
                            }
                            return Object.freeze(v2 ? selectedV2 : selectedV1);
                        }
                        if (requestInput !== undefined && !v2) {
                            throw new TypeError(
                                "outbound Secret rewrite does not accept input.",
                            );
                        }
                        const merged = new Map<string, SecretRewriteValue>();
                        for (const [name, record] of used) {
                            if (record.fromContext) {
                                merged.set(name, record.entry);
                            } else {
                                const liveEnv = environment?.[name];
                                if (liveEnv !== undefined) {
                                    merged.set(name, {
                                        base64: Buffer.from(liveEnv, "utf8").toString("base64"),
                                        utf8: liveEnv,
                                    });
                                }
                            }
                        }
                        if (ctxId !== undefined && this.#secrets !== undefined) {
                            for (const active of this.#secrets.listActiveForMasking(
                                ctxId,
                                instanceName,
                            )) {
                                if (merged.has(active.key)) continue;
                                const utf8 =
                                    active.utf8 !== undefined &&
                                    active.utf8.length >= PASSIVE_MASK_MIN_UTF8_LENGTH
                                        ? active.utf8
                                        : undefined;
                                const base64 =
                                    active.base64.length >= PASSIVE_MASK_MIN_BASE64_LENGTH
                                        ? active.base64
                                        : "";
                                if (utf8 === undefined && base64.length === 0) continue;
                                merged.set(active.key, {
                                    base64,
                                    ...(utf8 === undefined ? {} : { utf8 }),
                                });
                            }
                        }
                        if (this.#persistentSecrets !== undefined) {
                            let redactedIndex = 0;
                            for (const entry of this.#persistentSecrets.listActiveForMasking()) {
                                const utf8 =
                                    entry.utf8 !== undefined &&
                                    entry.utf8.length >= PASSIVE_MASK_MIN_UTF8_LENGTH
                                        ? entry.utf8
                                        : undefined;
                                const base64 =
                                    entry.base64.length >= PASSIVE_MASK_MIN_BASE64_LENGTH
                                        ? entry.base64
                                        : "";
                                if (utf8 === undefined && base64.length === 0) continue;
                                // Never leak key names for model-hidden or user-only persistent secrets.
                                const maskName =
                                    entry.metadata.visibility === "model-blind" &&
                                    !merged.has(entry.key)
                                        ? entry.key
                                        : `REDACTED_${redactedIndex++}`;
                                merged.set(maskName, {
                                    base64,
                                    ...(utf8 === undefined ? {} : { utf8 }),
                                });
                            }
                        }
                        if (v2) {
                            const outV2: Record<string, ExtensionJsonValue> = {};
                            for (const [name, entry] of merged) {
                                outV2[name] = toJsonEntry(entry);
                            }
                            return Object.freeze(outV2);
                        }
                        const outMixed: Record<string, ExtensionJsonValue> = {};
                        for (const [name, entry] of merged) {
                            if (entry.utf8 !== undefined) {
                                outMixed[name] = entry.utf8;
                            } else if (entry.base64.length > 0) {
                                outMixed[name] = { base64: entry.base64 };
                            }
                        }
                        return Object.freeze(outMixed);
                    },
                }),
        });
    }

    #environment(instanceName: string): Readonly<Record<string, string>> {
        const config = this.#config?.();
        if (config === undefined)
            throw new Error(
                "ToolCall Secret rewrite interface is unavailable.",
            );
        const instance = config.instances.find(
            (candidate) => candidate.name === instanceName,
        );
        if (instance === undefined) {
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

function toJsonEntry(entry: SecretRewriteValue): ExtensionJsonValue {
    return entry.utf8 === undefined
        ? { base64: entry.base64 }
        : { base64: entry.base64, utf8: entry.utf8 };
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
): boolean {
    const refs = [`${SECRET_PREFIX}${name}}`, `${SECRET_B64_PREFIX}${name}}`];
    const stack: ExtensionJsonValue[] = [value];
    while (stack.length > 0) {
        const current = stack.pop()!;
        if (typeof current === "string") {
            for (const ref of refs) {
                let index = current.indexOf(ref);
                while (index !== -1) {
                    if (index === 0 || current[index - 1] !== "\\") {
                        return true;
                    }
                    index = current.indexOf(ref, index + ref.length);
                }
            }
            continue;
        }
        if (typeof current !== "object" || current === null) continue;
        if (Array.isArray(current)) stack.push(...current);
        else stack.push(...Object.values(current));
    }
    return false;
}

function readRequestedNames(
    input: ExtensionJsonValue | undefined,
): readonly string[] {
    if (
        typeof input !== "object" ||
        input === null ||
        Array.isArray(input) ||
        !Array.isArray(input.names)
    ) {
        throw new TypeError(
            `${secretRewriteInterfaceOperation} inbound request requires referenced secret names.`,
        );
    }
    const names: string[] = [];
    for (const value of input.names) {
        if (typeof value !== "string" || value.length === 0) {
            throw new TypeError(
                `${secretRewriteInterfaceOperation} names must be non-empty strings.`,
            );
        }
        if (!names.includes(value)) names.push(value);
    }
    return names;
}
