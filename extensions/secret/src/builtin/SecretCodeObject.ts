import { isAbsolute, resolve } from "node:path";

import type { ExtensionJsonValue } from "@portable-devshell/extension";
import type {
    CodeObjectBinding,
    CodeObjectInvocationContext,
} from "@portable-devshell/extension/code";

import {
    parseSshSpec,
    requireSecretStore,
} from "./command/SecretStoreArgs.js";
import { scanSecrets } from "./scan/SecretScan.js";

export function createSecretCodeObject(): CodeObjectBinding {
    return {
        invoke: async (
            method: string,
            input: ExtensionJsonValue,
            context: CodeObjectInvocationContext,
        ): Promise<ExtensionJsonValue> => {
            context.signal.throwIfAborted();
            if (method === "scan") {
                if (!context.localOwner) {
                    throw new Error(
                        "devshell.secret.scan requires local owner CLI authority.",
                    );
                }
                const args = asRecord(input);
                const directory = optionalString(args, "directory") ?? ".";
                let cwd: string;
                if (isAbsolute(directory)) {
                    cwd = resolve(directory);
                } else if (context.workingDirectory !== undefined) {
                    cwd = resolve(context.workingDirectory, directory);
                } else if (context.workspace !== undefined) {
                    cwd = resolve(context.workspace, directory);
                } else {
                    throw new TypeError(
                        "devshell.secret.scan requires an absolute directory or a bound workingDirectory.",
                    );
                }
                const glob = optionalString(args, "glob");
                const limit =
                    typeof args.limit === "number" ? args.limit : undefined;
                return (await scanSecrets({
                    cwd,
                    ...(glob === undefined ? {} : { glob }),
                    ...(limit === undefined ? {} : { limit }),
                    signal: context.signal,
                })) as unknown as ExtensionJsonValue;
            }

            const store = requireSecretStore(context.secretStore);
            const args = asRecord(input);
            const ctxId =
                context.ctxId ??
                (context.localOwner ? optionalString(args, "ctxId") : undefined);
            if (ctxId === undefined) {
                throw new Error(
                    "secret.contextRequired: Context-scoped secret operations require an active ctxId.",
                );
            }

            if (method === "list") {
                return await store({ ctxId, op: "list" });
            }
            if (method === "delete") {
                const key = requireString(args, "key");
                return await store({ ctxId, key, op: "delete" });
            }
            if (method === "setFromFile") {
                const key = requireString(args, "key");
                const sshRaw = optionalString(args, "ssh");
                const path = optionalString(args, "path");
                const target = await resolveCodeTarget(
                    context,
                    optionalString(args, "instance"),
                );
                const ssh = sshRaw === undefined ? undefined : parseSshSpec(sshRaw);
                return await store({
                    ctxId,
                    ...(context.instance === undefined
                        ? {}
                        : { entryInstance: context.instance }),
                    instance: target.instance,
                    key,
                    ...(args.once === true ? { once: true } : {}),
                    op: "setFromFile",
                    ...(path === undefined ? {} : { path }),
                    ...(ssh === undefined
                        ? {}
                        : { ssh: { host: ssh.host, remotePath: ssh.remotePath } }),
                    ...(typeof args.ttlSec === "number" ? { ttlSec: args.ttlSec } : {}),
                    ...(target.workspace === undefined
                        ? {}
                        : { workspace: target.workspace }),
                });
            }
            if (method === "putToFile") {
                const key = requireString(args, "key");
                const sshRaw = optionalString(args, "ssh");
                const path = optionalString(args, "path");
                const target = await resolveCodeTarget(
                    context,
                    optionalString(args, "instance"),
                );
                const ssh = sshRaw === undefined ? undefined : parseSshSpec(sshRaw);
                return await store({
                    ctxId,
                    ...(context.instance === undefined
                        ? {}
                        : { entryInstance: context.instance }),
                    instance: target.instance,
                    key,
                    op: "putToFile",
                    ...(args.overwrite === true ? { overwrite: true } : {}),
                    ...(path === undefined ? {} : { path }),
                    ...(ssh === undefined
                        ? {}
                        : { ssh: { host: ssh.host, remotePath: ssh.remotePath } }),
                    ...(target.workspace === undefined
                        ? {}
                        : { workspace: target.workspace }),
                });
            }
            throw new TypeError(`Unknown secret method: ${method}`);
        },
    };
}

async function resolveCodeTarget(
    context: CodeObjectInvocationContext,
    requestedInstance?: string,
): Promise<{ instance: string; workspace?: string }> {
    if (requestedInstance !== undefined && requestedInstance !== context.instance) {
        const resolved = await context.resolveInstanceTarget?.(requestedInstance, {
            autoAttach: true,
        });
        if (resolved !== undefined) return resolved;
        if (context.localOwner) return { instance: requestedInstance };
        throw new Error(
            `Target instance ${requestedInstance} is not authorized or unavailable.`,
        );
    }
    if (context.instance === undefined) {
        throw new TypeError("Secret file operation requires an instance.");
    }
    return {
        instance: context.instance,
        ...(context.workspace === undefined ? {} : { workspace: context.workspace }),
    };
}

function asRecord(value: ExtensionJsonValue): Record<string, ExtensionJsonValue> {
    if (typeof value === "object" && value !== null && !Array.isArray(value))
        return value;
    throw new TypeError("Arguments must be a JSON object.");
}

function requireString(
    record: Record<string, ExtensionJsonValue>,
    key: string,
): string {
    const value = optionalString(record, key);
    if (value === undefined) {
        throw new TypeError(`Argument ${key} must be a non-empty string.`);
    }
    return value;
}

function optionalString(
    record: Record<string, ExtensionJsonValue>,
    key: string,
): string | undefined {
    const value = record[key];
    return typeof value === "string" && value.length > 0 ? value : undefined;
}
