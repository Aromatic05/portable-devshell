import type { ExtensionJsonValue } from "@portable-devshell/extension";
import {
    applications,
    pages,
    type WebApplicationBinding,
    type WebPageBinding,
    type WebPageRequest,
    type WebPageSnapshot,
} from "@portable-devshell/extension/web";

import type {
    ExtensionPointSandboxBridge,
    ExtensionPointSandboxInvocationContext,
    ExtensionPointValidationContext,
} from "../../../registration/PointRegistry.js";
import type { ExtensionSandboxPointCodec } from "../../../sandbox/bridge/PointCodec.js";

export const webApplicationsSandboxCodec: ExtensionSandboxPointCodec =
    Object.freeze({
        describeBinding(
            binding: unknown,
            context: ExtensionPointValidationContext,
        ): ExtensionJsonValue {
            validateWebApplicationBinding(binding, context);
            if (binding.source.kind === "files") {
                return Object.freeze({
                    directory: binding.source.directory,
                    kind: "files",
                });
            }
            return Object.freeze({ kind: "endpoint" });
        },
        id: applications.id,
        async invokeBinding(
            binding: unknown,
            input: ExtensionJsonValue | undefined,
            _signal: AbortSignal,
            context: ExtensionPointValidationContext,
        ): Promise<unknown> {
            validateWebApplicationBinding(binding, context);
            if (input !== undefined) {
                throw new TypeError(
                    `Extension ${context.extensionId} web.applications/${context.id} sandbox invocation takes no input.`,
                );
            }
            if (binding.source.kind !== "endpoint") {
                throw new TypeError(
                    `Extension Web application ${context.id} is not endpoint-backed.`,
                );
            }
            const upstream = await binding.source.resolve();
            if (upstream !== undefined && !(upstream instanceof URL)) {
                throw new TypeError(
                    "Extension Web application endpoint resolve() must return a URL or undefined.",
                );
            }
            return upstream?.href;
        },
    });

export const webPagesSandboxCodec: ExtensionSandboxPointCodec = Object.freeze({
    describeBinding(
        binding: unknown,
        context: ExtensionPointValidationContext,
    ): ExtensionJsonValue {
        validateWebPageBinding(binding, context);
        return Object.freeze({ kind: "page" });
    },
    id: pages.id,
    async invokeBinding(
        binding: unknown,
        input: ExtensionJsonValue | undefined,
        signal: AbortSignal,
        context: ExtensionPointSandboxInvocationContext,
    ): Promise<unknown> {
        validateWebPageBinding(binding, context);
        const value = readRecord(input, "Web page invocation");
        const request = readWebPageRequest(value.request);
        const invocation = readRecord(
            value.context,
            "Web page invocation context",
        );
        return await binding(request, {
            requestId: readString(invocation.requestId, "requestId"),
            signal,
        });
    },
});

export function createWebApplicationSandboxBinding(
    descriptor: ExtensionJsonValue,
    context: ExtensionPointValidationContext,
    bridge: ExtensionPointSandboxBridge,
): WebApplicationBinding {
    const value = readRecord(
        descriptor,
        `Extension ${context.extensionId} web.applications/${context.id} sandbox descriptor`,
    );
    if (value.kind === "files") {
        if (
            Object.keys(value).some(
                (key) => key !== "directory" && key !== "kind",
            )
        ) {
            throw new TypeError(
                `Extension ${context.extensionId} web.applications/${context.id} files descriptor has unknown fields.`,
            );
        }
        if (
            typeof value.directory !== "string" ||
            value.directory.length === 0
        ) {
            throw new TypeError(
                `Extension ${context.extensionId} web.applications/${context.id} files descriptor directory is invalid.`,
            );
        }
        return Object.freeze({
            source: Object.freeze({
                directory: value.directory,
                kind: "files" as const,
            }),
        });
    }
    if (
        value.kind === "endpoint" &&
        Object.keys(value).every((key) => key === "kind")
    ) {
        return Object.freeze({
            source: Object.freeze({
                kind: "endpoint" as const,
                resolve: async () => {
                    const resolved = await bridge.invokeBinding(
                        applications.id,
                        context.id,
                        undefined,
                        { timeoutLabel: "Web application endpoint resolution" },
                    );
                    if (resolved === undefined) return undefined;
                    if (typeof resolved !== "string") {
                        throw new TypeError(
                            "Extension sandbox Web application endpoint returned a non-string URL.",
                        );
                    }
                    return new URL(resolved);
                },
            }),
        });
    }
    throw new TypeError(
        `Extension ${context.extensionId} web.applications/${context.id} sandbox descriptor is invalid.`,
    );
}

