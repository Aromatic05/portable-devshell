import { lstat } from "node:fs/promises";
import { Fs } from "@portable-devshell/shared";
import type { ExtensionPointDeclaration } from "@portable-devshell/extension";
import { applications, pages, type WebApplicationBinding } from "@portable-devshell/extension/web";

import type {
    ExtensionPointDefinition,
    ExtensionPointValidationContext,
} from "../../../registration/PointRegistry.js";
import { parseTitledPointDeclaration } from "../PageService.js";
import {
    createWebApplicationSandboxBinding,
    createWebPageSandboxBinding,
    validateWebApplicationBinding,
    validateWebPageBinding,
} from "./Sandbox.js";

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
