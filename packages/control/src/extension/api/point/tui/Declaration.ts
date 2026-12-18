import type { ExtensionPointDeclaration } from "@portable-devshell/extension";
import { pages } from "@portable-devshell/extension/tui";
import type { ExtensionPointDefinition } from "../../../registration/PointRegistry.js";
import { parseTitledPointDeclaration } from "../PageService.js";
import { createTuiPageSandboxBinding, validateTuiPageBinding } from "./Sandbox.js";

export const tuiPagesExtensionPointDefinition: ExtensionPointDefinition = Object.freeze({
    createSandboxBinding: createTuiPageSandboxBinding,
    id: pages.id,
    parseDeclaration: (declaration: ExtensionPointDeclaration) =>
        parseTitledPointDeclaration(declaration, pages.id),
    validateBinding: validateTuiPageBinding,
});