export function createWebPageSandboxBinding(
    descriptor: ExtensionJsonValue,
    context: ExtensionPointValidationContext,
    bridge: ExtensionPointSandboxBridge,
): WebPageBinding {
    const value = readRecord(
        descriptor,
        `Extension ${context.extensionId} web.pages/${context.id} sandbox descriptor`,
    );
    if (
        value.kind !== "page" ||
        Object.keys(value).some((key) => key !== "kind")
    )
        throw new TypeError(
            `Extension ${context.extensionId} web.pages/${context.id} sandbox descriptor is invalid.`,
        );
    return async (request, invocation) =>
        (await bridge.invokeBinding(
            pages.id,
            context.id,
            {
                context: { requestId: invocation.requestId },
                request: request as unknown as ExtensionJsonValue,
            },
            {
                scope: {
                    localOwner: invocation.localOwner === true,
                    requestId: invocation.requestId,
                },
                signal: invocation.signal,
                timeoutLabel: "Web page invocation",
            },
        )) as WebPageSnapshot;
}

export function validateWebApplicationBinding(
    value: unknown,
    context: ExtensionPointValidationContext,
): asserts value is WebApplicationBinding {
    validateWebApplicationSourceBinding(value, context);
}

export function validateWebPageBinding(
    value: unknown,
    context: ExtensionPointValidationContext,
): asserts value is WebPageBinding {
    if (typeof value !== "function") {
        throw new TypeError(
            `Extension ${context.extensionId} web.pages/${context.id} binding must be a function.`,
        );
    }
}

function validateWebApplicationSourceBinding(
    value: unknown,
    context: ExtensionPointValidationContext,
): asserts value is WebApplicationBinding {
    if (!isRecord(value) || !isRecord(value.source)) {
        throw new TypeError(
            `Extension ${context.extensionId} web.applications/${context.id} binding must provide source.`,
        );
    }
    const source = value.source;
    if (source.kind === "files") {
        if (
            Object.keys(source).some(
                (key) => key !== "directory" && key !== "kind",
            )
        ) {
            throw new TypeError(
                `Extension ${context.extensionId} web.applications/${context.id} files source has unknown fields.`,
            );
        }
        if (
            typeof source.directory !== "string" ||
            source.directory.length === 0
        ) {
            throw new TypeError(
                `Extension ${context.extensionId} web.applications/${context.id} files directory must be non-empty.`,
            );
        }
        return;
    }
    if (source.kind === "endpoint") {
        if (
            Object.keys(source).some(
                (key) => key !== "kind" && key !== "resolve",
            )
        ) {
            throw new TypeError(
                `Extension ${context.extensionId} web.applications/${context.id} endpoint source has unknown fields.`,
            );
        }
        if (typeof source.resolve !== "function") {
            throw new TypeError(
                `Extension ${context.extensionId} web.applications/${context.id} endpoint source must provide resolve().`,
            );
        }
        return;
    }
    throw new TypeError(
        `Extension ${context.extensionId} web.applications/${context.id} source kind is invalid.`,
    );
}

function readWebPageRequest(
    value: ExtensionJsonValue | undefined,
): WebPageRequest {
    const record = readRecord(value, "Web page request");
    if (
        record.kind === "read" &&
        Object.keys(record).every((key) => key === "kind")
    )
        return { kind: "read" };
    if (record.kind === "action") {
        const allowed = new Set(["actionId", "kind", "rowId"]);
        if (Object.keys(record).some((key) => !allowed.has(key)))
            throw new TypeError(
                "Web page action request contains unknown fields.",
            );
        return {
            actionId: readString(record.actionId, "actionId"),
            kind: "action",
            ...(record.rowId === undefined
                ? {}
                : { rowId: readString(record.rowId, "rowId") }),
        };
    }
    throw new TypeError("Web page request kind is invalid.");
}

function readString(
    value: ExtensionJsonValue | undefined,
    label: string,
): string {
    if (typeof value === "string" && value.length > 0) return value;
    throw new TypeError(`${label} must be a non-empty string.`);
}

function readRecord(
    value: unknown,
    label: string,
): Record<string, ExtensionJsonValue> {
    if (typeof value === "object" && value !== null && !Array.isArray(value)) {
        return value as Record<string, ExtensionJsonValue>;
    }
    throw new TypeError(`${label} must be an object.`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}
