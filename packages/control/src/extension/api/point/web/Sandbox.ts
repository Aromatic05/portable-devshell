import { lstat } from "node:fs/promises";
import { Fs, Input } from "@portable-devshell/shared";
import type { ExtensionJsonValue, ExtensionPointDeclaration } from "@portable-devshell/extension";
import {
    applications,
    pages,
    type WebApplicationBinding,
    type WebPageBinding,
    type WebPageRequest,
    type WebPageSnapshot,
} from "@portable-devshell/extension/web";

import type {
    ExtensionPointDefinition,
    ExtensionPointSandboxBridge,
    ExtensionPointValidationContext,
} from "../../../registration/PointRegistry.js";
import type { ExtensionSandboxPointCodec } from "../../../sandbox/bridge/PointCodec.js";
import { createPageSandboxSupport, parseTitledPointDeclaration } from "../PageService.js";

const webPageSandbox = createPageSandboxSupport<
    WebPageRequest,
    Parameters<WebPageBinding>[1],
    WebPageSnapshot
>({
    idField: "rowId",
    includeLocalOwnerInWireContext: false,
    label: "Web",
    pointId: pages.id,
});

export const webPagesSandboxCodec = webPageSandbox.codec;
export const createWebPageSandboxBinding = webPageSandbox.createBinding;

export const webApplicationsExtensionPointDefinition: ExtensionPointDefinition = Object.freeze({
    createSandboxBinding: createWebApplicationSandboxBinding,
    id: applications.id,
    parseDeclaration: (declaration: ExtensionPointDeclaration) =>
        parseTitledPointDeclaration(declaration, applications.id),
    validateBinding: validateWebApplicationBinding,
    async validateBindingResources(binding: unknown, context: ExtensionPointValidationContext) {
        const source = (binding as WebApplicationBinding).source;
        if (source.kind !== "files") return;
        const directory = Fs.resolveContained(
            context.codeDirectory,
            source.directory,
            "Web application directory",
            "the Extension code directory",
        );
        const info = await lstat(directory).catch(() => undefined);
        if (info === undefined || !info.isDirectory() || info.isSymbolicLink()) {
            throw new TypeError(
                `Extension ${context.extensionId} web.applications/${context.id} files source is not a plain directory.`,
            );
        }
    },
});

export const webPagesExtensionPointDefinition: ExtensionPointDefinition = Object.freeze({
    createSandboxBinding: createWebPageSandboxBinding,
    id: pages.id,
    parseDeclaration: (declaration: ExtensionPointDeclaration) =>
        parseTitledPointDeclaration(declaration, pages.id),
    validateBinding: validateWebPageBinding,
});
export function validateWebPageBinding(
    value: unknown,
    context: ExtensionPointValidationContext,
): asserts value is WebPageBinding {
    webPageSandbox.validateBinding(value, context);
}

export const webApplicationsSandboxCodec: ExtensionSandboxPointCodec = Object.freeze({
    describeBinding(
        binding: unknown,
        context: ExtensionPointValidationContext,
    ): ExtensionJsonValue {
        validateWebApplicationBinding(binding, context);
        return binding.source.kind === "files"
            ? Object.freeze({ directory: binding.source.directory, kind: "files" })
            : Object.freeze({ kind: "endpoint" });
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
            throw new TypeError(`Extension Web application ${context.id} is not endpoint-backed.`);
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

export function createWebApplicationSandboxBinding(
    descriptor: ExtensionJsonValue,
    context: ExtensionPointValidationContext,
    bridge: ExtensionPointSandboxBridge,
): WebApplicationBinding {
    const label = `Extension ${context.extensionId} web.applications/${context.id}`;
    const value = Input.record(descriptor, `${label} sandbox descriptor`);
    if (value.kind === "files") {
        if (Object.keys(value).some((key) => key !== "directory" && key !== "kind")) {
            throw new TypeError(`${label} files descriptor has unknown fields.`);
        }
        if (typeof value.directory !== "string" || value.directory.length === 0) {
            throw new TypeError(`${label} files descriptor directory is invalid.`);
        }
        return Object.freeze({
            source: Object.freeze({ directory: value.directory, kind: "files" as const }),
        });
    }
    if (value.kind === "endpoint" && Object.keys(value).every((key) => key === "kind")) {
        return Object.freeze({
            source: Object.freeze({
                kind: "endpoint" as const,
                resolve: async () => {
                    const resolved = await bridge.invokeBinding(
                        applications.id,
                        context.id,
                        undefined,
                        {
                            timeoutLabel: "Web application endpoint resolution",
                        },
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
    throw new TypeError(`${label} sandbox descriptor is invalid.`);
}

export function validateWebApplicationBinding(
    value: unknown,
    context: ExtensionPointValidationContext,
): asserts value is WebApplicationBinding {
    const label = `Extension ${context.extensionId} web.applications/${context.id}`;
    if (!Input.isRecord(value) || !Input.isRecord(value.source)) {
        throw new TypeError(`${label} binding must provide source.`);
    }
    const source = value.source;
    if (source.kind === "files") {
        if (Object.keys(source).some((key) => key !== "directory" && key !== "kind")) {
            throw new TypeError(`${label} files source has unknown fields.`);
        }
        if (typeof source.directory !== "string" || source.directory.length === 0) {
            throw new TypeError(`${label} files directory must be non-empty.`);
        }
        return;
    }
    if (source.kind === "endpoint") {
        if (Object.keys(source).some((key) => key !== "kind" && key !== "resolve")) {
            throw new TypeError(`${label} endpoint source has unknown fields.`);
        }
        if (typeof source.resolve !== "function") {
            throw new TypeError(`${label} endpoint source must provide resolve().`);
        }
        return;
    }
    throw new TypeError(`${label} source kind is invalid.`);
}
