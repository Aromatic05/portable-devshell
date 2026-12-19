import type { ExtensionPointDeclaration } from "@portable-devshell/extension";
import {
    pages,
    type TuiPageBinding,
    type TuiPageRequest,
    type TuiPageSnapshot,
} from "@portable-devshell/extension/tui";

import type {
    ExtensionPointDefinition,
    ExtensionPointValidationContext,
} from "../../../registration/PointRegistry.js";
import { createPageSandboxSupport, parseTitledPointDeclaration } from "../PageService.js";

export { TuiExtensionPageService } from "./Service.js";
export type { TuiPagePort } from "./Service.js";

const tuiPageSandbox = createPageSandboxSupport<
    TuiPageRequest,
    Parameters<TuiPageBinding>[1],
    TuiPageSnapshot
>({
    idField: "itemId",
    includeLocalOwnerInWireContext: true,
    label: "TUI",
    pointId: pages.id,
});

export const tuiPagesSandboxCodec = tuiPageSandbox.codec;
export const createTuiPageSandboxBinding = tuiPageSandbox.createBinding;

export const tuiPagesExtensionPointDefinition: ExtensionPointDefinition = Object.freeze({
    createSandboxBinding: tuiPageSandbox.createBinding,
    id: pages.id,
    parseDeclaration: (declaration: ExtensionPointDeclaration) =>
        parseTitledPointDeclaration(declaration, pages.id),
    validateBinding: (binding: unknown, context: ExtensionPointValidationContext) =>
        tuiPageSandbox.validateBinding(binding, context),
});
