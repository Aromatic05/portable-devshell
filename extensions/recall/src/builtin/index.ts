import type { ExtensionContext } from "@portable-devshell/extension";
import { objects as capabilityObjects } from "@portable-devshell/extension/capability";

import { createRecallCapabilityBinding } from "./RecallCapability.js";
import { RecallService } from "./RecallService.js";

export {
    createRecallCapabilityBinding,
    recallCapability,
    recallCapabilityDescriptor,
} from "./RecallCapability.js";

export function activate(context: ExtensionContext): void {
    const service = new RecallService(context);
    context.register(
        capabilityObjects,
        "recall",
        createRecallCapabilityBinding(service),
    );
}
