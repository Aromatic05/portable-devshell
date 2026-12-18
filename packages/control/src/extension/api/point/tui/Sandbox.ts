import {
    pages,
    type TuiPageBinding,
    type TuiPageRequest,
    type TuiPageSnapshot,
} from "@portable-devshell/extension/tui";

import type { ExtensionPointValidationContext } from "../../../registration/PointRegistry.js";
import { createPageSandboxSupport } from "../PageService.js";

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
export function validateTuiPageBinding(
    binding: unknown,
    context: ExtensionPointValidationContext,
): asserts binding is TuiPageBinding {
    tuiPageSandbox.validateBinding(binding, context);
}
